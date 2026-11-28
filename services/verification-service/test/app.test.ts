import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger, loadConfig } from '@skillpass/service-kit';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { SERVICE_NAME, createApp, type AppDeps } from '../src/app';
import { envSchema } from '../src/config';

const logger = createLogger({ service: SERVICE_NAME, level: 'silent' });
const up = async () => undefined;
const down = async () => {
  throw new Error('not connected');
};
const expectedDeps = ['postgres', 'rabbitmq', 'redis'] as const;

function checks(overrides: Partial<Record<(typeof expectedDeps)[number], () => Promise<unknown>>> = {}) {
  return Object.fromEntries(expectedDeps.map((d) => [d, overrides[d] ?? up])) as AppDeps['readinessChecks'];
}

function parseDotenv(file: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]!] = m[2]!;
  }
  return env;
}

describe(SERVICE_NAME, () => {
  it('is live even when every dependency is down', async () => {
    const app = createApp({ logger, readinessChecks: checks(Object.fromEntries(expectedDeps.map((d) => [d, down]))) });
    const res = await request(app).get('/health/live');
    expect(res.status).toBe(200);
    expect(res.body.service).toBe(SERVICE_NAME);
  });

  it('readiness reports exactly the dependencies this service owns', async () => {
    // Changed in M4 (assignment T3/M6): a broker outage must NOT stop verification answering,
    // so RabbitMQ only degrades readiness. Postgres (the read model) is the critical dependency.
    const brokerDown = await request(createApp({ logger, readinessChecks: checks({ rabbitmq: down }) })).get('/health/ready');
    expect(brokerDown.status).toBe(200);
    expect(brokerDown.body.status).toBe('degraded');
    expect(Object.keys(brokerDown.body.checks).sort()).toEqual([...expectedDeps].sort());
    expect(brokerDown.body.checks.rabbitmq.status).toBe('down');
    const dbDown = await request(createApp({ logger, readinessChecks: checks({ postgres: down }) })).get('/health/ready');
    expect(dbDown.status).toBe(503);
  });

  it('.env.example satisfies the config schema', () => {
    expect(() => loadConfig(envSchema, parseDotenv(join(__dirname, '..', '.env.example')))).not.toThrow();
  });
});
