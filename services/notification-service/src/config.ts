import { authEnvSchema, baseEnvSchema, outboxEnvSchema } from '@skillpass/service-kit';
import { z } from 'zod';

const rule = z.string().regex(/^(none|always|suffix:\d{1,6}|rate:(0(\.\d+)?|1(\.0+)?))$/, 'none | always | suffix:<digits> | rate:<0..1>');
const bool = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');

export const envSchema = baseEnvSchema
  .merge(authEnvSchema)
  .merge(outboxEnvSchema)
  .extend({
    /** Base of the candidate's private download link sent in the message. */
    CERTIFICATE_DOWNLOAD_BASE_URL: z.string().url().default('http://localhost:4002/api/v1/public/certificates'),
    WHATSAPP_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
    SMS_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
    RETRY_BASE_DELAY_MS: z.coerce.number().int().min(10).max(600_000).default(2_000),
    PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(10).max(60_000).default(3_000),
    DISPATCH_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(1_000),
    // Stand-in provider behaviour (see src/delivery/providers.ts).
    MOCK_WHATSAPP_FAILURE: rule.default('suffix:000'),
    MOCK_WHATSAPP_TIMEOUT: rule.default('rate:0.2'),
    MOCK_WHATSAPP_OFFLINE: bool,
    MOCK_SMS_FAILURE: rule.default('rate:0.2'),
    MOCK_SMS_TIMEOUT: rule.default('none'),
    MOCK_SMS_OFFLINE: bool,
  });
export type Config = ReturnType<typeof envSchema.parse>;
