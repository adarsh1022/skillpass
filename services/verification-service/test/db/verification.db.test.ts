/**
 * verification-service against a REAL PostgreSQL 16 (embedded-postgres). The projection runs in
 * the real inbox transaction exactly as the consumer runs it; only RabbitMQ is absent, which is
 * itself the point of moment M6: answering needs nothing but this service's own database.
 */
import { randomUUID } from 'node:crypto';
import { EventTypes, createEvent, type CertificateSnapshotV1, type EventEnvelope } from '@skillpass/contracts';
import { createLogger, processOnce, signAccessToken } from '@skillpass/service-kit';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createApp } from '../../src/app';
import { createPrismaClient, type Db } from '../../src/db';
import { projectCertificate } from '../../src/verification/projection';
import { MemoryRateLimiter } from '../../src/verification/rate-limit';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const CONSUMER = 'verification-service.projection';
const logger = createLogger({ service: 'verification-db-test', level: 'silent' });
const up = async () => undefined;
const down = async () => {
  throw new Error('ECONNREFUSED');
};

let db: Db;
let app: ReturnType<typeof createApp>;
const stateToken = `Bearer ${signAccessToken({ sub: randomUUID(), role: 'STATE_OFFICER' }, { secret: SECRET, ttlSeconds: 900 }).token}`;

beforeAll(() => {
  db = createPrismaClient(inject('databaseUrl'), logger);
  app = createApp({
    logger,
    // Broker and Redis DOWN for the whole suite: verification must still answer correctly (M6).
    readinessChecks: { postgres: up, rabbitmq: down, redis: down },
    api: { db, jwtSecret: SECRET, limiter: new MemoryRateLimiter(), publicRateLimitPerMinute: 10_000 },
  });
});
afterAll(async () => {
  await db?.$disconnect();
});

let n = 0;
function snapshot(over: Partial<CertificateSnapshotV1> = {}): CertificateSnapshotV1 {
  n += 1;
  return {
    certificateId: randomUUID(),
    certificateNumber: `SP-2026-T${String(n).padStart(3, '0')}-ABCD`,
    verificationCode: `code-${randomUUID().replace(/-/g, '')}`.slice(0, 22),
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
  };
}
const issued = (c: CertificateSnapshotV1) =>
  createEvent(EventTypes.CertificateIssued, { certificate: c, recipientPhone: '+919876543210' }, { aggregateId: c.certificateId, correlationId: 'c1' });
const revoked = (c: CertificateSnapshotV1) =>
  createEvent(EventTypes.CertificateRevoked, { certificate: c, recipientPhone: '+919876543210', changeRequestId: randomUUID() }, { aggregateId: c.certificateId, correlationId: 'c2' });
const deliver = (e: EventEnvelope) =>
  processOnce(db, CONSUMER, e, async (tx) => {
    await projectCertificate(tx, e, (e.payload as { certificate: CertificateSnapshotV1 }).certificate);
  });
const verify = (num: string, code?: string) => request(app).get(`/api/v1/public/verify/${num}${code ? `?code=${encodeURIComponent(code)}` : ''}`);

describe('projection: duplicates and out-of-order events never resurrect a certificate (N4)', () => {
  it('revoked v2 arriving BEFORE issued v1 stays revoked; redelivery is harmless', async () => {
    const v1 = snapshot();
    const v2 = { ...v1, version: 2, status: 'REVOKED' as const, revokedAt: '2026-11-28T11:00:00.000Z', revocationReason: 'Fake' };
    const late = issued(v1);
    await deliver(revoked(v2));
    await deliver(late);
    expect(await deliver(late)).toBe('duplicate');
    const rec = await db.certificateRecord.findUniqueOrThrow({ where: { certificateNumber: v1.certificateNumber } });
    expect(rec).toMatchObject({ status: 'REVOKED', version: 2 });
    const res = await verify(v1.certificateNumber).expect(200);
    expect(res.body).toMatchObject({ valid: false, result: 'REVOKED' });
    expect(res.body.message).toMatch(/CANCELLED/);
  });

  it('the read model never stores the phone number', async () => {
    const c = snapshot();
    await deliver(issued(c));
    const raw = await db.$queryRaw<unknown[]>`SELECT * FROM certificate_records WHERE "certificateNumber" = ${c.certificateNumber}`;
    expect(JSON.stringify(raw)).not.toContain('9876543210');
  });
});

