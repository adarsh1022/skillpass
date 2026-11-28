/**
 * Moments M7 (partners told about a cancellation, even when offline) and M11 (verification data
 * rebuilt from the record of events with identical answers), against a REAL PostgreSQL 16.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventTypes, createEvent, type CertificateSnapshotV1, type EventEnvelope } from '@skillpass/contracts';
import { createLogger, processOnce, signAccessToken } from '@skillpass/service-kit';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createApp } from '../../src/app';
import { createPrismaClient, type Db } from '../../src/db';
import { applyCertificateEvent } from '../../src/verification/projection';
import { MemoryRateLimiter } from '../../src/verification/rate-limit';
import { WebhookDispatcher } from '../../src/verification/webhooks';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const logger = createLogger({ service: 'webhook-db-test', level: 'silent' });
const up = async () => undefined;
const token = (role: 'STATE_OFFICER' | 'SYSTEM_ADMIN') => `Bearer ${signAccessToken({ sub: randomUUID(), role }, { secret: SECRET, ttlSeconds: 900 }).token}`;

let db: Db;
let app: ReturnType<typeof createApp>;
beforeAll(() => {
  db = createPrismaClient(inject('databaseUrl'), logger);
  app = createApp({ logger, readinessChecks: { postgres: up, rabbitmq: up, redis: up }, api: { db, jwtSecret: SECRET, limiter: new MemoryRateLimiter(), publicRateLimitPerMinute: 100_000 } });
});
afterAll(async () => {
  await db?.$disconnect();
});

let n = 0;
const snap = (over: Partial<CertificateSnapshotV1> = {}): CertificateSnapshotV1 => ({
  certificateId: randomUUID(),
  certificateNumber: `SP-2026-W${String(++n).padStart(3, '0')}-${randomUUID().slice(0, 4).toUpperCase()}`,
  verificationCode: randomUUID().replace(/-/g, '').slice(0, 22),
  version: 1,
  status: 'ISSUED',
  issuanceReason: 'INITIAL',
  holderName: 'Asha Verma',
  candidateId: randomUUID(),
  courseCode: 'ELEC-101',
  courseName: 'Electrician Level 1',
  trainingCenterName: 'Pune Skills Centre',
  batchId: randomUUID(),
  issuedAt: '2026-11-28T10:00:00.000Z',
  revokedAt: null,
  revocationReason: null,
  replacesCertificateId: null,
  replacesCertificateNumber: null,
  supersededByCertificateId: null,
  supersededByCertificateNumber: null,
  ...over,
});
const issued = (c: CertificateSnapshotV1) => createEvent(EventTypes.CertificateIssued, { certificate: c, recipientPhone: '+919876543210' }, { aggregateId: c.certificateId, correlationId: 'w' });
const revokedEv = (c: CertificateSnapshotV1) =>
  createEvent(EventTypes.CertificateRevoked, { certificate: { ...c, version: c.version + 1, status: 'REVOKED', revokedAt: '2026-11-28T12:00:00.000Z', revocationReason: 'Fraud' }, recipientPhone: '+919876543210', changeRequestId: randomUUID() }, { aggregateId: c.certificateId, correlationId: 'w' });
const supersededEv = (c: CertificateSnapshotV1, by: CertificateSnapshotV1) =>
  createEvent(EventTypes.CertificateSuperseded, { certificate: { ...c, version: c.version + 1, status: 'SUPERSEDED', supersededByCertificateId: by.certificateId, supersededByCertificateNumber: by.certificateNumber }, changeRequestId: randomUUID(), changeType: 'CORRECTION' }, { aggregateId: c.certificateId, correlationId: 'w' });
const apply = (e: EventEnvelope) => processOnce(db, 'verification-service.projection', e, async (tx) => void (await applyCertificateEvent(tx, e)));

/** A partner's webhook receiver that can be "offline" (503) and verifies signatures like a partner would. */
function partnerReceiver() {
  const received: Array<{ body: string; headers: Record<string, string | string[] | undefined> }> = [];
  let online = false;
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (!online) {
        res.writeHead(503).end('offline');
        return;
      }
      received.push({ body, headers: req.headers });
      res.writeHead(204).end();
    });
  });
  return {
    received,
    setOnline: (v: boolean) => (online = v),
    start: () => new Promise<string>((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}/skillpass-hook`))),
    stop: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function partnerVerifies(secret: string, body: string, headers: Record<string, string | string[] | undefined>): boolean {
  const ts = String(headers['x-skillpass-timestamp']);
  const expected = `v1=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
  const got = String(headers['x-skillpass-signature']);
  const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300;
  return fresh && got.length === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

describe('M7: a cancelled certificate is pushed to every partner that checked it, even if offline', () => {
  it('signed webhook delivered after the partner comes back; others are not told; never twice', async () => {
    const receiver = partnerReceiver();
    const url = await receiver.start();
    try {
      const mk = async (name: string, webhookUrl?: string) =>
        (await request(app).post('/api/v1/admin/partner-keys').set('Authorization', token('STATE_OFFICER')).send({ partnerName: name, ...(webhookUrl ? { webhookUrl } : {}) }).expect(201)).body;
      const checker = await mk('Checker Jobs', url);
      const bystander = await mk('Bystander Jobs', url); // has a webhook but never checks this certificate
      expect(checker.webhookSecret).toMatch(/^whsec_/);

      const cert = snap();
      await apply(issued(cert));
      await request(app).post('/api/v1/partner/verify/bulk').set('X-API-Key', checker.apiKey).send({ certificateNumbers: [cert.certificateNumber] }).expect(200);
      await request(app).get('/api/v1/partner/verify/SP-NOT-REAL').set('X-API-Key', bystander.apiKey).expect(200);

      const cancel = revokedEv(cert);
      await apply(cancel);
      await apply(cancel); // redelivered event
      const rows = await db.webhookDelivery.findMany({ where: { certificateNumber: cert.certificateNumber } });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.partnerKeyId).toBe(checker.id);

      const dispatcher = new WebhookDispatcher({ db, logger, policy: { timeoutMs: 2_000, baseDelayMs: 1, maxDelayMs: 10, maxAgeMs: 60_000, leaseMs: 10_000 } });
      await dispatcher.runOnce(); // partner offline
      expect(await db.webhookDelivery.findUniqueOrThrow({ where: { id: rows[0]!.id } })).toMatchObject({ status: 'PENDING', attempts: 1, lastStatusCode: 503 });
      const stuck = await request(app).get('/api/v1/admin/webhook-deliveries?status=PENDING').set('Authorization', token('STATE_OFFICER')).expect(200);
      expect(stuck.body.items.map((i: { id: string }) => i.id)).toContain(rows[0]!.id);

      receiver.setOnline(true);
      await new Promise((r) => setTimeout(r, 20));
      await dispatcher.runOnce();
      expect(await db.webhookDelivery.findUniqueOrThrow({ where: { id: rows[0]!.id } })).toMatchObject({ status: 'DELIVERED', attempts: 2 });

      expect(receiver.received).toHaveLength(1);
      const { body, headers } = receiver.received[0]!;
      expect(partnerVerifies(checker.webhookSecret, body, headers)).toBe(true);
      expect(partnerVerifies(bystander.webhookSecret, body, headers)).toBe(false); // other secrets do not verify
      expect(partnerVerifies(checker.webhookSecret, body.replace('REVOKED', 'ISSUED'), headers)).toBe(false); // tampering detected
      const payload = JSON.parse(body);
      expect(payload).toMatchObject({ type: 'certificate.cancelled', certificate: { certificateNumber: cert.certificateNumber, status: 'REVOKED', valid: false } });
      expect(body).not.toContain('Asha'); // no personal data in webhooks
      expect(headers['x-skillpass-delivery']).toBe(rows[0]!.id);

      await dispatcher.runOnce();
      expect(receiver.received).toHaveLength(1); // delivered exactly once
    } finally {
      await receiver.stop();
    }
  });

  it('a replacement is announced as certificate.replaced with a pointer to the new certificate', async () => {
    const receiver = partnerReceiver();
    receiver.setOnline(true);
    const url = await receiver.start();
    try {
      const key = (await request(app).post('/api/v1/admin/partner-keys').set('Authorization', token('STATE_OFFICER')).send({ partnerName: 'Replace Watch', webhookUrl: url }).expect(201)).body;
      const old = snap();
      const replacement = snap();
      await apply(issued(old));
      await request(app).get(`/api/v1/partner/verify/${old.certificateNumber}`).set('X-API-Key', key.apiKey).expect(200);
      await apply(supersededEv(old, replacement));
      await new WebhookDispatcher({ db, logger }).runOnce();
      const payload = JSON.parse(receiver.received[0]!.body);
      expect(payload).toMatchObject({ type: 'certificate.replaced', certificate: { status: 'SUPERSEDED', replacedBy: replacement.certificateNumber } });
    } finally {
      await receiver.stop();
    }
  });
});

describe('M11: verification data lost -> rebuilt from the event record with identical answers', () => {
  it('reset + replay (in a different order) gives exactly the same answers, and notifies nobody twice', async () => {
    const a = snap();
    const b = snap();
    const c = snap();
    const cFixed = snap({ issuanceReason: 'CORRECTION', replacesCertificateId: c.certificateId, replacesCertificateNumber: c.certificateNumber, holderName: 'Asha R. Verma' });
    const log: EventEnvelope[] = [issued(a), issued(b), revokedEv(b), issued(c), supersededEv(c, cFixed), issued(cFixed)];
    for (const e of log) await apply(e);

    const numbers = [a, b, c, cFixed].map((x) => x.certificateNumber);
    const answers = async () =>
      Promise.all(
        [a, b, c, cFixed].flatMap((x) => [
          request(app).get(`/api/v1/public/verify/${x.certificateNumber}`),
          request(app).get(`/api/v1/public/verify/${x.certificateNumber}?code=${x.verificationCode}`),
        ]),
      ).then((rs) => rs.map((r) => ({ status: r.status, ...r.body, asOf: undefined })));
    const before = await answers();
    const webhooksBefore = await db.webhookDelivery.count();

    const reset = await request(app).post('/api/v1/admin/read-model/reset').set('Authorization', token('SYSTEM_ADMIN')).expect(200);
    expect(reset.body.recordsDeleted).toBeGreaterThanOrEqual(4);
    expect((await request(app).get(`/api/v1/public/verify/${numbers[0]}`)).status).toBe(404); // data really gone
    expect((await request(app).post('/api/v1/admin/read-model/reset').set('Authorization', token('STATE_OFFICER'))).status).toBe(403);

    // Replay: the event log re-published (order is not guaranteed by the broker).
    for (const e of [...log].reverse()) await apply(e);
    expect(await answers()).toEqual(before);
    expect(before.filter((x) => x.valid)).toHaveLength(4); // a, a+code, cFixed, cFixed+code
    expect(await db.webhookDelivery.count()).toBe(webhooksBefore);
  });
});
