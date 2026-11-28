import type { ServiceName } from '@skillpass/contracts';
import { createHttpApp, type Logger, type ReadinessCheck } from '@skillpass/service-kit';
import type { Express } from 'express';
import { verificationRouter, type VerificationDeps } from './verification/routes';

export const SERVICE_NAME: ServiceName = 'verification-service';

export interface AppDeps {
  logger: Logger;
  readinessChecks: { postgres: ReadinessCheck; rabbitmq: ReadinessCheck; redis: ReadinessCheck };
  trustProxy?: string;
  /** Business endpoints. main.ts always provides them; health-only tests may omit them. */
  api?: Omit<VerificationDeps, 'logger'>;
}

export function createApp(deps: AppDeps): Express {
  const { redis, rabbitmq, postgres } = deps.readinessChecks;
  return createHttpApp({
    service: SERVICE_NAME,
    logger: deps.logger,
    // The read model IS the service: only Postgres is critical.
    readinessChecks: { postgres },
    // Assignment T3/M6: verification keeps answering when everything else struggles.
    // - Redis down (ADR-008): in-memory rate-limit fallback.
    // - RabbitMQ down: answers continue from the read model (updates pause; `asOf` shows freshness).
    // Both are reported as `down` and degrade readiness; neither takes the API out of rotation.
    optionalReadinessChecks: { rabbitmq, redis },
    trustProxy: deps.trustProxy,
    routes: (app) => {
      if (deps.api) app.use(verificationRouter({ ...deps.api, logger: deps.logger }));
    },
  });
}
