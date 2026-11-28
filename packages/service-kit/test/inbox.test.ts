import { describe, expect, it, vi } from 'vitest';
import { claimEvent, createLogger, idempotentHandler, processOnce, startConsumer } from '../src';
import { issuedEvent, testQueue } from './helpers/events';
import { FakeConfirmChannel } from './helpers/fake-amqp';
import { FakeInboxDb } from './helpers/fake-db';

const logger = createLogger({ service: 'test', level: 'silent' });
const CONSUMER = testQueue.name;

describe('claimEvent', () => {
  it('uses INSERT ... ON CONFLICT DO NOTHING (never aborts the transaction) with bound parameters', async () => {
    const exec = vi.fn(async () => 1);
    const event = issuedEvent();
    await expect(claimEvent({ $executeRawUnsafe: exec, $queryRawUnsafe: vi.fn() }, CONSUMER, event)).resolves.toBe(true);
    const [sql, ...values] = exec.mock.calls[0] as unknown as [string, ...unknown[]];
    expect(sql).toMatch(/INSERT INTO "processed_events"/);
    expect(sql).toMatch(/ON CONFLICT \("consumer", "eventId"\) DO NOTHING/);
    expect(sql).not.toContain(event.eventId); // never interpolated
    expect(values).toEqual([CONSUMER, event.eventId, 'certificate.issued']);
  });

  it('returns false when the row already exists (0 rows affected)', async () => {
    const exec = vi.fn(async () => 0);
    await expect(claimEvent({ $executeRawUnsafe: exec, $queryRawUnsafe: vi.fn() }, CONSUMER, issuedEvent())).resolves.toBe(
      false,
    );
  });
});

describe('processOnce', () => {
  it('the same envelope delivered twice causes the side effect once', async () => {
    const db = new FakeInboxDb();
    const event = issuedEvent();
    const run = () => processOnce(db, CONSUMER, event, async (tx) => tx.effect(`issue:${event.eventId}`));
    expect(await run()).toBe('processed');
    expect(await run()).toBe('duplicate');
    expect(db.sideEffects).toEqual([`issue:${event.eventId}`]);
  });

  it('a failing handler rolls back the claim, so the retry processes the event', async () => {
    const db = new FakeInboxDb();
    const event = issuedEvent();
    await expect(
      processOnce(db, CONSUMER, event, async (tx) => {
        tx.effect('half-done');
        throw new Error('constraint violation / deadlock');
      }),
    ).rejects.toThrow('deadlock');
    expect(db.processed.size).toBe(0);
    expect(db.sideEffects).toEqual([]);

    expect(await processOnce(db, CONSUMER, event, async (tx) => tx.effect('done'))).toBe('processed');
    expect(db.sideEffects).toEqual(['done']);
  });

  it('is namespaced per consumer: two consumers each process the same event once', async () => {
    const db = new FakeInboxDb();
    const event = issuedEvent();
    expect(await processOnce(db, 'verification-service.projection', event, async (tx) => tx.effect('projected'))).toBe(
      'processed',
    );
    expect(await processOnce(db, 'notification-service.dispatch', event, async (tx) => tx.effect('notified'))).toBe(
      'processed',
    );
    expect(db.sideEffects).toEqual(['projected', 'notified']);
  });
});

describe('idempotentHandler + startConsumer (end to end with mocks)', () => {
  async function setup() {
    const db = new FakeInboxDb();
    const ch = new FakeConfirmChannel();
    const handle = vi.fn(async (event: { eventId: string }, tx: { effect(n: string): void }) => {
      tx.effect(`issue:${event.eventId}`);
    });
    await startConsumer({
      channel: ch.asChannel(),
      queue: testQueue,
      logger,
      handler: idempotentHandler({ db, consumer: CONSUMER, handle }),
    });
    return { db, ch, handle };
  }

  it('redelivery of an already-processed event is acked without running business logic again', async () => {
    const { db, ch, handle } = await setup();
    const event = issuedEvent();
    expect(await ch.deliver(event)).toEqual({ kind: 'ack' });
    expect(await ch.deliver(event, { redelivered: true })).toEqual({ kind: 'ack' });
    expect(handle).toHaveBeenCalledTimes(1);
    expect(db.sideEffects).toEqual([`issue:${event.eventId}`]);
  });

  it('the outbox relay publishing a duplicate (crash before markPublished) is absorbed', async () => {
    const { db, ch } = await setup();
    const event = issuedEvent();
    // Two physically distinct messages with the same eventId, e.g. republished by the relay.
    await ch.deliver(JSON.stringify(event));
    await ch.deliver(JSON.stringify(event));
    expect(db.sideEffects).toHaveLength(1);
    expect(ch.published).toHaveLength(0); // nothing retried, nothing dead-lettered
  });

  it('DB down on first delivery -> retried; the retry processes it exactly once', async () => {
    const { db, ch } = await setup();
    db.failNextTransaction = new Error("Can't reach database server");
    const event = issuedEvent();
    expect(await ch.deliver(event)).toEqual({ kind: 'ack' });
    const retry = ch.publishedTo(`${testQueue.name}.retry`);
    expect(retry).toHaveLength(1);
    // the broker brings it back after the TTL
    await ch.deliver(retry[0]!.content, { headers: retry[0]!.options.headers as Record<string, unknown> });
    expect(db.sideEffects).toEqual([`issue:${event.eventId}`]);
  });
});
