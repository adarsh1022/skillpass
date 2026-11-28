import type { ServiceName } from '@skillpass/contracts';
import { createHttpApp, type Logger, type ReadinessCheck } from '@skillpass/service-kit';
import type { Express } from 'express';
import { authRouter, type AuthRouteDeps } from './auth/routes';
import type { Db } from './db';
import { workflowRouter } from './workflow/routes';

export const SERVICE_NAME: ServiceName = 'workflow-service';

export interface AppDeps {
  logger: Logger;
  readinessChecks: { postgres: ReadinessCheck; rabbitmq: ReadinessCheck };
  /** Reported in readiness but never take the API out of rotation (e.g. the outbox relay). */
  optionalReadinessChecks?: Record<string, ReadinessCheck>;
  /** Identity endpoints. main.ts always provides it; health-only tests may omit it. */
  auth?: AuthRouteDeps;
  /** Business endpoints (courses, rules, batches, decisions, audit). Needs auth. */
  db?: Db;
}

export function createApp(deps: AppDeps): Express {
  return createHttpApp({
    service: SERVICE_NAME,
    logger: deps.logger,
    readinessChecks: deps.readinessChecks,
    ...(deps.optionalReadinessChecks ? { optionalReadinessChecks: deps.optionalReadinessChecks } : {}),
    // API routers from docs/API.md are mounted here as each milestone lands (docs/ROADMAP.md).
    routes: (app) => {
      if (deps.auth) app.use(authRouter(deps.auth));
      if (deps.auth && deps.db) app.use(workflowRouter({ db: deps.db, jwtSecret: deps.auth.jwtSecret }));
    },
  });
}
