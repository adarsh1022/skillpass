import { Writable } from 'node:stream';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createHttpApp, createLogger, currentCorrelation, requireAuth, signAccessToken } from '../src';

const logger = createLogger({ service: 'test', level: 'silent' });
const up = async () => undefined;
const down = async () => {
  throw new Error('ECONNREFUSED');
};

describe('correlation context over HTTP', () => {
  const app = createHttpApp({
    service: 'test',
    logger,
    readinessChecks: {},
    routes: (a) => {
      a.post('/echo', async (req, res) => {
        await new Promise((r) => setTimeout(r, 5)); // survive an async hop
        res.json({ ctx: currentCorrelation() ?? null, requestId: req.requestId, body: req.body });
      });
    },
  });

  it('is the inbound X-Request-Id and survives JSON body parsing and async hops', async () => {
    const res = await request(app).post('/echo').set('X-Request-Id', 'trace-abc.1').send({ a: 1 });
    expect(res.body).toEqual({ ctx: { correlationId: 'trace-abc.1' }, requestId: 'trace-abc.1', body: { a: 1 } });
  });

  it('is a generated id when none (or a malformed one) is sent', async () => {
    const res = await request(app).post('/echo').set('X-Request-Id', 'has spaces').send({});
    expect(res.body.ctx.correlationId).toBe(res.headers['x-request-id']);
    expect(res.body.ctx.correlationId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('concurrent requests never see each other\'s correlation id', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `req-${i}`);
    const results = await Promise.all(ids.map((id) => request(app).post('/echo').set('X-Request-Id', id).send({})));
    expect(results.map((r) => r.body.ctx.correlationId)).toEqual(ids);
  });
});

describe('structured request logs', () => {
  it('carry requestId, userId and role, and never the token or the query string', async () => {
    const lines: Array<Record<string, unknown>> = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(JSON.parse(chunk.toString()));
        cb();
      },
    });
    const capture = pino({ level: 'info', base: { service: 'test' } }, sink);
    const secret = 'test-secret-0123456789abcdef0123456789';
    const app = createHttpApp({
      service: 'test',
      logger: capture,
      readinessChecks: {},
      routes: (a) => a.get('/private', requireAuth({ secret }), (_req, res) => res.json({ ok: true })),
    });
    const { token } = signAccessToken({ sub: '11111111-1111-4111-8111-111111111111', role: 'SYSTEM_ADMIN' }, { secret, ttlSeconds: 60 });

    await request(app).get('/private?code=SECRETCODE').set('X-Request-Id', 'log-1').set('Authorization', `Bearer ${token}`);
    await new Promise((r) => setImmediate(r));

    const entry = lines.find((l) => l.msg === 'request');
    expect(entry).toMatchObject({
      service: 'test',
      requestId: 'log-1',
      userId: '11111111-1111-4111-8111-111111111111',
      role: 'SYSTEM_ADMIN',
      method: 'GET',
      path: '/private',
      status: 200,
    });
    const raw = JSON.stringify(lines);
    expect(raw).not.toContain(token);
    expect(raw).not.toContain('SECRETCODE');
  });
});

describe('readiness with optional (degradable) dependencies', () => {
  const make = (checks: Record<string, () => Promise<unknown>>, optional: Record<string, () => Promise<unknown>>) =>
    createHttpApp({ service: 'test', logger, readinessChecks: checks, optionalReadinessChecks: optional });

  it('optional dependency down -> 200 "degraded", reported as non-critical', async () => {
    const res = await request(make({ postgres: up }, { redis: down })).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.redis).toMatchObject({ status: 'down', critical: false, error: 'ECONNREFUSED' });
    expect(res.body.checks.postgres.status).toBe('up');
  });

  it('critical dependency down -> 503 even if optional ones are up', async () => {
    const res = await request(make({ postgres: down }, { redis: up })).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('not_ready');
  });

  it('everything up -> 200 "ready"', async () => {
    const res = await request(make({ postgres: up }, { redis: up })).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
  });
});
