/**
 * Workflow against a REAL PostgreSQL 16 (embedded-postgres, all migrations applied).
 * Proves assignment moments M1 (bad spreadsheet saves nothing), M2 (rule versions), M3 (two
 * officers at once advance the batch once), send-back + resubmit, outbox events on final
 * approval, and the never-rules N1 (step not yours) and N7 (traceable decisions).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventTypes, parseEvent } from '@skillpass/contracts';
import { createLogger, signAccessToken, type StaffIdentity } from '@skillpass/service-kit';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createApp } from '../../src/app';
import { prismaUserStore } from '../../src/auth/users';
import { createPrismaClient, type Db } from '../../src/db';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const logger = createLogger({ service: 'workflow-db-test', level: 'silent' });
const up = async () => undefined;
const csv = (f: string) => readFileSync(join(__dirname, '..', '..', '..', '..', 'demo', f));

let db: Db;
let app: ReturnType<typeof createApp>;
const ids: Record<string, StaffIdentity> = {};
const bearer = (who: string) => `Bearer ${signAccessToken(ids[who]!, { secret: SECRET, ttlSeconds: 900 }).token}`;

beforeAll(async () => {
  db = createPrismaClient(inject('databaseUrl'), logger);
  app = createApp({
    logger,
    readinessChecks: { postgres: up, rabbitmq: up },
    auth: { users: prismaUserStore(db), jwtSecret: SECRET, tokenTtlSeconds: 900 },
    db,
  });
  const pun = await db.trainingCenter.create({ data: { code: 'TC-PUN-01', name: 'Pune Skills Centre', districtCode: 'MH-PUN', stateCode: 'MH' } });
  const nag = await db.trainingCenter.create({ data: { code: 'TC-NAG-01', name: 'Nagpur Skills Centre', districtCode: 'MH-NAG', stateCode: 'MH' } });
  const mk = async (key: string, role: StaffIdentity['role'], extra: { trainingCenterId?: string; districtCode?: string } = {}) => {
    const u = await db.user.create({ data: { email: `${key}@t.local`, fullName: key, passwordHash: 'x', role, ...extra } });
    ids[key] = { sub: u.id, role, ...extra };
  };
  await mk('tcPune', 'TRAINING_CENTER_ADMIN', { trainingCenterId: pun.id });
  await mk('tcNagpur', 'TRAINING_CENTER_ADMIN', { trainingCenterId: nag.id });
  await mk('do1', 'DISTRICT_OFFICER', { districtCode: 'MH-PUN' });
  await mk('do2', 'DISTRICT_OFFICER', { districtCode: 'MH-PUN' });
  await mk('do3', 'DISTRICT_OFFICER', { districtCode: 'MH-PUN' });
  await mk('doNagpur', 'DISTRICT_OFFICER', { districtCode: 'MH-NAG' });
  await mk('state', 'STATE_OFFICER');

  await request(app).post('/api/v1/courses').set('Authorization', bearer('state')).send({ code: 'ELEC-101', name: 'Electrician Level 1' }).expect(201);
  await request(app)
    .post('/api/v1/courses/ELEC-101/rule-sets')
    .set('Authorization', bearer('state'))
    .send({ rules: { minAttendancePct: 75, minAssessmentScore: 40, requirePracticalPass: true } })
    .expect(201);
}, 180_000);

afterAll(async () => {
  await db?.$disconnect();
});

let seq = 0;
async function newBatch(as = 'tcPune') {
  const res = await request(app)
    .post('/api/v1/batches')
    .set('Authorization', bearer(as))
    .send({ code: `B-${Date.now()}-${seq++}`, courseCode: 'ELEC-101', startDate: '2026-08-01', endDate: '2026-10-31' })
    .expect(201);
  return res.body.id as string;
}
const upload = (batchId: string, body: Buffer, as = 'tcPune') =>
  request(app).put(`/api/v1/batches/${batchId}/candidates`).set('Authorization', bearer(as)).set('Content-Type', 'text/csv').send(body);
const submit = (batchId: string) => request(app).post(`/api/v1/batches/${batchId}/submit`).set('Authorization', bearer('tcPune'));
const decide = (batchId: string, who: string, decision: string, reason?: string) =>
  request(app).post(`/api/v1/batches/${batchId}/decisions`).set('Authorization', bearer(who)).send({ decision, ...(reason ? { reason } : {}) });

async function submittedBatch() {
  const id = await newBatch();
  await upload(id, csv('batch-elec-valid.csv')).expect(200);
  await submit(id).expect(200);
  return id;
}

describe('M1: spreadsheet upload is all-or-nothing', () => {
  it('a file with bad rows returns every error and saves nothing; a good file then saves all rows', async () => {
    const id = await newBatch();
    const bad = await upload(id, csv('batch-elec-with-errors.csv'));
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('SPREADSHEET_INVALID');
    expect(bad.body.error.details).toHaveLength(5);
    expect(await db.candidate.count({ where: { batchId: id } })).toBe(0);

    const good = await upload(id, csv('batch-elec-valid.csv'));
    expect(good.status).toBe(200);
    expect(await db.candidate.count({ where: { batchId: id } })).toBe(6);

    // re-upload replaces, never duplicates
    await upload(id, csv('batch-elec-valid.csv')).expect(200);
    expect(await db.candidate.count({ where: { batchId: id } })).toBe(6);
  });

  it('preview shows who qualifies and why', async () => {
    const id = await newBatch();
    await upload(id, csv('batch-elec-valid.csv')).expect(200);
    const res = await request(app).get(`/api/v1/batches/${id}/eligibility`).set('Authorization', bearer('tcPune')).expect(200);
    expect(res.body.summary).toEqual({ total: 6, eligible: 3 });
    expect(res.body.ruleSet.version).toBe(1);
    const sneha = res.body.candidates.find((c: { enrollmentNo: string }) => c.enrollmentNo === 'E-0003');
    expect(sneha).toMatchObject({ eligible: false, reason: 'Attendance 70 below required 75' });
  });
});

describe('M3: concurrent district approvals advance the batch exactly once', () => {
  it('three officers approving at the same moment (2 required) -> one transition, one audit row', async () => {
    const id = await submittedBatch();
    const results = await Promise.all(['do1', 'do2', 'do3'].map((who) => decide(id, who, 'APPROVE')));
    const statuses = results.map((r) => r.status).sort();
    // two approvals land (one of them triggers the transition); the third arrives after the
    // batch has moved on and is refused rather than counted
    expect(statuses).toEqual([200, 200, 409]);
    const batch = await db.batch.findUniqueOrThrow({ where: { id } });
    expect(batch.status).toBe('DISTRICT_APPROVED');
    expect(await db.auditEvent.count({ where: { entityId: id, action: 'batch.district_approved' } })).toBe(1);
    expect(await db.batchApproval.count({ where: { batchId: id, stage: 'DISTRICT' } })).toBe(2);
  });

  it('the same officer cannot approve twice (one officer never counts twice)', async () => {
    const id = await submittedBatch();
    const [a, b] = await Promise.all([decide(id, 'do1', 'APPROVE'), decide(id, 'do1', 'APPROVE')]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await db.batch.findUniqueOrThrow({ where: { id } })).status).toBe('SUBMITTED');
  });
});

describe('N1: nobody acts at a step that is not theirs', () => {
  it('wrong district cannot even see it; wrong roles and wrong stages are refused', async () => {
    const id = await submittedBatch();
    expect((await decide(id, 'doNagpur', 'APPROVE')).status).toBe(404);
    expect((await request(app).get(`/api/v1/batches/${id}`).set('Authorization', bearer('tcNagpur'))).status).toBe(404);
    expect((await decide(id, 'state', 'APPROVE')).status).toBe(403); // state acts only after district
    expect((await decide(id, 'tcPune', 'APPROVE')).status).toBe(403);
    await decide(id, 'do1', 'APPROVE').expect(200);
    await decide(id, 'do2', 'APPROVE').expect(200);
    expect((await decide(id, 'do3', 'APPROVE')).status).toBe(409); // district stage is over
    expect((await upload(id, csv('batch-elec-valid.csv'))).status).toBe(409); // no edits once submitted
  });

  it('reject and send-back require a reason', async () => {
    const id = await submittedBatch();
    expect((await decide(id, 'do1', 'RETURN')).status).toBe(400);
    expect((await decide(id, 'do1', 'REJECT')).status).toBe(400);
  });
});

describe('send back -> fix -> resubmit (F1/F2)', () => {
  it('a returned batch is corrected and resubmitted as round 2; round-1 approvals do not count', async () => {
    const id = await submittedBatch();
    await decide(id, 'do1', 'APPROVE').expect(200);
    await decide(id, 'do2', 'RETURN', 'Marks for E-0004 look wrong, please recheck').expect(200);
    let batch = await db.batch.findUniqueOrThrow({ where: { id } });
    expect(batch).toMatchObject({ status: 'RETURNED', decisionReason: 'Marks for E-0004 look wrong, please recheck' });

    expect((await submit(id)).status).toBe(409); // must upload the corrected sheet first
    const fixed = Buffer.from(csv('batch-elec-valid.csv').toString().replace('E-0004,Imran Shaikh,9834567890,95,38', 'E-0004,Imran Shaikh,9834567890,95,58'));
    await upload(id, fixed).expect(200);
    const resubmit = await submit(id).expect(200);
    expect(resubmit.body).toMatchObject({ round: 2, eligible: 4 });

    await decide(id, 'do1', 'APPROVE').expect(200); // allowed again: new round
    batch = await db.batch.findUniqueOrThrow({ where: { id } });
    expect(batch.status).toBe('SUBMITTED'); // do1's round-1 approval did not count towards round 2
    await decide(id, 'do3', 'APPROVE').expect(200);
    expect((await db.batch.findUniqueOrThrow({ where: { id } })).status).toBe('DISTRICT_APPROVED');
    // round-1 history is intact
    expect(await db.candidate.count({ where: { batchId: id, round: 1 } })).toBe(6);
    expect(await db.eligibilityEvaluation.count({ where: { batchId: id } })).toBe(12);
  });
});

describe('final approval emits one outbox event per eligible candidate (outbox, N7)', () => {
  it('STATE_APPROVED + exactly the eligible candidates as valid certification events, correlated and audited', async () => {
    const id = await submittedBatch();
    await decide(id, 'do1', 'APPROVE').expect(200);
    await decide(id, 'do2', 'APPROVE').expect(200);
    const res = await decide(id, 'state', 'APPROVE').set('X-Request-Id', 'demo-approval-1').expect(200);
    expect(res.body).toMatchObject({ status: 'STATE_APPROVED', certificationsRequested: 3 });

    const rows = await db.outboxEvent.findMany({ where: { eventType: EventTypes.CandidateCertificationApproved } });
    const mine = rows.map((r) => parseEvent(r.envelope)).filter((p) => p.ok && (p.event.payload as { batchId: string }).batchId === id);
    expect(mine).toHaveLength(3);
    for (const p of mine) {
      if (!p.ok) throw new Error('invalid');
      expect(p.event.correlationId).toBe('demo-approval-1');
      expect(p.event.payload).toMatchObject({ ruleSetVersion: 1, courseCode: 'ELEC-101', districtCode: 'MH-PUN' });
    }
    expect(mine.map((p) => p.ok && (p.event.payload as { enrollmentNo: string }).enrollmentNo).sort()).toEqual(['E-0001', 'E-0002', 'E-0006']);

    const trail = await request(app).get(`/api/v1/audit?entityType=batch&entityId=${id}`).set('Authorization', bearer('state')).expect(200);
    const actions = trail.body.items.map((a: { action: string }) => a.action);
    expect(actions).toEqual([
      'batch.created',
      'batch.candidates_uploaded',
      'batch.submitted',
      'batch.district_approval_recorded',
      'batch.district_approved',
      'batch.state_approved',
    ]);
    const final = trail.body.items.at(-1);
    expect(final).toMatchObject({ actorId: ids.state!.sub, actorRole: 'STATE_OFFICER', correlationId: 'demo-approval-1' });
    expect(final.data).toMatchObject({ ruleSetVersion: 1, certificationsRequested: 3 });

    // a decided batch cannot be decided again
    expect((await decide(id, 'state', 'APPROVE')).status).toBe(409);
  });

  it('a rejection emits workflow.batch.rejected', async () => {
    const id = await submittedBatch();
    await decide(id, 'do1', 'REJECT', 'Centre not accredited for this course').expect(200);
    const ev = await db.outboxEvent.findFirst({ where: { eventType: EventTypes.BatchRejected, aggregateId: id } });
    expect(ev).not.toBeNull();
  });
});

describe('M2: raising the pass mark does not change decided batches', () => {
  it('old batch keeps v1 and its results; new batch is judged by v2; every decision names its version', async () => {
    const decided = await submittedBatch(); // judged under v1 (3 eligible)
    await request(app)
      .post('/api/v1/courses/ELEC-101/rule-sets')
      .set('Authorization', bearer('state'))
      .send({ rules: { minAttendancePct: 75, minAssessmentScore: 60, requirePracticalPass: true } })
      .expect(201);

    const old = await request(app).get(`/api/v1/batches/${decided}/eligibility`).set('Authorization', bearer('do1')).expect(200);
    expect(old.body).toMatchObject({ mode: 'decided', ruleSet: { version: 1 }, summary: { eligible: 3 } });

    const fresh = await submittedBatch();
    const now = await request(app).get(`/api/v1/batches/${fresh}/eligibility`).set('Authorization', bearer('do1')).expect(200);
    expect(now.body).toMatchObject({ mode: 'decided', ruleSet: { version: 2 }, summary: { eligible: 2 } });

    const versions = await request(app).get('/api/v1/courses/ELEC-101/rule-sets').set('Authorization', bearer('state')).expect(200);
    expect(versions.body.items.map((r: { version: number; status: string }) => `${r.version}:${r.status}`)).toEqual(['2:ACTIVE', '1:RETIRED']);
    // only the state office may change rules
    expect(
      (await request(app).post('/api/v1/courses/ELEC-101/rule-sets').set('Authorization', bearer('do1')).send({ rules: { minAttendancePct: 1, minAssessmentScore: 1, requirePracticalPass: false } })).status,
    ).toBe(403);
  });

  it('an activated rule version cannot be edited in the database (immutability trigger)', async () => {
    const v1 = await db.courseRuleSet.findFirstOrThrow({ where: { courseCode: 'ELEC-101', version: 1 } });
    await expect(db.courseRuleSet.update({ where: { id: v1.id }, data: { rules: { minAttendancePct: 0 } } })).rejects.toThrow(/immutable/);
  });
});

describe('officer queue', () => {
  it('shows a district officer only batches of their district that they have not decided yet', async () => {
    const id = await submittedBatch();
    const before = await request(app).get('/api/v1/queue').set('Authorization', bearer('do1')).expect(200);
    expect(before.body.items.map((b: { id: string }) => b.id)).toContain(id);
    await decide(id, 'do1', 'APPROVE').expect(200);
    const after = await request(app).get('/api/v1/queue').set('Authorization', bearer('do1')).expect(200);
    expect(after.body.items.map((b: { id: string }) => b.id)).not.toContain(id);
    const nagpur = await request(app).get('/api/v1/queue').set('Authorization', bearer('doNagpur')).expect(200);
    expect(nagpur.body.items.map((b: { id: string }) => b.id)).not.toContain(id);
  });
});
