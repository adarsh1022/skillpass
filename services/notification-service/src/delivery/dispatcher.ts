import { EventTypes, type CertificateSnapshotV1, type EventEnvelope } from '@skillpass/contracts';
import { enqueueEvent, errorSummary, runWithCorrelation, type Logger } from '@skillpass/service-kit';
import { Prisma } from '../../generated/prisma';
import type { Db } from '../db';
import type { Channel, MessagingProvider } from './providers';

type Tx = Prisma.TransactionClient;
type NotificationRow = Prisma.NotificationGetPayload<object>;

export interface DeliveryPolicy {
  whatsappMaxAttempts: number;
  smsMaxAttempts: number;
  retryBaseDelayMs: number;
  providerTimeoutMs: number;
  leaseMs: number;
}

// ---------------------------------------------------------------- consumer side: create

const TEMPLATES = {
  [EventTypes.CertificateIssued]: 'CERTIFICATE_ISSUED',
  [EventTypes.CertificateRevoked]: 'CERTIFICATE_REVOKED',
} as const;

/**
 * Consumer handler (inside the inbox transaction): turn a certificate event into ONE
 * notification row. `dedupKey` is unique, so even a bug that bypasses the inbox cannot create a
 * second message. Sending happens later, in the dispatcher: a slow provider never blocks
 * event consumption (ADR-016, T2).
 */
export async function createNotificationFromEvent(tx: Tx, event: EventEnvelope, downloadBaseUrl: string): Promise<boolean> {
  const template = TEMPLATES[event.eventType as keyof typeof TEMPLATES];
  if (!template) return false;
  const payload = event.payload as { certificate: CertificateSnapshotV1; recipientPhone: string };
  const c = payload.certificate;
  const link = `${downloadBaseUrl.replace(/\/$/, '')}/${encodeURIComponent(c.certificateNumber)}/pdf?code=${encodeURIComponent(c.verificationCode)}`;
  const created = await tx.notification.createMany({
    data: [
      {
        dedupKey: `${event.eventId}:${template}`,
        sourceEventId: event.eventId,
        sourceEventType: event.eventType,
        template,
        recipientPhone: payload.recipientPhone,
        variables: { holderName: c.holderName, certificateNumber: c.certificateNumber, courseName: c.courseName, link },
        correlationId: event.correlationId,
      },
    ],
    skipDuplicates: true,
  });
  return created.count === 1;
}

export function renderMessage(n: Pick<NotificationRow, 'template' | 'variables'>): string {
  const v = n.variables as { holderName: string; certificateNumber: string; courseName: string; link: string };
  return n.template === 'CERTIFICATE_REVOKED'
    ? `SkillPass: certificate ${v.certificateNumber} (${v.courseName}) for ${v.holderName} has been cancelled and is no longer valid.`
    : `SkillPass: congratulations ${v.holderName}! Your ${v.courseName} certificate ${v.certificateNumber} is ready. Download: ${v.link}`;
}

// ---------------------------------------------------------------- dispatcher

/**
 * Lease due notifications. `FOR UPDATE SKIP LOCKED` + `lockedUntil`: two dispatcher instances
 * never work on the same notification at once; if a dispatcher dies, its lease expires and
 * another one picks the row up (T6).
 */
async function leaseDue(db: Db, limit: number, leaseMs: number): Promise<NotificationRow[]> {
  return db.$queryRaw<NotificationRow[]>`
    UPDATE "notifications" SET "lockedUntil" = CURRENT_TIMESTAMP + (${leaseMs} * interval '1 millisecond')
    WHERE "id" IN (
      SELECT "id" FROM "notifications"
      WHERE "status" = 'PENDING' AND "nextAttemptAt" <= CURRENT_TIMESTAMP
        AND ("lockedUntil" IS NULL OR "lockedUntil" < CURRENT_TIMESTAMP)
      ORDER BY "nextAttemptAt"
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)
    RETURNING *`;
}

export class Dispatcher {
  private running = false;
  private loop: Promise<void> | undefined;

