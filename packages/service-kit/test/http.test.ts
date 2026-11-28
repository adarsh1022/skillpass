import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { HttpError, createHttpApp, createLogger } from '../src';

const logger = createLogger({ service: 'test', level: 'silent' });

function makeApp(checks: Record<string, () => Promise<unknown>>) {
  return createHttpApp({
    service: 'test-service',
    logger,
    readinessChecks: checks,
    routes: (app) => {
      app.get('/boom', () => {
        throw new Error('secret internals');
      });
      app.get('/conflict', () => {
        throw HttpError.conflict('Batch is not in SUBMITTED state');
      });
      app.post('/validate', (req, res) => {
        res.json(z.object({ name: z.string() }).parse(req.body));
      });
    },
  });
}

describe('health endpoints', () => {
  it('live is 200 even when dependencies are down', async () => {
    const app = makeApp({ postgres: async () => Promise.reject(new Error('ECONNREFUSED')) });
    const res = await request(app).get('/health/live');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', service: 'test-service' });
  });

  it('ready is 503 and names the failing dependency', async () => {
    const app = makeApp({
      postgres: async () => undefined,
      rabbitmq: async () => Promise.reject(new Error('not connected')),
    });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body.checks.postgres.status).toBe('up');
    expect(res.body.checks.rabbitmq).toMatchObject({ status: 'down', error: 'not connected' });
  });

  it('ready is 200 when every check passes', async () => {
    const res = await request(makeApp({ postgres: async () => undefined })).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
  });

  it('a hanging check times out instead of hanging the probe', async () => {
    const app = makeApp({ slow: () => new Promise(() => undefined) });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body.checks.slow.error).toMatch(/timed out/);
  }, 5_000);
});

describe('error handling', () => {
  it('hides internals on 500 and returns the request id', async () => {
    const res = await request(makeApp({})).get('/boom').set('X-Request-Id', 'abc-123');
    expect(res.status).toBe(500);
    expect(res.body.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal server error', requestId: 'abc-123' });
    expect(res.headers['x-request-id']).toBe('abc-123');
  });

  it('maps HttpError', async () => {
    const res = await request(makeApp({})).get('/conflict');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('maps zod errors to 400 with field paths', async () => {
    const res = await request(makeApp({})).post('/validate').send({ name: 42 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.details[0].path).toBe('name');
  });

  it('maps malformed JSON to 400', async () => {
    const res = await request(makeApp({})).post('/validate').set('Content-Type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });

  it('replaces malformed request ids', async () => {
    const res = await request(makeApp({})).get('/health/live').set('X-Request-Id', 'bad id with spaces');
    expect(res.headers['x-request-id']).not.toBe('bad id with spaces');
  });

  it('returns structured 404', async () => {
    const res = await request(makeApp({})).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});
