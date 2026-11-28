import { createHmac, randomBytes } from 'node:crypto';
import { EventTypes, type CertificateSnapshotV1, type EventEnvelope } from '@skillpass/contracts';
import { errorSummary, type Logger } from '@skillpass/service-kit';
import type { Prisma } from '../../generated/prisma';
import type { Db } from '../db';

type Tx = Prisma.TransactionClient;
type DeliveryRow = Prisma.WebhookDeliveryGetPayload<object>;

/**
 * Partner webhooks (assignment F7, M7, T9).
 *
 * Signature (documented for partners in docs/API.md):
 *   X-SkillPass-Timestamp: <unix seconds>
 *   X-SkillPass-Signature: v1=<hex HMAC-SHA256(webhookSecret, "<timestamp>.<raw body>")>
 * Partners recompute it over the RAW body, compare in constant time, and reject timestamps older
 * than 5 minutes (replay protection). X-SkillPass-Delivery is unique per delivery; the same
 * delivery may arrive more than once (at-least-once), so partners de-duplicate on it.
 */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export const newWebhookSecret = () => `whsec_${randomBytes(32).toString('base64url')}`;

/** Remember which partner checked which (existing) certificate; only they are notified later. */
export async function recordPartnerChecks(db: Db, partnerKeyId: string, certificateNumbers: string[]): Promise<void> {
  const unique = [...new Set(certificateNumbers)];
  if (unique.length === 0) return;
  await db.$executeRaw`
    INSERT INTO "partner_certificate_checks" ("partnerKeyId", "certificateNumber")
    SELECT ${partnerKeyId}::uuid, n FROM unnest(${unique}::text[]) AS n
    ON CONFLICT ("partnerKeyId", "certificateNumber") DO UPDATE SET "lastCheckedAt" = CURRENT_TIMESTAMP`;
}

const NOTIFY: Record<string, 'certificate.cancelled' | 'certificate.replaced'> = {
  [EventTypes.CertificateRevoked]: 'certificate.cancelled',
  [EventTypes.CertificateSuperseded]: 'certificate.replaced',
};

/**
 * Called in the projection transaction: one webhook row per partner that checked this
 * certificate. Unique (partner, source event) => redelivered events never notify twice.
 * No personal data in the payload (N6): number, status and pointers only.
 */
export async function enqueueWebhooks(tx: Tx, event: EventEnvelope, c: CertificateSnapshotV1): Promise<number> {
  const type = NOTIFY[event.eventType];
  if (!type) return 0;
  const payload = {
    type,
    eventId: event.eventId,
    occurredAt: event.occurredAt,
    certificate: {
      certificateNumber: c.certificateNumber,
      status: c.status,
      valid: false,
      revokedAt: c.revokedAt,
      revocationReason: c.revocationReason,
      replacedBy: c.supersededByCertificateNumber,
    },
  };
  return tx.$executeRaw`
    INSERT INTO "webhook_deliveries" ("id", "partnerKeyId", "sourceEventId", "eventType", "certificateNumber", "payload")
    SELECT gen_random_uuid(), chk."partnerKeyId", ${event.eventId}::uuid, ${type}, ${c.certificateNumber}, ${JSON.stringify(payload)}::jsonb
    FROM "partner_certificate_checks" chk
    JOIN "partner_api_keys" k ON k."id" = chk."partnerKeyId"
    WHERE chk."certificateNumber" = ${c.certificateNumber} AND k."status" = 'ACTIVE' AND k."webhookUrl" IS NOT NULL
    ON CONFLICT ("partnerKeyId", "sourceEventId") DO NOTHING`;
}

export interface WebhookPolicy {
  timeoutMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Give up (FAILED, visible to the state office) after this long. */
  maxAgeMs: number;
  leaseMs: number;
}

export const DEFAULT_WEBHOOK_POLICY: WebhookPolicy = {
  timeoutMs: 5_000,
  baseDelayMs: 5_000,
  maxDelayMs: 15 * 60_000,
  maxAgeMs: 24 * 60 * 60_000,
  leaseMs: 60_000,
};

