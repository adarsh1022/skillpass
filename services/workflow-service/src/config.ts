import { authEnvSchema, baseEnvSchema, outboxEnvSchema } from '@skillpass/service-kit';
import { z } from 'zod';

export const envSchema = baseEnvSchema
  .merge(authEnvSchema)
  .merge(outboxEnvSchema)
  .extend({
    /** Lifetime of staff access tokens. Short on purpose: there is no revocation list (ADR-009). */
    JWT_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3_600),
  });
export type Config = ReturnType<typeof envSchema.parse>;