  constructor(
    private readonly deps: {
      db: Db;
      providers: Record<Channel, MessagingProvider>;
      policy: DeliveryPolicy;
      logger: Logger;
      pollIntervalMs?: number;
      batchSize?: number;
    },
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        let worked = 0;
        try {
          worked = await this.runOnce();
        } catch (err) {
          this.deps.logger.warn({ error: errorSummary(err) }, 'dispatcher poll failed');
        }
        if (worked === 0 && this.running) await new Promise((r) => setTimeout(r, this.deps.pollIntervalMs ?? 1_000).unref());
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  /** One poll; returns how many notifications it worked on. Exposed for tests. */
  async runOnce(): Promise<number> {
    const rows = await leaseDue(this.deps.db, this.deps.batchSize ?? 20, this.deps.policy.leaseMs);
    await Promise.all(rows.map((n) => this.attempt(n)));
    return rows.length;
  }

  private async attempt(n: NotificationRow): Promise<void> {
    const { db, policy, providers } = this.deps;
    const channel: Channel = n.currentChannel;
    const attemptNo = (channel === 'WHATSAPP' ? n.whatsappAttempts : n.smsAttempts) + 1;
    const log = this.deps.logger.child({ notificationId: n.id, correlationId: n.correlationId, channel, attemptNo });
    const started = Date.now();
    let result;
    try {
      result = await providers[channel].send(
        { to: n.recipientPhone, body: renderMessage(n), idempotencyKey: `${n.id}:${channel}` },
        policy.providerTimeoutMs,
      );
    } catch (err) {
      result = { kind: 'failed' as const, error: errorSummary(err) };
    }
    const durationMs = Date.now() - started;
    const totalAttempts = n.whatsappAttempts + n.smsAttempts + 1;

    await runWithCorrelation({ correlationId: n.correlationId ?? n.sourceEventId, causationId: n.sourceEventId }, () =>
      db.$transaction(async (tx) => {
        // Re-check under lock: never record on a row someone else finished meanwhile.
        const [current] = await tx.$queryRaw<NotificationRow[]>`SELECT * FROM "notifications" WHERE "id" = ${n.id}::uuid FOR UPDATE`;
        if (!current || current.status !== 'PENDING') return;
        await tx.deliveryAttempt.create({
          data: {
            notificationId: n.id,
            channel,
            attemptNo,
            outcome: result.kind === 'delivered' ? 'SUCCESS' : 'FAILURE',
            providerMessageId: result.kind === 'delivered' ? result.providerMessageId : null,
            error: result.kind === 'delivered' ? (result.late ? 'late delivery report for an earlier attempt' : null) : result.error,
            durationMs,
          },
        });
        const counters = channel === 'WHATSAPP' ? { whatsappAttempts: attemptNo } : { smsAttempts: attemptNo };

        if (result.kind === 'delivered') {
          await tx.notification.update({
            where: { id: n.id },
            data: { ...counters, status: 'DELIVERED', deliveredAt: new Date(), deliveredVia: channel, lockedUntil: null, lastError: null },
          });
          await enqueueEvent(tx, EventTypes.NotificationDelivered, { notificationId: n.id, sourceEventId: n.sourceEventId, template: n.template, channel, totalAttempts }, { aggregateId: n.id });
          log.info({ late: result.late }, 'notification delivered');
          return;
        }

        const max = channel === 'WHATSAPP' ? policy.whatsappMaxAttempts : policy.smsMaxAttempts;
        // A definitive WhatsApp failure falls back to SMS at once. A timeout is ambiguous (it may
        // have been delivered), so WhatsApp is retried until its attempts run out: the retry
        // (same idempotency key) returns the late delivery report instead of sending twice.
        const exhausted = attemptNo >= max;
        const switchToSms = channel === 'WHATSAPP' && (exhausted || (result.kind === 'failed' && attemptNo >= 1 && isPermanent(result.error)));
        if (channel === 'SMS' && exhausted) {
          await tx.notification.update({ where: { id: n.id }, data: { ...counters, status: 'FAILED', lockedUntil: null, lastError: result.error } });
          await enqueueEvent(tx, EventTypes.NotificationFailed, { notificationId: n.id, sourceEventId: n.sourceEventId, template: n.template, totalAttempts, lastError: result.error }, { aggregateId: n.id });
          log.error({ error: result.error }, 'notification failed on every channel');
          return;
        }
        const delay = switchToSms ? 0 : policy.retryBaseDelayMs * 2 ** (attemptNo - 1);
        await tx.notification.update({
          where: { id: n.id },
          data: {
            ...counters,
            ...(switchToSms ? { currentChannel: 'SMS' as const } : {}),
            nextAttemptAt: new Date(Date.now() + delay),
            lockedUntil: null,
            lastError: result.error,
          },
        });
        log.warn({ error: result.error, kind: result.kind, retryInMs: delay, switchToSms }, 'delivery attempt failed');
      }),
    );
  }
}

/** Provider said no for good (unreachable recipient / gateway offline): no point retrying WhatsApp. */
function isPermanent(error: string): boolean {
  return /unreachable|offline|rejected/i.test(error);
}