describe('public and QR verification (F6, N6) with broker and Redis down (M6)', () => {
  it('readiness is degraded, not down, and verification answers', async () => {
    const ready = await request(app).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('degraded');
    const c = snapshot();
    await deliver(issued(c));
    expect((await verify(c.certificateNumber)).body).toMatchObject({ valid: true, result: 'VALID' });
  });

  it('number only -> masked name; with the QR code -> full name; wrong code -> CODE_MISMATCH, no details', async () => {
    const c = snapshot({ holderName: 'Asha Verma' });
    await deliver(issued(c));
    expect((await verify(c.certificateNumber)).body).toMatchObject({ valid: true, holderName: 'A*** V****', courseCode: 'ELEC-101' });
    expect((await verify(c.certificateNumber.toLowerCase(), c.verificationCode)).body).toMatchObject({ valid: true, holderName: 'Asha Verma' });
    const bad = await verify(c.certificateNumber, 'x'.repeat(22)).expect(200);
    expect(bad.body).toMatchObject({ valid: false, result: 'CODE_MISMATCH' });
    expect(bad.body.holderName).toBeUndefined();
    expect((await verify('SP-2026-NOPE-NOPE')).status).toBe(404);
    expect(await db.verificationLog.count({ where: { certificateNumber: c.certificateNumber } })).toBeGreaterThanOrEqual(3);
  });

  it('a replaced certificate is not valid and points to its replacement (M8)', async () => {
    const old = snapshot();
    await deliver(issued(old));
    const replacement = snapshot({ issuanceReason: 'CORRECTION', replacesCertificateId: old.certificateId, replacesCertificateNumber: old.certificateNumber, holderName: 'Asha R. Verma' });
    await deliver(
      createEvent(
        EventTypes.CertificateSuperseded,
        {
          certificate: { ...old, version: 2, status: 'SUPERSEDED', supersededByCertificateId: replacement.certificateId, supersededByCertificateNumber: replacement.certificateNumber },
          changeRequestId: randomUUID(),
          changeType: 'CORRECTION',
        },
        { aggregateId: old.certificateId, correlationId: 'c3' },
      ),
    );
    await deliver(issued(replacement));
    expect((await verify(old.certificateNumber)).body).toMatchObject({ valid: false, result: 'SUPERSEDED', replacedBy: replacement.certificateNumber });
    expect((await verify(replacement.certificateNumber)).body).toMatchObject({ valid: true, replaces: old.certificateNumber });
  });
});

describe('partner API (F7, M10)', () => {
  async function newKey(rateLimitPerMinute: number) {
    const res = await request(app).post('/api/v1/admin/partner-keys').set('Authorization', stateToken).send({ partnerName: `Portal ${randomUUID().slice(0, 4)}`, rateLimitPerMinute }).expect(201);
    return res.body as { id: string; apiKey: string };
  }

  it('1,000 numbers in one request -> one answer each, in order', async () => {
    const certs = Array.from({ length: 50 }, () => snapshot());
    for (const c of certs) await deliver(issued(c));
    const numbers = Array.from({ length: 1000 }, (_, i) => (i % 2 === 0 ? certs[i % 50]!.certificateNumber : `SP-2026-ZZZZ-${String(i).padStart(4, '0')}`));
    const { apiKey } = await newKey(5_000);
    const res = await request(app).post('/api/v1/partner/verify/bulk').set('X-API-Key', apiKey).send({ certificateNumbers: numbers }).expect(200);
    expect(res.body.count).toBe(1000);
    expect(res.body.results.map((r: { certificateNumber: string }) => r.certificateNumber)).toEqual(numbers);
    expect(res.body.summary).toEqual({ valid: 500, invalid: 500 });
    expect(res.body.results[0].holderName).toBe('Asha Verma'); // partners get the full record
    expect((await request(app).post('/api/v1/partner/verify/bulk').set('X-API-Key', apiKey).send({ certificateNumbers: Array(1001).fill('X') })).status).toBe(400);
  });

  it('a portal over its limit is slowed (429 + Retry-After); another portal is unaffected', async () => {
    const greedy = await newKey(1_500);
    const polite = await newKey(1_500);
    const batch = { certificateNumbers: Array.from({ length: 1000 }, (_, i) => `SP-2026-QQQQ-${String(i).padStart(4, '0')}`) };
    await request(app).post('/api/v1/partner/verify/bulk').set('X-API-Key', greedy.apiKey).send(batch).expect(200);
    const throttled = await request(app).post('/api/v1/partner/verify/bulk').set('X-API-Key', greedy.apiKey).send(batch);
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThan(0);
    expect(throttled.headers['ratelimit-limit']).toBe('1500');
    await request(app).post('/api/v1/partner/verify/bulk').set('X-API-Key', polite.apiKey).send(batch).expect(200);
  });

  it('missing, forged and revoked keys are refused immediately', async () => {
    expect((await request(app).post('/api/v1/partner/verify/bulk').send({ certificateNumbers: ['X'] })).status).toBe(401);
    const k = await newKey(100);
    const forged = k.apiKey.slice(0, -4) + 'AAAA';
    expect((await request(app).get('/api/v1/partner/verify/SP-1').set('X-API-Key', forged)).status).toBe(401);
    expect((await request(app).get('/api/v1/partner/verify/SP-1').set('X-API-Key', k.apiKey)).body).toMatchObject({ valid: false, result: 'NOT_FOUND' });
    await request(app).delete(`/api/v1/admin/partner-keys/${k.id}`).set('Authorization', stateToken).expect(204);
    expect((await request(app).get('/api/v1/partner/verify/SP-1').set('X-API-Key', k.apiKey)).status).toBe(401);
  });

  it('only the state office (or admin) issues keys', async () => {
    const doToken = `Bearer ${signAccessToken({ sub: randomUUID(), role: 'DISTRICT_OFFICER', districtCode: 'MH-PUN' }, { secret: SECRET, ttlSeconds: 900 }).token}`;
    expect((await request(app).post('/api/v1/admin/partner-keys').set('Authorization', doToken).send({ partnerName: 'X Portal' })).status).toBe(403);
    expect((await request(app).post('/api/v1/admin/partner-keys').send({ partnerName: 'X Portal' })).status).toBe(401);
  });
});
