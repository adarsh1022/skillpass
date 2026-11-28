import { authEnvSchema, baseEnvSchema } from '@skillpass/service-kit';
import { z } from 'zod';

// No outbox: verification-service publishes nothing (it only consumes certificate.*).
export const envSchema = baseEnvSchema.merge(authEnvSchema).extend({
  REDIS_URL: z.string().url(),
  /** Express "trust proxy" setting; decides what req.ip is, which public rate limiting keys on. */
  TRUST_PROXY: z.string().default('loopback'),
});
export type Config = ReturnType<typeof envSchema.parse>;
