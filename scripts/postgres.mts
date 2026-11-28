/**
 * Real PostgreSQL 16 without Docker (embedded-postgres downloads the official binaries via npm).
 *
 * - Tests:   `startPostgres({ port, fresh: true, services: [...] })` from a vitest globalSetup.
 * - Local:   `npm run db:local` starts a persistent server on :5432 with the same databases and
 *            roles as docker compose (infra/postgres/init), applies every service's migrations and
 *            keeps running until Ctrl+C. Services then run with their normal .env files.
 *
 * Postgres refuses to run as root, so this is for developer machines/CI users, not containers.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\/]$/, '');

export const SERVICE_DATABASES = {
  'workflow-service': { db: 'skillpass_workflow', user: 'workflow_svc', password: 'workflow_dev_pw' },
  'certificate-service': { db: 'skillpass_certificate', user: 'certificate_svc', password: 'certificate_dev_pw' },
  'verification-service': { db: 'skillpass_verification', user: 'verification_svc', password: 'verification_dev_pw' },
  'notification-service': { db: 'skillpass_notification', user: 'notification_svc', password: 'notification_dev_pw' },
} as const;
export type ServiceWithDb = keyof typeof SERVICE_DATABASES;

export function databaseUrl(service: ServiceWithDb, port: number): string {
  const d = SERVICE_DATABASES[service];
  return `postgresql://${d.user}:${d.password}@127.0.0.1:${port}/${d.db}`;
}

export interface StartOptions {
  port: number;
  /** Data directory; deleted first when `fresh`. */
  dataDir: string;
  fresh: boolean;
  /** Services whose migrations to apply (prisma migrate deploy). */
  services: ServiceWithDb[];
  log?: (line: string) => void;
}

export interface RunningPostgres {
  port: number;
  url(service: ServiceWithDb): string;
  stop(): Promise<void>;
}

/** The compose init script, one statement at a time (CREATE DATABASE cannot run in a transaction). */
function initStatements(): string[] {
  const sql = readFileSync(join(REPO_ROOT, 'infra/postgres/init/01-service-databases.sql'), 'utf8');
  return sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function migrate(service: ServiceWithDb, port: number): void {
  const cwd = join(REPO_ROOT, 'services', service);
  const prismaCli = join(REPO_ROOT, 'node_modules', 'prisma', 'build', 'index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl(service, port) },
    stdio: 'pipe',
  });
}

export async function startPostgres(opts: StartOptions): Promise<RunningPostgres> {
  const log = opts.log ?? (() => undefined);
  if (opts.fresh && existsSync(opts.dataDir)) rmSync(opts.dataDir, { recursive: true, force: true });
  const needsInit = !existsSync(join(opts.dataDir, 'PG_VERSION'));

  const pg = new EmbeddedPostgres({
    databaseDir: opts.dataDir,
    user: 'postgres',
    password: 'postgres',
    port: opts.port,
    persistent: !opts.fresh,
    onLog: log,
    onError: (e) => log(String(e)),
  });
  if (needsInit) await pg.initialise();
  await pg.start();

  if (needsInit) {
    const client = pg.getPgClient('postgres', '127.0.0.1');
    await client.connect();
    try {
      for (const stmt of initStatements()) await client.query(stmt);
    } finally {
      await client.end();
    }
  }
  for (const s of opts.services) migrate(s, opts.port);

  return {
    port: opts.port,
    url: (s) => databaseUrl(s, opts.port),
    stop: () => pg.stop(),
  };
}

// ---------------------------------------------------------------- CLI: npm run db:local
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PGPORT ?? 5432);
  const dataDir = join(REPO_ROOT, '.data', 'postgres');
  startPostgres({ port, dataDir, fresh: process.argv.includes('--reset'), services: Object.keys(SERVICE_DATABASES) as ServiceWithDb[] })
    .then((pg) => {
      console.log(`PostgreSQL 16 on 127.0.0.1:${port} (data: ${dataDir}); all migrations applied. Ctrl+C to stop.`);
      const stop = () => void pg.stop().then(() => process.exit(0));
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    })
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
