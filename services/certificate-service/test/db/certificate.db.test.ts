/**
 * certificate-service against a REAL PostgreSQL 16 (embedded-postgres, all migrations applied).
 * The issuance handler runs inside the real inbox transaction (processOnce), exactly as the
 * RabbitMQ consumer runs it; only the broker is absent.
 */
import { randomUUID } from 'node:crypto';
import { EventTypes, createEvent, parseEvent, type EventEnvelope } from '@skillpass/contracts';
import { createLogger, processOnce, signAccessToken, type StaffIdentity } from '@skillpass/service-kit';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createApp } from '../../src/app';
import { issueFromApproval } from '../../src/certificates/core';
import { createPrismaClient, type Db } from '../../src/db';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const CONSUMER = 'certificate-service.issuance';
const logger = createLogger({ service: 'certificate-db-test', level: 'silent' });
const up = async () => undefined;

let db: Db;
let app: ReturnType<typeof createApp>;
const people: Record<string, StaffIdentity> = {
  state1: { sub: randomUUID(), role: 'STATE_OFFICER' },
  state2: { sub: randomUUID(), role: 'STATE_OFFICER' },
  do1: { sub: randomUUID(), role: 'DISTRICT_OFFICER', districtCode: 'MH-PUN' },
};
const bearer = (who: string) => `Bearer ${signAccessToken(people[who]!, { secret: SECRET, ttlSeconds: 900 }).token}`;

beforeAll(() => {
  db = createPrismaClient(inject('databaseUrl'), logger);
  app = createApp({
    logger,
    readinessChecks: { postgres: up, rabbitmq: up },
    api: { db, jwtSecret: SECRET, publicVerifyBaseUrl: 'http://localhost:5173/verify' },
  });
});
afterAll(async () => {
  await db?.$disconnect();
});

const batchId = randomUUID();
function approval(i: number, candidateId: string = randomUUID()) {
  return createEvent(
    EventTypes.CandidateCertificationApproved,
    {
      approvalId: randomUUID(),
      batchId,
      batchCode: 'PUN-ELEC-2026-01',
      trainingCenterId: '11111111-1111-4111-8111-111111111111',
      trainingCenterCode: 'TC-PUN-01',
      trainingCenterName: 'Pune Skills Centre',
      districtCode: 'MH-PUN',
      candidateId,
      enrollmentNo: `E-${String(i).padStart(4, '0')}`,
      candidateName: `Candidate ${i}`,
      candidatePhone: '+919876543210',
      courseCode: 'ELEC-101',
      courseName: 'Electrician Level 1',
      ruleSetId: randomUUID(),
      ruleSetVersion: 1,
      evaluationId: randomUUID(),
      approvedAt: new Date().toISOString(),
      approvedByUserId: people.state1!.sub,
    },
    { aggregateId: candidateId, correlationId: 'corr-batch-75' },
  );
}
type Approval = ReturnType<typeof approval>;
const deliver = (e: Approval) =>
  processOnce(db, CONSUMER, e as EventEnvelope, (tx) => issueFromApproval(e, tx, { logger }).then(() => undefined));

