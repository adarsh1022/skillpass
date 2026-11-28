import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigError, baseEnvSchema, loadConfig } from '../src';

const valid = {
  PORT: '4001',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  RABBITMQ_URL: 'amqp://u:p@localhost:5672',
};

describe('loadConfig', () => {
  it('coerces and applies defaults', () => {
    const cfg = loadConfig(baseEnvSchema, valid);
    expect(cfg.PORT).toBe(4001);
    expect(cfg.LOG_LEVEL).toBe('info');
    expect(cfg.NODE_ENV).toBe('development');
  });

  it('lists every problem and never echoes values', () => {
    const schema = baseEnvSchema.extend({ JWT_SECRET: z.string().min(32) });
    try {
      loadConfig(schema, { ...valid, PORT: 'abc', JWT_SECRET: 'short-secret-value' });
      throw new Error('expected failure');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const msg = (err as Error).message;
      expect(msg).toContain('PORT');
      expect(msg).toContain('JWT_SECRET');
      expect(msg).not.toContain('short-secret-value');
    }
  });
});
