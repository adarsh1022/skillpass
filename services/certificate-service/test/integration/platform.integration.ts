/**
 * M1 integration harness: outbox relay + idempotent consumer + retry/DLQ against REAL Postgres
 * and RabbitMQ (docker compose infra). Run with:
 *
 *   npm run infra:up && npm run db:migrate
 *   npm run test:integration
 *
 * It FAILS (never skips) when the infrastructure is unreachable. Every run uses a unique exchange
 * and queue suffix so it never touches the real `skillpass.events` topology or other runs, and it
 * deletes the rows and queues it created.
 *
 * Uses certificate-service's database because it has both `outbox_events` and `processed_events`.
 */
import { randomUUID } from 'node:crypto';
import amqp from 'amqplib';
import { EventTypes, RETRY_COUNT_HEADER, createEvent, type QueueDefinition } from '@skillpass/contracts';
import {
  AmqpEventPublisher,
  DLQ_HEADERS,
  OutboxRelay,
  claimEvent,
  createLogger,
  createSqlOutboxStore,
  enqueueEvent,
  idempotentHandler,
  runWithCorrelation,
  startConsumer,
  type ConsumerHandle,
} from '@skillpass/service-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type Db } from '../../src/db';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://certificate_svc:certificate_dev_pw@localhost:5432/skillpass_certificate';
const RABBITMQ_URL = process.env.RABBITMQ_URL ?? 'amqp://skillpass:skillpass@localhost:5672';

const logger = createLogger({ service: 'integration', level: process.env.LOG_LEVEL ?? 'silent' });
const suffix = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
const EXCHANGE = `skillpass.it.${suffix}`;
const queue: QueueDefinition = {
  name: `it.${suffix}.work`,
  owner: 'certificate-service',
  bindings: [EventTypes.CertificateIssued],
  maxRetries: 3,
  retryDelayMs: 200,
  prefetch: 5,
};
const CONSUMER = queue.name;
const SIDE_EFFECT = `${queue.name}.side-effect`;

type Conn = Awaited<ReturnType<typeof amqp.connect>>;
let prisma: Db;
let conn: Conn;
let channel: amqp.ConfirmChannel;
const createdEventIds: string[] = [];
const consumers: ConsumerHandle[] = [];

const payload = () => ({
  certificate: {
    certificateId: randomUUID(),
    certificateNumber: 'SP-2026-TEST-0001',
    verificationCode: 'abcdefghijklmnopqrstuv',
    version: 1,
    status: 'ISSUED' as const,
    issuanceReason: 'INITIAL' as const,
    holderName: 'Integration Test',
    candidateId: randomUUID(),
    courseCode: 'ELEC-101',
    courseName: 'Electrician Level 1',
    trainingCenterName: 'Pune Skills Centre',
    batchId: randomUUID(),
    issuedAt: new Date().toISOString(),
    revokedAt: null,
    revocationReason: null,
    replacesCertificateId: null,
    replacesCertificateNumber: null,
    supersededByCertificateId: null,
    supersededByCertificateNumber: null,
  },
  recipientPhone: '+919876543210',
});

function newEvent() {
  const p = payload();
  const e = createEvent(EventTypes.CertificateIssued, p, { aggregateId: p.certificate.certificateId, correlationId: `it-${suffix}` });
  createdEventIds.push(e.eventId);
  return e;
}

