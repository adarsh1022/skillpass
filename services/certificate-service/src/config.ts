import { authEnvSchema, baseEnvSchema, outboxEnvSchema } from '@skillpass/service-kit';
import { z } from 'zod';

export const envSchema = baseEnvSchema
  .merge(authEnvSchema)
  .merge(outboxEnvSchema)
  .extend({
    /** QR / private-link target: <base>/<certificateNumber>?code=<verificationCode> */
    PUBLIC_VERIFY_BASE_URL: z.string().url().default('http://localhost:5173/verify'),
  });
export type Config = ReturnType<typeof envSchema.parse>;
