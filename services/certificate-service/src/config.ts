import { authEnvSchema, baseEnvSchema, outboxEnvSchema } from '@skillpass/service-kit';

export const envSchema = baseEnvSchema.merge(authEnvSchema).merge(outboxEnvSchema);
export type Config = ReturnType<typeof envSchema.parse>;
