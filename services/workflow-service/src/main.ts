import { queuesOwnedBy } from '@skillpass/contracts';
import {
  AmqpClient,
  assertConsumerQueue,
  assertEventsExchange,
  closeHttpServer,
  createLogger,
  createOutboxRelay,
  installProcessErrorHandlers,
  loadConfig,
  registerGracefulShutdown,
} from '@skillpass/service-kit';
import { SERVICE_NAME, createApp } from './app';
import { prismaUserStore } from './auth/users';
import { envSchema } from './config';
import { createPrismaClient } from './db';
import { configureSla, escalateOverdue } from './workflow/service';

function main(): void {
  const config = loadConfig(envSchema);
  const logger = createLogger({ service: SERVICE_NAME, level: config.LOG_LEVEL });
  installProcessErrorHandlers(logger);

  const prisma = createPrismaClient(config.DATABASE_URL, logger);
  const ownedQueues = queuesOwnedBy(SERVICE_NAME);

  const amqp = new AmqpClient({
    url: config.RABBITMQ_URL,
    logger,
    connectionName: SERVICE_NAME,
    onConnected: async (channel) => {
      await assertEventsExchange(channel);
      // Owned queues are declared now so events published before consumers exist are retained,
      // not dropped. (workflow-service owns none today.)
      for (const q of ownedQueues) await assertConsumerQueue(channel, q);
    },
  });
  amqp.start();

  // Transactional outbox relay (ADR-004): publishes outbox_events with publisher confirms.
  const relay = createOutboxRelay({ db: prisma, amqp, logger, config });
  relay.start();

  // Deadlines (M9): every instance sweeps; SKIP LOCKED makes that safe.
  configureSla({ districtHours: config.DISTRICT_SLA_HOURS, stateHours: config.STATE_SLA_HOURS, qualityMinCandidatesDefault: config.QUALITY_REVIEW_MIN_CANDIDATES });
  const sweeper = setInterval(() => {
    escalateOverdue(prisma)
      .then((n) => n > 0 && logger.warn({ escalated: n }, 'overdue batches escalated to the state office'))
      .catch((err: unknown) => logger.warn({ err }, 'escalation sweep failed'));
  }, config.ESCALATION_SWEEP_INTERVAL_MS);
  sweeper.unref();

  const app = createApp({
    logger,
    readinessChecks: {
      postgres: () => prisma.$queryRaw`SELECT 1`,
      rabbitmq: async () => {
        if (!amqp.isReady()) throw new Error('not connected');
      },
    },
    // A failing relay must not block approvals: that is the point of the outbox. Report only.
    optionalReadinessChecks: { outbox: relay.healthCheck },
    auth: { users: prismaUserStore(prisma), jwtSecret: config.JWT_SECRET, tokenTtlSeconds: config.JWT_TTL_SECONDS },
    db: prisma,
  });

  const server = app.listen(config.PORT, (err?: Error) => {
    if (err) {
      logger.fatal({ err }, 'http server failed to start');
      process.exit(1);
    }
    logger.info({ port: config.PORT, ownedQueues: ownedQueues.map((q) => q.name) }, 'http server listening');
  });

  registerGracefulShutdown(logger, [
    ['http', () => closeHttpServer(server)],
    ['escalation', async () => clearInterval(sweeper)],
    ['outbox-relay', () => relay.stop()],
    ['rabbitmq', () => amqp.close()],
    ['postgres', () => prisma.$disconnect()],
  ]);
}

try {
  main();
} catch (err) {
  // Config errors land here before the logger exists.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
