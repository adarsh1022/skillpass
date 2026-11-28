import type { Logger } from '@skillpass/service-kit';
// Generated per service into ./generated/prisma (NOT node_modules/.prisma): with npm workspaces
// all services would otherwise overwrite one hoisted client (ADR-012).
import { PrismaClient } from '../generated/prisma';

export type Db = PrismaClient;

export function createPrismaClient(databaseUrl: string, logger: Logger): Db {
  const client = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
    log: [
      { emit: 'event', level: 'warn' },
      { emit: 'event', level: 'error' },
    ],
  });
  client.$on('warn', (e) => logger.warn({ prisma: e.message }, 'prisma warning'));
  client.$on('error', (e) => logger.error({ prisma: e.message }, 'prisma error'));
  return client;
}
