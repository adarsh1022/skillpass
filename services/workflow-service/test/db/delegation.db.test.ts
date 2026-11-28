/**
 * Moment M9 (officer on leave: work moves to a colleague, or a senior finds out automatically)
 * and never-rule N1 (nobody acts through a hand-over that has ended), on a REAL PostgreSQL 16.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger, signAccessToken, type StaffIdentity } from '@skillpass/service-kit';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createApp } from '../../src/app';
import { prismaUserStore } from '../../src/auth/users';
import { createPrismaClient, type Db } from '../../src/db';
import { configureSla, escalateOverdue } from '../../src/workflow/service';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const logger = createLogger({ service: 'delegation-db-test', level: 'silent' });
const up = async () => undefined;
const csv = readFileSync(join(__dirname, '..', '..', '..', '..', 'demo', 'batch-elec-valid.csv'));

let db: Db;
let app: ReturnType<typeof createApp>;
const who: Record<string, StaffIdentity & { email: string }> = {};
const bearer = (k: string) => `Bearer ${signAccessToken(who[k]!, { secret: SECRET, ttlSeconds: 900 }).token}`;

beforeAll(async () => {
  db = createPrismaClient(inject('databaseUrl'), logger);
  app = createApp({ logger, readinessChecks: { postgres: up, rabbitmq: up }, auth: { users: prismaUserStore(db), jwtSecret: SECRET, tokenTtlSeconds: 900 }, db });
  const sat = await db.trainingCenter.create({ data: { code: 'TC-SAT-01', name: 'Satara Skills Centre', districtCode: 'MH-SAT', stateCode: 'MH' } });
  const mk = async (k: string, role: StaffIdentity['role'], extra: { trainingCenterId?: string; districtCode?: string } = {}) => {
    const email = `${k}@deleg.local`;
    const u = await db.user.create({ data: { email, fullName: k, passwordHash: 'x', role, ...extra } });
    who[k] = { sub: u.id, role, email, ...extra };
  };
  await mk('tcSat', 'TRAINING_CENTER_ADMIN', { trainingCenterId: sat.id });
  await mk('sat1', 'DISTRICT_OFFICER', { districtCode: 'MH-SAT' });
  await mk('sat2', 'DISTRICT_OFFICER', { districtCode: 'MH-SAT' }); // goes on leave
  await mk('kol1', 'DISTRICT_OFFICER', { districtCode: 'MH-KOL' }); // neighbouring district
  await mk('state', 'STATE_OFFICER');
  await db.course.upsert({ where: { code: 'TAIL-201' }, create: { code: 'TAIL-201', name: 'Tailoring 2' }, update: {} });
  await db.courseRuleSet.create({ data: { courseCode: 'TAIL-201', version: 1, status: 'ACTIVE', rules: { minAttendancePct: 60, minAssessmentScore: 30, requirePracticalPass: false }, createdById: who.state!.sub, activatedAt: new Date() } });
}, 180_000);
afterAll(async () => {
  configureSla({ districtHours: 48, stateHours: 24 });
  await db?.$disconnect();
});

let seq = 0;
async function submitted() {
  const b = await request(app).post('/api/v1/batches').set('Authorization', bearer('tcSat')).send({ code: `SAT-${Date.now()}-${seq++}`, courseCode: 'TAIL-201', startDate: '2026-08-01', endDate: '2026-10-31' }).expect(201);
  await request(app).put(`/api/v1/batches/${b.body.id}/candidates`).set('Authorization', bearer('tcSat')).set('Content-Type', 'text/csv').send(csv).expect(200);
  await request(app).post(`/api/v1/batches/${b.body.id}/submit`).set('Authorization', bearer('tcSat')).expect(200);
  return b.body.id as string;
}
const decide = (id: string, k: string, body: Record<string, unknown>) => request(app).post(`/api/v1/batches/${id}/decisions`).set('Authorization', bearer(k)).send(body);
const handOver = (from: string, to: string, endsAt = new Date(Date.now() + 3_600_000).toISOString()) =>
  request(app).post('/api/v1/delegations').set('Authorization', bearer(from)).send({ toEmail: who[to]!.email, endsAt, reason: 'Annual leave' });

describe('M9: an officer on leave hands the queue to a colleague', () => {
  it('a colleague from another district covers the absent officer’s quorum slot; it is recorded who acted for whom', async () => {
    const id = await submitted();
    const d = await handOver('sat2', 'kol1').expect(201);
    const queue = await request(app).get('/api/v1/queue').set('Authorization', bearer('kol1')).expect(200);
    const item = queue.body.items.find((b: { id: string }) => b.id === id);
    expect(item).toBeDefined();
    expect(item.coveringFor).toEqual([who.sat2!.sub]);

    await decide(id, 'sat1', { decision: 'APPROVE' }).expect(200);
    expect((await decide(id, 'kol1', { decision: 'APPROVE' })).status).toBe(403); // not their district in person
    const res = await decide(id, 'kol1', { decision: 'APPROVE', onBehalfOf: who.sat2!.sub }).expect(200);
    expect(res.body.status).toBe('DISTRICT_APPROVED');

    const approval = await db.batchApproval.findFirstOrThrow({ where: { batchId: id, officerId: who.sat2!.sub } });
    expect(approval.actedById).toBe(who.kol1!.sub);
    const trail = await db.auditEvent.findFirstOrThrow({ where: { entityId: id, action: 'batch.district_approved' } });
    expect(trail.data).toMatchObject({ onBehalfOf: who.sat2!.sub, delegationId: d.body.id });
  });
});

describe('N1: an ended or revoked hand-over grants nothing; one person never counts twice', () => {
  it('expired hand-over -> 403 and the batch is not even visible', async () => {
    const id = await submitted();
    await db.delegation.create({
      data: { fromOfficerId: who.sat2!.sub, toOfficerId: who.kol1!.sub, reason: 'old leave', startsAt: new Date(Date.now() - 7_200_000), endsAt: new Date(Date.now() - 3_600_000) },
    });
    // the active hand-over from the previous test still exists: revoke it first
    const mine = await request(app).get('/api/v1/delegations').set('Authorization', bearer('sat2')).expect(200);
    for (const g of mine.body.given.filter((x: { active: boolean }) => x.active)) {
      await request(app).post(`/api/v1/delegations/${g.id}/revoke`).set('Authorization', bearer('sat2')).expect(200);
    }
    expect((await decide(id, 'kol1', { decision: 'APPROVE', onBehalfOf: who.sat2!.sub })).status).toBe(404);
    expect((await request(app).get(`/api/v1/batches/${id}`).set('Authorization', bearer('kol1'))).status).toBe(404);
    expect((await request(app).get('/api/v1/queue').set('Authorization', bearer('kol1'))).body.items.map((b: { id: string }) => b.id)).not.toContain(id);
  });

  it('acting on behalf of someone who never handed over is refused', async () => {
    const id = await submitted();
    expect((await decide(id, 'sat1', { decision: 'APPROVE', onBehalfOf: who.sat2!.sub })).status).toBe(403);
  });

  it('a delegate who already approved in person cannot add a second approval as the delegate', async () => {
    const id = await submitted();
    await handOver('sat2', 'sat1').expect(201);
    await decide(id, 'sat1', { decision: 'APPROVE' }).expect(200);
    expect((await decide(id, 'sat1', { decision: 'APPROVE', onBehalfOf: who.sat2!.sub })).status).toBe(409);
    expect((await db.batch.findUniqueOrThrow({ where: { id } })).status).toBe('SUBMITTED');
  });

  it('hand-overs must be to an active district officer, in the future, not to yourself', async () => {
    expect((await handOver('sat1', 'state')).status).toBe(400);
    expect((await handOver('sat1', 'sat1')).status).toBe(400);
    expect((await handOver('sat1', 'kol1', new Date(Date.now() - 1000).toISOString())).status).toBe(400);
    expect((await request(app).post('/api/v1/delegations').set('Authorization', bearer('state')).send({ toEmail: who.kol1!.email, endsAt: new Date(Date.now() + 60_000).toISOString(), reason: 'x x x' })).status).toBe(403);
  });
});

describe('M9: nothing sits past its deadline unnoticed', () => {
  it('overdue batches are escalated exactly once (even with two sweepers) and listed for the state office', async () => {
    configureSla({ districtHours: 0.0001, stateHours: 24 }); // 0.36 s
    const id = await submitted();
    configureSla({ districtHours: 48, stateHours: 24 });
    await new Promise((r) => setTimeout(r, 600));

    const [a, b] = await Promise.all([escalateOverdue(db), escalateOverdue(db)]);
    expect(a + b).toBeGreaterThanOrEqual(1);
    expect(await db.auditEvent.count({ where: { entityId: id, action: 'batch.escalated' } })).toBe(1);
    await escalateOverdue(db);
    expect(await db.auditEvent.count({ where: { entityId: id, action: 'batch.escalated' } })).toBe(1);

    const stuck = await request(app).get('/api/v1/batches/stuck').set('Authorization', bearer('state')).expect(200);
    const row = stuck.body.items.find((x: { id: string }) => x.id === id);
    expect(row).toMatchObject({ status: 'SUBMITTED', required: 2 });
    expect(row.escalatedAt).not.toBeNull();
    expect((await request(app).get('/api/v1/batches/stuck').set('Authorization', bearer('sat1'))).status).toBe(403);

    // a decision moves the stage on and sets a fresh deadline: no longer stuck
    await decide(id, 'sat1', { decision: 'RETURN', reason: 'Please re-upload with DOB' }).expect(200);
    const after = await request(app).get('/api/v1/batches/stuck').set('Authorization', bearer('state')).expect(200);
    expect(after.body.items.map((x: { id: string }) => x.id)).not.toContain(id);
  });
});
