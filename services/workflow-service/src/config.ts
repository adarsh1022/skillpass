import { authEnvSchema, baseEnvSchema, outboxEnvSchema } from '@skillpass/service-kit';
import { z } from 'zod';

export const envSchema = baseEnvSchema
  .merge(authEnvSchema)
  .merge(outboxEnvSchema)
  .extend({
    /** Lifetime of staff access tokens. Short on purpose: there is no revocation list (ADR-009). */
    JWT_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3_600),
    /** Stage deadlines; overdue batches are escalated to the state office (M9). */
    DISTRICT_SLA_HOURS: z.coerce.number().min(0.001).max(720).default(48),
    STATE_SLA_HOURS: z.coerce.number().min(0.001).max(720).default(24),
    ESCALATION_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  });
export type Config = ReturnType<typeof envSchema.parse>;
