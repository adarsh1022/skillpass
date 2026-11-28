import type { ServiceName } from '@skillpass/contracts';
import { createHttpApp, type Logger, type ReadinessCheck } from '@skillpass/service-kit';
import type { Express } from 'express';

export const SERVICE_NAME: ServiceName = 'verification-service';

export interface AppDeps {
  logger: Logger;
  readinessChecks: { postgres: ReadinessCheck; rabbitmq: ReadinessCheck; redis: ReadinessCheck };
  trustProxy?: string;
}

export function createApp(deps: AppDeps): Express {
  const { redis, ...critical } = deps.readinessChecks;
  return createHttpApp({
    service: SERVICE_NAME,
    logger: deps.logger,
    readinessChecks: critical,
    // ADR-008: with Redis down verification keeps serving (in-memory rate-limit fallback, cache
    // bypassed). Redis is reported as `down` but only degrades readiness; it must not 503 the API.
    optionalReadinessChecks: { redis },
    trustProxy: deps.trustProxy,
    // API routers from docs/API.md are mounted here as each milestone lands (docs/ROADMAP.md).
    routes: () => undefined,
  });
}
