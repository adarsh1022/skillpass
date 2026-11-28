import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError, errorSummary, requireAuth, requireRole, type Logger } from '@skillpass/service-kit';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma';
import type { Db } from '../db';
import type { RateLimiter } from './rate-limit';
import { maskName } from './projection';
import { newWebhookSecret, recordPartnerChecks } from './webhooks';

type Rec = Prisma.CertificateRecordGetPayload<object>;
type Outcome = 'VALID' | 'REVOKED' | 'SUPERSEDED' | 'NOT_FOUND' | 'CODE_MISMATCH';

export const BULK_MAX_ITEMS = 1_000;
/** A portal may run this many bulk requests at once; more get 429 (it cannot starve others: M10). */
export const PARTNER_MAX_CONCURRENT = 2;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function outcomeOf(rec: Rec | null, code?: string): Outcome {
  if (!rec) return 'NOT_FOUND';
  if (code !== undefined && !safeEq(rec.verificationCode, code)) return 'CODE_MISMATCH';
  return rec.status === 'ISSUED' ? 'VALID' : rec.status;
}

const MESSAGES: Record<Outcome, string> = {
  VALID: 'This certificate is genuine and valid.',
  REVOKED: 'This certificate has been CANCELLED and is no longer valid.',
  SUPERSEDED: 'This certificate has been REPLACED and is no longer valid. See the replacement.',
  NOT_FOUND: 'No certificate with this number exists.',
  CODE_MISMATCH: 'The QR code does not match this certificate. It may have been tampered with.',
};

/** One answer shape for page, QR and partners. Full name only with the private code or for partners. */
function present(number: string, rec: Rec | null, outcome: Outcome, fullName: boolean) {
  return {
    certificateNumber: number,
    valid: outcome === 'VALID',
    result: outcome,
    message: MESSAGES[outcome],
    ...(rec && outcome !== 'CODE_MISMATCH'
      ? {
          status: rec.status,
          holderName: fullName ? rec.holderName : maskName(rec.holderName),
          courseCode: rec.courseCode,
          courseName: rec.courseName,
          trainingCenterName: rec.trainingCenterName,
          issuedAt: rec.issuedAt.toISOString(),
          revokedAt: rec.revokedAt?.toISOString() ?? null,
          revocationReason: rec.revocationReason,
          replacedBy: rec.supersededByNumber,
          replaces: rec.replacesCertificateNumber,
          /** Freshness of the read model (it is updated by events, typically within a second). */
          asOf: rec.projectedAt.toISOString(),
        }
      : {}),
  };
}

export interface VerificationDeps {
  db: Db;
  jwtSecret: string;
  limiter: RateLimiter;
  logger: Logger;
  publicRateLimitPerMinute: number;
}

