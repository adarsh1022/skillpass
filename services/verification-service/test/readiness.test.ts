import { createLogger } from '@skillpass/service-kit';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { SERVICE_NAME, createApp } from '../src/app';

const logger = createLogger({ service: SERVICE_NAME, level: 'silent' });
const up = async () => undefined;
const down = async () => {
  throw new Error('ECONNREFUSED 127.0.0.1:6379');
};

describe(`${SERVICE_NAME} readiness (ADR-008)`, () => {
  it('Redis down -> still 200 (degraded): verification keeps serving with the in-memory fallback', async () => {
    const res = await request(createApp({ logger, readinessChecks: { postgres: up, rabbitmq: up, redis: down } })).get(
      '/health/ready',
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.redis).toMatchObject({ status: 'down', critical: false });
  });

  it('Postgres down -> 503 (the read model is the service)', async () => {
    const res = await request(createApp({ logger, readinessChecks: { postgres: down, rabbitmq: up, redis: up } })).get(
      '/health/ready',
    );
    expect(res.status).toBe(503);
  });
});