async function until<T>(fn: () => Promise<T | undefined>, timeoutMs = 10_000, what = 'condition'): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function sideEffectCount(eventId: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT count(*)::bigint AS n FROM "processed_events" WHERE "consumer" = $1 AND "eventId" = $2::uuid`,
    SIDE_EFFECT,
    eventId,
  );
  return Number(rows[0]!.n);
}

beforeAll(async () => {
  prisma = createPrismaClient(DATABASE_URL, logger);
  try {
    await prisma.$queryRawUnsafe('SELECT 1 FROM "outbox_events" LIMIT 1');
    await prisma.$queryRawUnsafe('SELECT 1 FROM "processed_events" LIMIT 1');
  } catch (err) {
    // Prisma messages start with a blank line and end with the actual cause.
    const cause = String((err as Error).message).split('\n').map((l) => l.trim()).filter(Boolean).pop();
    throw new Error(
      `Integration infrastructure unreachable (Postgres at ${DATABASE_URL.replace(/:[^:@/]+@/, ':***@')}): ${cause}\n` +
        'Start it with: npm run infra:up && npm run db:migrate',
    );
  }
  try {
    conn = await amqp.connect(RABBITMQ_URL, { timeout: 3_000 });
    channel = await conn.createConfirmChannel();
  } catch (err) {
    throw new Error(`Integration infrastructure unreachable (RabbitMQ): ${String(err)}\nStart it with: npm run infra:up`);
  }
}, 20_000);

afterAll(async () => {
  for (const c of consumers) await c.cancel();
  if (channel) {
    for (const q of [queue.name, `${queue.name}.retry`, `${queue.name}.dlq`]) await channel.deleteQueue(q).catch(() => undefined);
    await channel.deleteExchange(EXCHANGE).catch(() => undefined);
  }
  await conn?.close().catch(() => undefined);
  if (prisma && createdEventIds.length > 0) {
    const ph = createdEventIds.map((_, i) => `$${i + 1}::uuid`).join(', ');
    await prisma.$executeRawUnsafe(`DELETE FROM "outbox_events" WHERE "id" IN (${ph})`, ...createdEventIds).catch(() => undefined);
    await prisma
      .$executeRawUnsafe(`DELETE FROM "processed_events" WHERE "eventId" IN (${ph})`, ...createdEventIds)
      .catch(() => undefined);
  }
  await prisma?.$disconnect();
});

describe('M1 platform plumbing against real Postgres + RabbitMQ', () => {
  let brokerAvailable = true;
  const publisher = () =>
    new AmqpEventPublisher({ isReady: () => brokerAvailable, getChannel: () => channel, exchange: EXCHANGE, confirmTimeoutMs: 3_000 });
  // Real SQL store, but only OUR rows are handed to the relay: other pending rows in the dev
  // database (real events) may be locked for a moment but are never published or marked here.
  const ownRowsStore = () => {
    const store = createSqlOutboxStore(prisma);
    return {
      ...store,
      withPendingBatch: <R,>(limit: number, fn: Parameters<typeof store.withPendingBatch<R>>[1]) =>
        store.withPendingBatch(limit, (rows, tx) => fn(rows.filter((r) => createdEventIds.includes(r.id)), tx)),
    };
  };
  const relay = () => new OutboxRelay({ store: ownRowsStore(), publisher: publisher(), logger, batchSize: 500 });

  it('outbox row committed while the publisher is unavailable is delivered exactly once when it returns', async () => {
    const seen: string[] = [];
    consumers.push(
      await startConsumer({
        channel,
        queue,
        exchange: EXCHANGE,
        logger,
        handler: async (e) => {
          seen.push(e.eventId);
        },
      }),
    );

    const event = newEvent();
    await prisma.$transaction((tx) =>
      runWithCorrelation({ correlationId: event.correlationId }, () =>
        enqueueEvent(tx, EventTypes.CertificateIssued, event.payload, { aggregateId: event.aggregateId, eventId: event.eventId }),
      ),
    );

    brokerAvailable = false; // relay must leave the row alone
    expect(await relay().runOnce()).toEqual({ status: 'skipped', reason: 'publisher_not_ready' });
    brokerAvailable = true;
    await relay().runOnce();
    await relay().runOnce(); // a second poll must find nothing to republish for this row

    await until(async () => (seen.includes(event.eventId) ? true : undefined), 5_000, 'delivery');
    await new Promise((r) => setTimeout(r, 500));
    expect(seen.filter((id) => id === event.eventId)).toHaveLength(1);
    const [row] = await prisma.$queryRawUnsafe<Array<{ publishedAt: Date | null; attempts: number }>>(
      `SELECT "publishedAt", "attempts" FROM "outbox_events" WHERE "id" = $1::uuid`,
      event.eventId,
    );
    expect(row!.publishedAt).not.toBeNull();
    expect(row!.attempts).toBe(1);
    await consumers.pop()!.cancel();
  }, 20_000);

  it('the same envelope delivered twice produces its side effect once (inbox)', async () => {
    let calls = 0;
    consumers.push(
      await startConsumer({
        channel,
        queue,
        exchange: EXCHANGE,
        logger,
        handler: idempotentHandler({
          db: prisma,
          consumer: CONSUMER,
          handle: async (e, tx) => {
            calls += 1;
            await claimEvent(tx, SIDE_EFFECT, e); // the "business write"
          },
        }),
      }),
    );
    const event = newEvent();
    const p = publisher();
    await p.publish(event);
    await p.publish(event);
    await until(async () => ((await sideEffectCount(event.eventId)) === 1 ? true : undefined), 5_000, 'side effect');
    await new Promise((r) => setTimeout(r, 500));
    expect(await sideEffectCount(event.eventId)).toBe(1);
    expect(calls).toBe(1);
    await consumers.pop()!.cancel();
  }, 20_000);

  it('an invalid payload lands in the DLQ immediately with a reason header', async () => {
    consumers.push(await startConsumer({ channel, queue, exchange: EXCHANGE, logger, handler: async () => undefined }));
    const bad = { ...newEvent(), payload: { recipientPhone: 'nope' } };
    channel.publish(EXCHANGE, EventTypes.CertificateIssued, Buffer.from(JSON.stringify(bad)), { persistent: true });
    await channel.waitForConfirms();
    const msg = await until(async () => (await channel.get(`${queue.name}.dlq`, { noAck: true })) || undefined, 5_000, 'DLQ message');
    expect(msg.properties.headers?.[DLQ_HEADERS.reason]).toBe('INVALID_PAYLOAD');
    expect(JSON.parse(msg.content.toString()).eventId).toBe(bad.eventId);
    await consumers.pop()!.cancel();
  }, 20_000);

  it('a handler failing 3 times then succeeding is processed after ~3 x retry delay', async () => {
    let calls = 0;
    const retryCounts: number[] = [];
    consumers.push(
      await startConsumer({
        channel,
        queue,
        exchange: EXCHANGE,
        logger,
        handler: idempotentHandler({
          db: prisma,
          consumer: CONSUMER,
          handle: async (e, tx, ctx) => {
            calls += 1;
            retryCounts.push(ctx.retryCount);
            await claimEvent(tx, SIDE_EFFECT, e);
            if (calls <= 3) throw new Error(`transient #${calls}`); // rolls back claim + side effect
          },
        }),
      }),
    );
    const event = newEvent();
    const started = Date.now();
    await publisher().publish(event);
    await until(async () => ((await sideEffectCount(event.eventId)) === 1 ? true : undefined), 10_000, 'eventual success');
    const elapsed = Date.now() - started;
    expect(retryCounts).toEqual([0, 1, 2, 3]);
    expect(elapsed).toBeGreaterThanOrEqual(3 * queue.retryDelayMs);
    expect(await sideEffectCount(event.eventId)).toBe(1);
    expect((await channel.checkQueue(`${queue.name}.dlq`)).messageCount).toBe(0);
    await consumers.pop()!.cancel();
    expect(RETRY_COUNT_HEADER).toBe('x-skillpass-retry-count');
  }, 20_000);

  it('two relays polling concurrently publish each outbox row exactly once (FOR UPDATE SKIP LOCKED)', async () => {
    const seen = new Map<string, number>();
    consumers.push(
      await startConsumer({
        channel,
        queue,
        exchange: EXCHANGE,
        logger,
        handler: async (e) => {
          seen.set(e.eventId, (seen.get(e.eventId) ?? 0) + 1);
        },
      }),
    );
    const events = Array.from({ length: 20 }, () => newEvent());
    await prisma.$transaction(async (tx) => {
      for (const e of events) {
        await enqueueEvent(tx, EventTypes.CertificateIssued, e.payload, {
          aggregateId: e.aggregateId,
          eventId: e.eventId,
          correlationId: e.correlationId,
        });
      }
    });
    await Promise.all([relay().runOnce(), relay().runOnce(), relay().runOnce()]);
    await relay().runOnce();
    await until(async () => (events.every((e) => seen.has(e.eventId)) ? true : undefined), 5_000, 'all deliveries');
    await new Promise((r) => setTimeout(r, 500));
    expect(events.map((e) => seen.get(e.eventId))).toEqual(events.map(() => 1));
    await consumers.pop()!.cancel();
  }, 30_000);
});
