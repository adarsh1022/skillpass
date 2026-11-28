/** F3: large batches get a quality-team review between the district and state stages (real PostgreSQL). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger, signAccessToken, type StaffIdentity } from '@skillpass/service-kit';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createApp } from '../../src/app';
import { prismaUserStore } from '../../src/auth/users';
import { createPrismaClient, type Db } from '../../src/db';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const logger = createLogger({ service: 'quality-db-test', level: 'silent' });
const up = async () => undefined;
const csv = readFileSync(join(__dirname, '..', '..', '..', '..', 'demo', 'batch-elec-valid.csv')); // 6 candidates

let db: Db;
let app: ReturnType<typeof createApp>;
const who: Record<string, StaffIdentity> = {};
const bearer = (k: string) => `Bearer ${signAccessToken(who[k]!, { secret: SECRET, ttlSeconds: 900 }).token}`;

beforeAll(async () => {
  db = createPrismaClient(inject('databaseUrl'), logger);
  app = createApp({ logger, readinessChecks: { postgres: up, rabbitmq: up }, auth: { users: prismaUserStore(db), jwtSecret: SECRET, tokenTtlSeconds: 900 }, db });
  const tc = await db.trainingCenter.create({ data: { code: 'TC-QA-01', name: 'QA Centre', districtCode: 'MH-QA', stateCode: 'MH' } });
  const mk = async (k: string, role: StaffIdentity['role'], extra: { trainingCenterId?: string; districtCode?: string } = {}) => {
    const u = await db.user.create({ data: { email: `${k}@qa.local`, fullName: k, passwordHash: 'x', role, ...extra } });
    who[k] = { sub: u.id, role, ...extra };
  };
  await mk('tc', 'TRAINING_CENTER_ADMIN', { trainingCenterId: tc.id });
  await mk('d1', 'DISTRICT_OFFICER', { districtCode: 'MH-QA' });
  await mk('d2', 'DISTRICT_OFFICER', { districtCode: 'MH-QA' });
  await mk('qa', 'QUALITY_OFFICER');
  await mk('st', 'STATE_OFFICER');
  for (const [code, threshold] of [['BIG-301', 5], ['SMALL-301', 100]] as const) {
    await request(app).post('/api/v1/courses').set('Authorization', bearer('st')).send({ code, name: code }).expect(201);
    await request(app)
      .post(`/api/v1/courses/${code}/rule-sets`)
      .set('Authorization', bearer('st'))
      .send({ rules: { minAttendancePct: 75, minAssessmentScore: 40, requirePracticalPass: true, qualityReviewMinCandidates: threshold } })
      .expect(201);
  }
}, 180_000);
afterAll(async () => {
  await db?.$disconnect();
});

let seq = 0;
async function districtApproved(courseCode: string) {
  const b = await request(app).post('/api/v1/batches').set('Authorization', bearer('tc')).send({ code: `QA-${Date.now()}-${seq++}`, courseCode, startDate: '2026-08-01', endDate: '2026-10-31' }).expect(201);
  await request(app).put(`/api/v1/batches/${b.body.id}/candidates`).set('Authorization', bearer('tc')).set('Content-Type', 'text/csv').send(csv).expect(200);
  await request(app).post(`/api/v1/batches/${b.body.id}/submit`).set('Authorization', bearer('tc')).expect(200);
  await request(app).post(`/api/v1/batches/${b.body.id}/decisions`).set('Authorization', bearer('d1')).send({ decision: 'APPROVE' }).expect(200);
  const last = await request(app).post(`/api/v1/batches/${b.body.id}/decisions`).set('Authorization', bearer('d2')).send({ decision: 'APPROVE' }).expect(200);
  return { id: b.body.id as string, status: last.body.status as string };
}
const decide = (id: string, k: string, body: Record<string, unknown>) => request(app).post(`/api/v1/batches/${id}/decisions`).set('Authorization', bearer(k)).send(body);

describe('F3: quality review of large batches', () => {
  it('a batch at or above the course threshold goes to the quality team; only they can move it on', async () => {
    const { id, status } = await districtApproved('BIG-301');
    expect(status).toBe('QUALITY_REVIEW');
    expect((await decide(id, 'st', { decision: 'APPROVE' })).status).toBe(403); // state must wait
    expect((await decide(id, 'd1', { decision: 'APPROVE' })).status).toBe(409); // district stage is over
    const queue = await request(app).get('/api/v1/queue').set('Authorization', bearer('qa')).expect(200);
    expect(queue.body.items.map((b: { id: string }) => b.id)).toContain(id);

    await decide(id, 'qa', { decision: 'APPROVE' }).expect(200);
    expect((await db.batch.findUniqueOrThrow({ where: { id } })).status).toBe('DISTRICT_APPROVED');
    expect((await decide(id, 'qa', { decision: 'APPROVE' })).status).toBe(409);
    const final = await decide(id, 'st', { decision: 'APPROVE' }).expect(200);
    expect(final.body.status).toBe('STATE_APPROVED');
    const actions = (await db.auditEvent.findMany({ where: { entityId: id }, orderBy: { id: 'asc' } })).map((a) => a.action);
    expect(actions).toContain('batch.quality_approved');
  });

  it('the quality team can send a large batch back to the centre', async () => {
    const { id } = await districtApproved('BIG-301');
    await decide(id, 'qa', { decision: 'RETURN', reason: 'Attendance sheet for E-0003 is missing' }).expect(200);
    expect((await db.batch.findUniqueOrThrow({ where: { id } })).status).toBe('RETURNED');
  });

  it('a small batch skips quality review', async () => {
    const { status } = await districtApproved('SMALL-301');
    expect(status).toBe('DISTRICT_APPROVED');
  });
});
