import { EventTypes, QUEUES, isEvent, queuesOwnedBy } from '@skillpass/contracts';
import {
  AmqpClient,
  PermanentEventError,
  assertConsumerQueue,
  assertEventsExchange,
  closeHttpServer,
  createLogger,
  createOutboxRelay,
  idempotentHandler,
  installProcessErrorHandlers,
  loadConfig,
  registerGracefulShutdown,
  startConsumer,
} from '@skillpass/service-kit';
import { SERVICE_NAME, createApp } from './app';
import { issueFromApproval } from './certificates/core';
import { envSchema } from './config';
import { createPrismaClient } from './db';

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
      for (const q of ownedQueues) await assertConsumerQueue(channel, q);
      // Issuance consumer, re-attached on every reconnect. Inbox + unique constraints make
      // redelivery harmless (N5); a crash mid-batch resumes without gaps or duplicates (M5).
      await startConsumer({
        channel,
        queue: QUEUES.certificateIssuance,
        logger,
        handler: idempotentHandler({
          db: prisma,
          consumer: QUEUES.certificateIssuance.name,
          handle: async (event, tx, ctx) => {
            if (!isEvent(event, EventTypes.CandidateCertificationApproved)) {
              throw new PermanentEventError(`unexpected event type ${event.eventType}`);
            }
            await issueFromApproval(event, tx, ctx);
          },
        }),
      });
    },
  });
  amqp.start();

  // Transactional outbox relay (ADR-004): publishes outbox_events with publisher confirms.
  const relay = createOutboxRelay({ db: prisma, amqp, logger, config });
  relay.start();

  const app = createApp({
    logger,
    readinessChecks: {
      postgres: () => prisma.$queryRaw`SELECT 1`,
      rabbitmq: async () => {
        if (!amqp.isReady()) throw new Error('not connected');
      },
    },
    optionalReadinessChecks: { outbox: relay.healthCheck },
    api: { db: prisma, jwtSecret: config.JWT_SECRET, publicVerifyBaseUrl: config.PUBLIC_VERIFY_BASE_URL },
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
