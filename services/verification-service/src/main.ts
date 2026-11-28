import { QUEUES, queuesOwnedBy, type CertificateSnapshotV1 } from '@skillpass/contracts';
import {
  AmqpClient,
  PermanentEventError,
  idempotentHandler,
  startConsumer,
  assertConsumerQueue,
  closeHttpServer,
  createLogger,
  errorSummary,
  installProcessErrorHandlers,
  loadConfig,
  registerGracefulShutdown,
} from '@skillpass/service-kit';
import { Redis } from 'ioredis';
import { SERVICE_NAME, createApp } from './app';
import { envSchema } from './config';
import { createPrismaClient } from './db';
import { projectCertificate } from './verification/projection';
import { RedisRateLimiter } from './verification/rate-limit';

function main(): void {
  const config = loadConfig(envSchema);
  const logger = createLogger({ service: SERVICE_NAME, level: config.LOG_LEVEL });
  installProcessErrorHandlers(logger);

  const prisma = createPrismaClient(config.DATABASE_URL, logger);

  // Fail fast while Redis is down (no offline queue) so a Redis outage shows up in readiness and
  // the rate limiter can apply its documented fallback (ADR-008) instead of hanging requests.
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
  let redisDown = false;
  redis.on('error', (err) => {
    if (!redisDown) logger.warn({ error: errorSummary(err) }, 'redis unavailable; reconnecting');
    redisDown = true;
  });
  redis.on('ready', () => {
    if (redisDown) logger.info('redis reconnected');
    redisDown = false;
  });

  const ownedQueues = queuesOwnedBy(SERVICE_NAME);
  const amqp = new AmqpClient({
    url: config.RABBITMQ_URL,
    logger,
    connectionName: SERVICE_NAME,
    onConnected: async (channel) => {
      for (const q of ownedQueues) await assertConsumerQueue(channel, q);
      // Projection consumer: version-guarded upserts make duplicates and reordering harmless.
      await startConsumer({
        channel,
        queue: QUEUES.verificationProjection,
        logger,
        handler: idempotentHandler({
          db: prisma,
          consumer: QUEUES.verificationProjection.name,
          handle: async (event, tx, ctx) => {
            const payload = event.payload as { certificate?: CertificateSnapshotV1 };
            if (!payload.certificate) throw new PermanentEventError(`unexpected event ${event.eventType}`);
            const changed = await projectCertificate(tx, event, payload.certificate);
            ctx.logger.info({ certificateNumber: payload.certificate.certificateNumber, version: payload.certificate.version, changed }, 'certificate projected');
          },
        }),
      });
    },
  });
  amqp.start();

  const limiter = new RedisRateLimiter(redis, () => undefined);

  const app = createApp({
    logger,
    trustProxy: config.TRUST_PROXY,
    api: { db: prisma, jwtSecret: config.JWT_SECRET, limiter, publicRateLimitPerMinute: config.PUBLIC_RATE_LIMIT_PER_MINUTE },
    readinessChecks: {
      postgres: () => prisma.$queryRaw`SELECT 1`,
      rabbitmq: async () => {
        if (!amqp.isReady()) throw new Error('not connected');
      },
      redis: () => redis.ping(),
    },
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
    ['rabbitmq', () => amqp.close()],
    ['redis', () => redis.quit()],
    ['postgres', () => prisma.$disconnect()],
  ]);
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
