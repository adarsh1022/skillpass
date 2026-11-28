import type { ServiceName } from '@skillpass/contracts';
import { createHttpApp, type Logger, type ReadinessCheck } from '@skillpass/service-kit';
import type { Express } from 'express';

export const SERVICE_NAME: ServiceName = 'notification-service';

export interface AppDeps {
  logger: Logger;
  readinessChecks: { postgres: ReadinessCheck; rabbitmq: ReadinessCheck };
  /** Reported in readiness but never take the API out of rotation (e.g. the outbox relay). */
  optionalReadinessChecks?: Record<string, ReadinessCheck>;
}

export function createApp(deps: AppDeps): Express {
  return createHttpApp({
    service: SERVICE_NAME,
    logger: deps.logger,
    readinessChecks: deps.readinessChecks,
    ...(deps.optionalReadinessChecks ? { optionalReadinessChecks: deps.optionalReadinessChecks } : {}),
    // API routers from docs/API.md are mounted here as each milestone lands (docs/ROADMAP.md).
    routes: () => undefined,
  });
}
