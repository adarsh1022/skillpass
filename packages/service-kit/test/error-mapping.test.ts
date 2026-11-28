import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createHttpApp, createLogger, isDependencyUnavailable } from '../src';

describe('dependency outages', () => {
  it('a database-unreachable error maps to 503 with Retry-After, without leaking internals', async () => {
    class PrismaClientInitializationError extends Error {
      override name = 'PrismaClientInitializationError';
      errorCode = 'P1001';
    }
    const app = createHttpApp({
      service: 'test',
      logger: createLogger({ service: 'test', level: 'silent' }),
      readinessChecks: {},
      routes: (a) =>
        a.get('/db', () => {
          throw new PrismaClientInitializationError("Can't reach database server at `localhost:5432`");
        }),
    });
    const res = await request(app).get('/db');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(JSON.stringify(res.body)).not.toContain('localhost');
  });

  it('classifies pool timeouts as unavailable and ordinary errors as not', () => {
    expect(isDependencyUnavailable(Object.assign(new Error('x'), { code: 'P2024' }))).toBe(true);
    expect(isDependencyUnavailable(Object.assign(new Error('x'), { code: 'P2002' }))).toBe(false);
    expect(isDependencyUnavailable(new Error('boom'))).toBe(false);
    expect(isDependencyUnavailable(null)).toBe(false);
  });
});

describe('validation errors from another zod build', () => {
  it('a ZodError-shaped error from a different zod instance still maps to 400, not 500', async () => {
    // Simulates the CJS/ESM dual-package hazard: same name and shape, different class.
    class ZodError extends Error {
      override name = 'ZodError';
      issues = [{ path: ['email'], message: 'Invalid email', code: 'invalid_string' }];
    }
    const app = createHttpApp({
      service: 'test',
      logger: createLogger({ service: 'test', level: 'silent' }),
      readinessChecks: {},
      routes: (a) =>
        a.post('/v', () => {
          throw new ZodError('validation');
        }),
    });
    const res = await request(app).post('/v').send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ path: 'email', message: 'Invalid email' }] });
  });
});
