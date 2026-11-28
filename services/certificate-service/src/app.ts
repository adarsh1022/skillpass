import type { ServiceName } from '@skillpass/contracts';
import { createHttpApp, type Logger, type ReadinessCheck } from '@skillpass/service-kit';
import type { Express } from 'express';
import { certificateRouter } from './certificates/routes';
import type { Db } from './db';

export const SERVICE_NAME: ServiceName = 'certificate-service';

export interface AppDeps {
  logger: Logger;
  readinessChecks: { postgres: ReadinessCheck; rabbitmq: ReadinessCheck };
  /** Reported in readiness but never take the API out of rotation (e.g. the outbox relay). */
  optionalReadinessChecks?: Record<string, ReadinessCheck>;
  /** Business endpoints. main.ts always provides them; health-only tests may omit them. */
  api?: { db: Db; jwtSecret: string; publicVerifyBaseUrl: string };
}

export function createApp(deps: AppDeps): Express {
  return createHttpApp({
    service: SERVICE_NAME,
    logger: deps.logger,
    readinessChecks: deps.readinessChecks,
    ...(deps.optionalReadinessChecks ? { optionalReadinessChecks: deps.optionalReadinessChecks } : {}),
    routes: (app) => {
      if (deps.api) app.use(certificateRouter(deps.api));
    },
  });
}