export function verificationRouter(deps: VerificationDeps): Router {
  const { db, limiter } = deps;
  const r = Router();
  const ipHash = (ip: string | undefined) =>
    ip ? createHmac('sha256', deps.jwtSecret).update(`${new Date().toISOString().slice(0, 10)}|${ip}`).digest('hex').slice(0, 32) : null;

  /** Logging must never break verification: best effort. */
  const log = (rows: Prisma.VerificationLogCreateManyInput[]) =>
    db.verificationLog.createMany({ data: rows }).catch((err: unknown) => deps.logger.warn({ error: errorSummary(err) }, 'verification log write failed'));

  const limit = (key: (req: Parameters<RequestHandler>[0]) => string, perMinute: (req: Parameters<RequestHandler>[0]) => number, cost: (req: Parameters<RequestHandler>[0]) => number): RequestHandler =>
    async (req, res, next) => {
      const d = await limiter.consume(key(req), cost(req), perMinute(req));
      res.setHeader('RateLimit-Limit', String(d.limit));
      res.setHeader('RateLimit-Remaining', String(Math.max(d.remaining, 0)));
      res.setHeader('RateLimit-Reset', String(d.resetSeconds));
      if (!d.allowed) {
        res.setHeader('Retry-After', String(d.resetSeconds));
        return next(HttpError.tooManyRequests('Rate limit exceeded; slow down', { retryAfterSeconds: d.resetSeconds }));
      }
      return next();
    };

  // ---------------------------------------------------------------- public + QR (F6): no login
  r.get(
    '/api/v1/public/verify/:number',
    limit((req) => `ip:${req.ip}`, () => deps.publicRateLimitPerMinute, () => 1),
    async (req, res) => {
      const number = String(req.params.number).trim().toUpperCase().slice(0, 64);
      const code = typeof req.query.code === 'string' && req.query.code.length > 0 ? req.query.code : undefined;
      const rec = await db.certificateRecord.findUnique({ where: { certificateNumber: number } });
      const outcome = outcomeOf(rec, code);
      void log([{ channel: code ? 'QR' : 'PUBLIC', certificateNumber: number, outcome, clientIpHash: ipHash(req.ip), requestId: req.requestId }]);
      res.setHeader('Cache-Control', 'no-store');
      res.status(outcome === 'NOT_FOUND' ? 404 : 200).json(present(number, rec, outcome, code !== undefined && outcome !== 'CODE_MISMATCH'));
    },
  );

  // ---------------------------------------------------------------- partner API keys (F7)
  const partnerAuth: RequestHandler = async (req, _res, next) => {
    const key = req.header('x-api-key') ?? '';
    const m = /^spk_([a-z0-9]{8})_([A-Za-z0-9_-]{32,64})$/.exec(key);
    if (!m) return next(new HttpError(401, 'UNAUTHORIZED', 'Missing or malformed X-API-Key'));
    const row = await db.partnerApiKey.findUnique({ where: { keyPrefix: m[1]! } });
    // Hash compare in constant time; revoked keys stop working immediately (no caching).
    if (!row || row.status !== 'ACTIVE' || !safeEq(row.keyHash, sha256(key))) return next(new HttpError(401, 'UNAUTHORIZED', 'Invalid API key'));
    req.partner = { id: row.id, name: row.partnerName, rateLimitPerMinute: row.rateLimitPerMinute };
    req.log = req.log.child({ partnerId: row.id });
    void db.partnerApiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
    return next();
  };

  // Bulkhead: one portal's burst cannot occupy the whole service (M10).
  const inFlight = new Map<string, number>();
  const bulkhead: RequestHandler = (req, res, next) => {
    const id = req.partner!.id;
    const n = inFlight.get(id) ?? 0;
    if (n >= PARTNER_MAX_CONCURRENT) {
      res.setHeader('Retry-After', '1');
      return next(HttpError.tooManyRequests(`At most ${PARTNER_MAX_CONCURRENT} concurrent requests per API key`));
    }
    inFlight.set(id, n + 1);
    res.on('close', () => inFlight.set(id, (inFlight.get(id) ?? 1) - 1));
    return next();
  };

  const partnerLimit = (cost: (req: Parameters<RequestHandler>[0]) => number) =>
    limit((req) => `key:${req.partner!.id}`, (req) => req.partner!.rateLimitPerMinute, cost);

  r.get('/api/v1/partner/verify/:number', partnerAuth, partnerLimit(() => 1), async (req, res) => {
    const number = String(req.params.number).trim().toUpperCase().slice(0, 64);
    const rec = await db.certificateRecord.findUnique({ where: { certificateNumber: number } });
    const outcome = outcomeOf(rec);
    if (rec) await recordPartnerChecks(db, req.partner!.id, [rec.certificateNumber]); // for change webhooks
    void log([{ channel: 'PARTNER', certificateNumber: number, outcome, partnerKeyId: req.partner!.id, requestId: req.requestId }]);
    res.json(present(number, rec, outcome, true));
  });

  const bulkBody = z.object({ certificateNumbers: z.array(z.string().trim().min(1).max(64)).min(1).max(BULK_MAX_ITEMS) }).strict();
  r.post(
    '/api/v1/partner/verify/bulk',
    partnerAuth,
    bulkhead,
    (req, _res, next) => {
      // Validate before charging the quota, so a malformed request costs nothing.
      try {
        req.body = bulkBody.parse(req.body);
        next();
      } catch (err) {
        next(err);
      }
    },
    partnerLimit((req) => (req.body as { certificateNumbers: string[] }).certificateNumbers.length),
    async (req, res) => {
      const numbers = (req.body as z.infer<typeof bulkBody>).certificateNumbers.map((n) => n.toUpperCase());
      const records = await db.certificateRecord.findMany({ where: { certificateNumber: { in: [...new Set(numbers)] } } });
      const byNumber = new Map(records.map((x) => [x.certificateNumber, x]));
      // Remember what this portal checked, so it is told if any of these is later cancelled/replaced.
      await recordPartnerChecks(db, req.partner!.id, records.map((x) => x.certificateNumber));
      const results = numbers.map((n) => {
        const rec = byNumber.get(n) ?? null;
        return present(n, rec, outcomeOf(rec), true);
      });
      void log(results.map((x) => ({ channel: 'PARTNER_BULK' as const, certificateNumber: x.certificateNumber, outcome: x.result, partnerKeyId: req.partner!.id, requestId: req.requestId })));
      res.json({
        count: results.length,
        summary: {
          valid: results.filter((x) => x.result === 'VALID').length,
          invalid: results.filter((x) => x.result !== 'VALID').length,
        },
        results,
      });
    },
  );

  // ---------------------------------------------------------------- key admin (state office issues keys)
  const staff = requireAuth({ secret: deps.jwtSecret });
  const keyBody = z
    .object({
      partnerName: z.string().trim().min(2).max(120),
      rateLimitPerMinute: z.number().int().min(1).max(10_000).optional(),
      webhookUrl: z.string().url().max(500).refine((u) => /^https?:\/\//.test(u), 'must be http(s)').optional(),
    })
    .strict();
  r.post('/api/v1/admin/partner-keys', staff, requireRole('STATE_OFFICER', 'SYSTEM_ADMIN'), async (req, res) => {
    const body = keyBody.parse(req.body);
    const prefix = randomBytes(6).toString('hex').slice(0, 8);
    const apiKey = `spk_${prefix}_${randomBytes(32).toString('base64url')}`;
    const webhookSecret = body.webhookUrl ? newWebhookSecret() : null;
    const row = await db.partnerApiKey.create({
      data: {
        partnerName: body.partnerName,
        keyPrefix: prefix,
        keyHash: sha256(apiKey),
        rateLimitPerMinute: body.rateLimitPerMinute ?? 5_000,
        createdById: req.auth!.sub,
        webhookUrl: body.webhookUrl ?? null,
        webhookSecret,
      },
    });
    req.log.info({ partnerKeyId: row.id, partnerName: row.partnerName, webhook: !!body.webhookUrl }, 'partner key created');
    res.status(201).json({
      id: row.id,
      partnerName: row.partnerName,
      rateLimitPerMinute: row.rateLimitPerMinute,
      apiKey,
      webhookUrl: row.webhookUrl,
      webhookSecret,
      note: 'Store the API key and webhook secret now; they are shown only once.',
    });
  });
  r.get('/api/v1/admin/partner-keys', staff, requireRole('STATE_OFFICER', 'SYSTEM_ADMIN'), async (_req, res) => {
    const items = await db.partnerApiKey.findMany({ omit: { keyHash: true, webhookSecret: true }, orderBy: { createdAt: 'desc' } });
    res.json({ items });
  });
  /**
   * Rebuild step 1 (M11, T4): wipe the read model AND this consumer's inbox in one transaction,
   * so that replayed events are applied again. Step 2 is certificate-service's
   * POST /api/v1/admin/event-log/replay, which re-publishes its permanent event log.
   * The projection is a deterministic, version-guarded function of the events, so the rebuilt
   * answers are identical (tested). Webhook rows are untouched: no partner is notified twice.
   */
  r.post('/api/v1/admin/read-model/reset', staff, requireRole('SYSTEM_ADMIN'), async (req, res) => {
    const result = await db.$transaction(async (tx) => {
      const records = await tx.certificateRecord.deleteMany({});
      const inbox = await tx.processedEvent.deleteMany({ where: { consumer: 'verification-service.projection' } });
      return { recordsDeleted: records.count, inboxRowsDeleted: inbox.count };
    });
    req.log.warn(result, 'verification read model reset; waiting for replay');
    res.json({ ...result, next: 'POST certificate-service /api/v1/admin/event-log/replay' });
  });

  // "See what is stuck" (F4): webhook deliveries still retrying or given up.
  r.get('/api/v1/admin/webhook-deliveries', staff, requireRole('STATE_OFFICER', 'SYSTEM_ADMIN'), async (req, res) => {
    const status = z.enum(['PENDING', 'DELIVERED', 'FAILED']).optional().parse(req.query.status);
    const items = await db.webhookDelivery.findMany({
      where: status ? { status } : {},
      include: { partnerKey: { select: { partnerName: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    res.json({ items });
  });
  r.delete('/api/v1/admin/partner-keys/:id', staff, requireRole('STATE_OFFICER', 'SYSTEM_ADMIN'), async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) throw HttpError.notFound('Key not found');
    const row = await db.partnerApiKey.findUnique({ where: { id: id.data } });
    if (!row) throw HttpError.notFound('Key not found');
    if (row.status === 'ACTIVE') await db.partnerApiKey.update({ where: { id: row.id }, data: { status: 'REVOKED', revokedAt: new Date() } });
    res.status(204).end();
  });

  return r;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      partner?: { id: string; name: string; rateLimitPerMinute: number };
    }
  }
}