/** Same lease pattern as the notification dispatcher: safe with several instances. */
export class WebhookDispatcher {
  private running = false;
  private loop: Promise<void> | undefined;

  constructor(
    private readonly deps: { db: Db; logger: Logger; policy?: WebhookPolicy; pollIntervalMs?: number; fetchImpl?: typeof fetch },
  ) {}

  private get policy() {
    return this.deps.policy ?? DEFAULT_WEBHOOK_POLICY;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        let worked = 0;
        try {
          worked = await this.runOnce();
        } catch (err) {
          this.deps.logger.warn({ error: errorSummary(err) }, 'webhook poll failed');
        }
        if (worked === 0 && this.running) await new Promise((r) => setTimeout(r, this.deps.pollIntervalMs ?? 1_000).unref());
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  async runOnce(limit = 20): Promise<number> {
    const rows = await this.deps.db.$queryRaw<Array<DeliveryRow & { webhookUrl: string; webhookSecret: string }>>`
      WITH due AS (
        SELECT d."id" FROM "webhook_deliveries" d
        WHERE d."status" = 'PENDING' AND d."nextAttemptAt" <= CURRENT_TIMESTAMP
          AND (d."lockedUntil" IS NULL OR d."lockedUntil" < CURRENT_TIMESTAMP)
        ORDER BY d."nextAttemptAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      UPDATE "webhook_deliveries" w SET "lockedUntil" = CURRENT_TIMESTAMP + (${this.policy.leaseMs} * interval '1 millisecond')
      FROM due, "partner_api_keys" k
      WHERE w."id" = due."id" AND k."id" = w."partnerKeyId"
      RETURNING w.*, k."webhookUrl", k."webhookSecret"`;
    await Promise.all(rows.map((r) => this.deliver(r)));
    return rows.length;
  }

  private async deliver(d: DeliveryRow & { webhookUrl: string; webhookSecret: string }): Promise<void> {
    const { db, logger } = this.deps;
    const log = logger.child({ webhookDeliveryId: d.id, partnerKeyId: d.partnerKeyId, certificateNumber: d.certificateNumber });
    const body = JSON.stringify(d.payload);
    const timestamp = Math.floor(Date.now() / 1000);
    let statusCode: number | null = null;
    let error: string | null = null;
    try {
      const res = await (this.deps.fetchImpl ?? fetch)(d.webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'SkillPass-Webhooks/1',
          'X-SkillPass-Event': d.eventType,
          'X-SkillPass-Delivery': d.id,
          'X-SkillPass-Timestamp': String(timestamp),
          'X-SkillPass-Signature': signWebhook(d.webhookSecret, timestamp, body),
        },
        body,
        signal: AbortSignal.timeout(this.policy.timeoutMs),
        redirect: 'error',
      });
      statusCode = res.status;
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = errorSummary(err);
    }

    const attempts = d.attempts + 1;
    if (!error) {
      await db.webhookDelivery.update({ where: { id: d.id }, data: { status: 'DELIVERED', attempts, deliveredAt: new Date(), lastStatusCode: statusCode, lastError: null, lockedUntil: null } });
      log.info({ attempts }, 'webhook delivered');
      return;
    }
    const age = Date.now() - d.createdAt.getTime();
    if (age >= this.policy.maxAgeMs) {
      await db.webhookDelivery.update({ where: { id: d.id }, data: { status: 'FAILED', attempts, lastStatusCode: statusCode, lastError: error, lockedUntil: null } });
      log.error({ attempts, error }, 'webhook given up after max age');
      return;
    }
    const delay = Math.min(this.policy.baseDelayMs * 2 ** (attempts - 1), this.policy.maxDelayMs);
    await db.webhookDelivery.update({
      where: { id: d.id },
      data: { attempts, nextAttemptAt: new Date(Date.now() + delay), lastStatusCode: statusCode, lastError: error, lockedUntil: null },
    });
    log.warn({ attempts, error, retryInMs: delay }, 'webhook delivery failed; will retry');
  }
}
