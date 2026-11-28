import { QUEUES, queuesOwnedBy } from '@skillpass/contracts';
import {
  AmqpClient,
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
import { envSchema } from './config';
import { createPrismaClient } from './db';
import { Dispatcher, createNotificationFromEvent } from './delivery/dispatcher';
import { MockProvider } from './delivery/providers';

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
      // Consumer only records the notification (fast, idempotent); the dispatcher sends it.
      await startConsumer({
        channel,
        queue: QUEUES.notificationDispatch,
        logger,
        handler: idempotentHandler({
          db: prisma,
          consumer: QUEUES.notificationDispatch.name,
          handle: async (event, tx, ctx) => {
            const created = await createNotificationFromEvent(tx, event, config.CERTIFICATE_DOWNLOAD_BASE_URL);
            ctx.logger.info({ created }, 'notification recorded');
          },
        }),
      });
    },
  });
  amqp.start();

  const relay = createOutboxRelay({ db: prisma, amqp, logger, config });
  relay.start();

  // Stand-in gateways (no real accounts exist). They fail, time out, report late and go offline
  // according to MOCK_* settings, so the fallback and retry paths run in every demo.
  const providers = {
    WHATSAPP: new MockProvider('WHATSAPP', { failure: config.MOCK_WHATSAPP_FAILURE, timeout: config.MOCK_WHATSAPP_TIMEOUT, offline: config.MOCK_WHATSAPP_OFFLINE }),
    SMS: new MockProvider('SMS', { failure: config.MOCK_SMS_FAILURE, timeout: config.MOCK_SMS_TIMEOUT, offline: config.MOCK_SMS_OFFLINE }),
  };
  const dispatcher = new Dispatcher({
    db: prisma,
    providers,
    logger: logger.child({ component: 'dispatcher' }),
    pollIntervalMs: config.DISPATCH_POLL_INTERVAL_MS,
    policy: {
      whatsappMaxAttempts: config.WHATSAPP_MAX_ATTEMPTS,
      smsMaxAttempts: config.SMS_MAX_ATTEMPTS,
      retryBaseDelayMs: config.RETRY_BASE_DELAY_MS,
      providerTimeoutMs: config.PROVIDER_TIMEOUT_MS,
      leaseMs: 60_000,
    },
  });
  dispatcher.start();

  const app = createApp({
    logger,
    readinessChecks: {
      postgres: () => prisma.$queryRaw`SELECT 1`,
      rabbitmq: async () => {
        if (!amqp.isReady()) throw new Error('not connected');
      },
    },
    optionalReadinessChecks: { outbox: relay.healthCheck },
    api: { db: prisma, jwtSecret: config.JWT_SECRET },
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
    ['dispatcher', () => dispatcher.stop()],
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