describe('M5: the issuing worker crashes halfway through a batch of 75', () => {
  it('after restart and full redelivery: exactly 75 certificates, no gaps, no duplicates', async () => {
    const events = Array.from({ length: 75 }, (_, i) => approval(i + 1));

    for (const e of events.slice(0, 37)) expect(await deliver(e)).toBe('processed');
    // Crash in the middle of certificate #38: the transaction dies after the insert.
    await expect(
      processOnce(db, CONSUMER, events[37] as EventEnvelope, async (tx) => {
        await issueFromApproval(events[37]!, tx, { logger });
        throw new Error('worker killed (SIGKILL)');
      }),
    ).rejects.toThrow('worker killed');
    expect(await db.certificate.count({ where: { batchId } })).toBe(37);

    // Restart: the broker redelivers everything unacked, and some acked ones again.
    const outcomes = await Promise.all(events.map((e) => deliver(e)));
    expect(outcomes.filter((o) => o === 'duplicate')).toHaveLength(37);
    const certs = await db.certificate.findMany({ where: { batchId } });
    expect(certs).toHaveLength(75);
    expect(new Set(certs.map((c) => c.candidateId)).size).toBe(75);
    expect(new Set(certs.map((c) => c.certificateNumber)).size).toBe(75);
    expect(certs.every((c) => /^SP-\d{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(c.certificateNumber))).toBe(true);

    // ...and exactly one certificate.issued per certificate in the outbox, all valid, correlated.
    const issued = (await db.outboxEvent.findMany({ where: { eventType: EventTypes.CertificateIssued } }))
      .map((r) => parseEvent(r.envelope))
      .filter((p) => p.ok && (p.event.payload as { certificate: { batchId: string } }).certificate.batchId === batchId);
    expect(issued).toHaveLength(75);
    expect(issued.every((p) => p.ok && p.event.correlationId === 'corr-batch-75')).toBe(true);
  });
});

describe('N2: never two valid certificates for one candidate and course', () => {
  it('a second approval event for the same candidate is recorded and ignored', async () => {
    const candidateId = randomUUID();
    await deliver(approval(901, candidateId));
    await deliver(approval(901, candidateId)); // different eventId, same candidate + course
    expect(await db.certificate.count({ where: { candidateId } })).toBe(1);
    expect(await db.auditEvent.count({ where: { action: 'certificate.duplicate_issuance_ignored' } })).toBeGreaterThanOrEqual(1);
  });

  it('two different events for the same candidate racing: the database lets only one win', async () => {
    const candidateId = randomUUID();
    const results = await Promise.allSettled([deliver(approval(902, candidateId)), deliver(approval(902, candidateId))]);
    // The loser either saw the winner (business duplicate) or hit the partial unique index
    // (a retryable error that the consumer retries, then sees the winner). Never two certificates.
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(await db.certificate.count({ where: { candidateId, status: 'ISSUED' } })).toBe(1);
  });
});

async function issueOne(i: number) {
  const e = approval(i);
  await deliver(e);
  return db.certificate.findFirstOrThrow({ where: { sourceEventId: e.eventId } });
}

describe('F5 / N6: candidate PDF download with QR, protected by the private code', () => {
  it('right code -> PDF; wrong or missing code -> 404; staff lists never expose the code or phone', async () => {
    const c = await issueOne(950);
    const ok = await request(app).get(`/api/v1/public/certificates/${c.certificateNumber}/pdf?code=${c.verificationCode}`);
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('application/pdf');
    expect(Buffer.from(ok.body).subarray(0, 5).toString()).toBe('%PDF-');
    expect(Buffer.from(ok.body).length).toBeGreaterThan(5_000); // includes the QR image

    expect((await request(app).get(`/api/v1/public/certificates/${c.certificateNumber}/pdf?code=${'x'.repeat(22)}`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/public/certificates/${c.certificateNumber}/pdf`)).status).toBe(404);

    const list = await request(app).get(`/api/v1/certificates?batchId=${batchId}`).set('Authorization', bearer('state1')).expect(200);
    expect(JSON.stringify(list.body)).not.toContain(c.verificationCode);
    expect(JSON.stringify(list.body)).not.toContain('+919876543210');
    expect((await request(app).get(`/api/v1/certificates?batchId=${batchId}`)).status).toBe(401);
  });
});

describe('M7: cancellation (maker-checker) emits certificate.revoked', () => {
  it('requested by one officer, approved by a different state officer; never by the same person', async () => {
    const c = await issueOne(960);
    const req = await request(app)
      .post(`/api/v1/certificates/${c.id}/cancellation-requests`)
      .set('Authorization', bearer('state1'))
      .send({ reason: 'Fake: centre reported this candidate never attended' })
      .expect(201);
    // a second pending request for the same certificate is refused
    expect((await request(app).post(`/api/v1/certificates/${c.id}/cancellation-requests`).set('Authorization', bearer('do1')).send({ reason: 'again please' })).status).toBe(409);
    // the requester cannot approve their own request
    expect((await request(app).post(`/api/v1/change-requests/${req.body.id}/approve`).set('Authorization', bearer('state1')).send({})).status).toBe(403);
    // a district officer cannot approve at all
    expect((await request(app).post(`/api/v1/change-requests/${req.body.id}/approve`).set('Authorization', bearer('do1')).send({})).status).toBe(403);

    await request(app).post(`/api/v1/change-requests/${req.body.id}/approve`).set('Authorization', bearer('state2')).send({}).expect(200);
    const after = await db.certificate.findUniqueOrThrow({ where: { id: c.id } });
    expect(after).toMatchObject({ status: 'REVOKED', version: 2 });
    const ev = await db.outboxEvent.findFirst({ where: { eventType: EventTypes.CertificateRevoked, aggregateId: c.id } });
    const parsed = parseEvent(ev!.envelope);
    expect(parsed.ok && parsed.event.payload).toMatchObject({ certificate: { status: 'REVOKED', version: 2 } });
    // the old PDF still downloads but is stamped CANCELLED (never looks genuine, N4)
    expect((await request(app).get(`/api/v1/public/certificates/${c.certificateNumber}/pdf?code=${c.verificationCode}`)).status).toBe(200);
    // a revoked certificate cannot be changed again
    expect((await request(app).post(`/api/v1/certificates/${c.id}/cancellation-requests`).set('Authorization', bearer('do1')).send({ reason: 'again please' })).status).toBe(409);
  });
});

describe('M8: candidate name correction', () => {
  it('candidate asks with the private code; once approved the new certificate is valid and the old points to it', async () => {
    const old = await issueOne(970);
    const url = `/api/v1/public/certificates/${old.certificateNumber}/correction-requests`;
    expect((await request(app).post(url).send({ code: 'y'.repeat(22), holderName: 'Asha R. Verma', reason: 'Middle initial missing' })).status).toBe(404);
    const created = await request(app).post(url).send({ code: old.verificationCode, holderName: 'Asha R. Verma', reason: 'Middle initial missing' }).expect(201);

    const res = await request(app).post(`/api/v1/change-requests/${created.body.id}/approve`).set('Authorization', bearer('state1')).send({}).expect(200);
    const replacement = await db.certificate.findUniqueOrThrow({ where: { id: res.body.certificate.id } });
    const superseded = await db.certificate.findUniqueOrThrow({ where: { id: old.id } });
    expect(replacement).toMatchObject({ status: 'ISSUED', holderName: 'Asha R. Verma', issuanceReason: 'CORRECTION', replacesCertificateId: old.id });
    expect(replacement.certificateNumber).not.toBe(old.certificateNumber);
    expect(superseded).toMatchObject({ status: 'SUPERSEDED', holderName: 'Candidate 970', version: 2 }); // old data kept
    expect(await db.certificate.count({ where: { candidateId: old.candidateId, status: 'ISSUED' } })).toBe(1);

    const sup = parseEvent((await db.outboxEvent.findFirstOrThrow({ where: { eventType: EventTypes.CertificateSuperseded, aggregateId: old.id } })).envelope);
    expect(sup.ok && sup.event.payload).toMatchObject({
      changeType: 'CORRECTION',
      certificate: { status: 'SUPERSEDED', supersededByCertificateNumber: replacement.certificateNumber },
    });
    const iss = parseEvent((await db.outboxEvent.findFirstOrThrow({ where: { eventType: EventTypes.CertificateIssued, aggregateId: replacement.id } })).envelope);
    expect(iss.ok && iss.event.payload).toMatchObject({ certificate: { replacesCertificateNumber: old.certificateNumber, issuanceReason: 'CORRECTION' } });

    const detail = await request(app).get(`/api/v1/certificates/${old.id}`).set('Authorization', bearer('state1')).expect(200);
    expect(detail.body.replacedBy).toMatchObject({ certificateNumber: replacement.certificateNumber, status: 'ISSUED' });
    expect(detail.body.audit.map((a: { action: string }) => a.action)).toEqual(['certificate.issued', 'change_request.correction_requested', 'certificate.superseded']);
  });

  it('an issued certificate is immutable in the database itself (trigger)', async () => {
    const c = await issueOne(980);
    await expect(db.certificate.update({ where: { id: c.id }, data: { holderName: 'Someone Else', version: 2 } })).rejects.toThrow(/immutable/);
  });
});

describe('M11: the certificate event log can be replayed', () => {
  it('SYSTEM_ADMIN re-queues every certificate.* event for the relay; nobody else can', async () => {
    await issueOne(990);
    await db.outboxEvent.updateMany({ where: { eventType: { startsWith: 'certificate.' } }, data: { publishedAt: new Date() } });
    const total = await db.outboxEvent.count({ where: { eventType: { startsWith: 'certificate.' } } });
    const admin = `Bearer ${signAccessToken({ sub: randomUUID(), role: 'SYSTEM_ADMIN' }, { secret: SECRET, ttlSeconds: 900 }).token}`;
    expect((await request(app).post('/api/v1/admin/event-log/replay').set('Authorization', bearer('state1')).send({})).status).toBe(403);
    const res = await request(app).post('/api/v1/admin/event-log/replay').set('Authorization', admin).send({}).expect(200);
    expect(res.body).toEqual({ requeued: total, totalCertificateEvents: total });
    expect(await db.outboxEvent.count({ where: { eventType: { startsWith: 'certificate.' }, publishedAt: null } })).toBe(total);
  });
});
