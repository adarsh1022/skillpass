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
      // Owned queues are declared now so events published before consumers exist are retained,
      // not dropped. The consumer (service-kit startConsumer + idempotentHandler) attaches here
      // together with its business logic (docs/ROADMAP.md M3/M5). Attaching it earlier would
      // ack and inbox-claim real events without processing them.
      for (const q of ownedQueues) await assertConsumerQueue(channel, q);
    },
  });
  amqp.start();

  // Transactional outbox relay (ADR-004): publishes outbox_events with publisher confirms.
  // Idle until this service writes events (business logic lands in a later milestone).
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
