/**
 * vitest globalSetup for `*.db.test.ts`: a fresh real Postgres per test run with the service's
 * migrations applied. Tests read the URL with `inject('databaseUrl')`.
 */
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { REPO_ROOT, startPostgres, type ServiceWithDb } from './postgres.mts';

export function dbSetup(service: ServiceWithDb, port: number) {
  return async (project: TestProject) => {
    const pg = await startPostgres({
      port,
      dataDir: join(REPO_ROOT, '.data', `test-${service}-${port}`),
      fresh: true,
      services: [service],
    });
    project.provide('databaseUrl', pg.url(service));
    return async () => {
      await pg.stop();
    };
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}
