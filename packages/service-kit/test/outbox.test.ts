import { EventTypes } from '@skillpass/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  AmqpEventPublisher,
  MissingCorrelationError,
  OutboxRelay,
  createLogger,
  createSqlOutboxStore,
  enqueueEvent,
  runWithCorrelation,
  type SqlClient,
} from '../src';
import { issuedEvent, snapshot } from './helpers/events';
import { FakeConfirmChannel } from './helpers/fake-amqp';
import { FakePublisher, MemoryOutboxStore } from './helpers/memory-outbox';

const logger = createLogger({ service: 'test', level: 'silent' });

function relayWith(store: MemoryOutboxStore, publisher: FakePublisher, extra: { batchSize?: number; pollIntervalMs?: number } = {}) {
  return new OutboxRelay({ store, publisher, logger, batchSize: extra.batchSize ?? 50, pollIntervalMs: extra.pollIntervalMs ?? 10 });
}

describe('OutboxRelay.runOnce', () => {
  it('publishes pending rows and marks them published only after the broker confirms', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    const e = issuedEvent();
    store.add(e);
    let confirm!: () => void;
    publisher.outcome = () => new Promise((r) => (confirm = () => r('ack')));

    const tick = relayWith(store, publisher).runOnce();
    await new Promise((r) => setImmediate(r));
    expect(store.row(e.eventId).publishedAt).toBeUndefined(); // waiting on the confirm
    confirm();
    expect(await tick).toMatchObject({ status: 'done', published: 1, failed: 0 });
    expect(store.row(e.eventId).publishedAt).toBeInstanceOf(Date);
  });

  it('ACCEPTANCE: event committed while the broker is down is delivered exactly once after it comes back', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    const relay = relayWith(store, publisher);
    const e = issuedEvent();
    store.add(e); // committed with the business transaction

    publisher.ready = false;
    expect(await relay.runOnce()).toEqual({ status: 'skipped', reason: 'publisher_not_ready' });
    expect(await relay.runOnce()).toEqual({ status: 'skipped', reason: 'publisher_not_ready' });
    expect(store.row(e.eventId)).toMatchObject({ attempts: 0 }); // untouched while down

    publisher.ready = true;
    expect(await relay.runOnce()).toMatchObject({ status: 'done', published: 1 });
    expect(await relay.runOnce()).toEqual({ status: 'idle' });
    expect(publisher.deliveredIds()).toEqual([e.eventId]);
  });

  it('broker nack: row stays unpublished with attempts+1 and lastError, and is retried next poll', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    const relay = relayWith(store, publisher);
    const e = issuedEvent();
    store.add(e);

    publisher.outcome = () => new Error('message nacked');
    expect(await relay.runOnce()).toMatchObject({ status: 'done', published: 0, failed: 1 });
    expect(store.row(e.eventId)).toMatchObject({ attempts: 1, lastError: 'message nacked' });
    expect(store.row(e.eventId).publishedAt).toBeUndefined();

    publisher.outcome = () => 'ack';
    await relay.runOnce();
    expect(store.row(e.eventId).publishedAt).toBeInstanceOf(Date);
    expect(store.row(e.eventId).lastError).toBeUndefined();
    expect(publisher.deliveredIds()).toEqual([e.eventId]);
  });

  it('partial failure: confirmed rows are marked, the failed one is not', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    const [a, b, c] = [issuedEvent(), issuedEvent(), issuedEvent()];
    [a, b, c].forEach((e) => store.add(e));
    publisher.outcome = (e) => (e.eventId === b.eventId ? new Error('channel closed') : 'ack');

    expect(await relayWith(store, publisher).runOnce()).toMatchObject({ published: 2, failed: 1 });
    expect(store.pending().map((r) => r.id)).toEqual([b.eventId]);
  });

  it('crash after publish but before commit -> republished next poll (at-least-once; consumers dedupe)', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    const relay = relayWith(store, publisher);
    const e = issuedEvent();
    store.add(e);

    store.failNextCommit = new Error('connection terminated');
    await expect(relay.runOnce()).rejects.toThrow('connection terminated');
    expect(store.row(e.eventId).publishedAt).toBeUndefined(); // rolled back

    await relay.runOnce();
    expect(publisher.deliveredIds()).toEqual([e.eventId, e.eventId]); // the documented duplicate
    expect(store.pending()).toHaveLength(0);
  });

  it('a stored envelope that no longer validates is never published (would poison consumers)', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    const bad = { ...issuedEvent(), payload: { recipientPhone: 'not-a-phone' } };
    store.add(bad, bad.eventId);

    expect(await relayWith(store, publisher).runOnce()).toMatchObject({ published: 0, failed: 1 });
    expect(publisher.attempts).toBe(0);
    expect(store.row(bad.eventId).lastError).toMatch(/stored envelope is invalid \(INVALID_PAYLOAD\)/);
  });

  it('a repeatedly failing row does not block fresh rows (no head-of-line blocking)', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    const stuck = issuedEvent();
    store.add(stuck);
    publisher.outcome = (e) => (e.eventId === stuck.eventId ? new Error('nacked') : 'ack');
    const relay = relayWith(store, publisher, { batchSize: 1 });

    await relay.runOnce(); // stuck fails once, attempts=1
    const fresh = issuedEvent();
    store.add(fresh);
    await relay.runOnce(); // batch of 1 picks the fresh row (attempts 0) first
    expect(publisher.deliveredIds()).toEqual([fresh.eventId]);
  });

  it('two relays polling concurrently never publish the same row twice (SKIP LOCKED)', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    for (let i = 0; i < 5; i++) store.add(issuedEvent());
    let release!: () => void;
    const gate = new Promise<'ack'>((r) => (release = () => r('ack')));
    publisher.outcome = () => gate;

    const first = relayWith(store, publisher).runOnce();
    const second = await relayWith(store, publisher).runOnce(); // all rows locked by the first
    expect(second).toEqual({ status: 'idle' });
    release();
    expect(await first).toMatchObject({ published: 5 });
    expect(new Set(publisher.deliveredIds()).size).toBe(5);
    expect(publisher.delivered).toHaveLength(5);
  });

  it('reports batchFull so the loop drains backlogs without sleeping', async () => {
    const store = new MemoryOutboxStore();
    for (let i = 0; i < 3; i++) store.add(issuedEvent());
    expect(await relayWith(store, new FakePublisher(), { batchSize: 2 }).runOnce()).toMatchObject({ batchFull: true });
  });
});

describe('OutboxRelay loop', () => {
  const until = async (cond: () => boolean, timeoutMs = 2_000) => {
    const started = Date.now();
    while (!cond()) {
      if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  it('backs off exponentially while every publish fails, then recovers', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    store.add(issuedEvent());
    publisher.outcome = () => new Error('broker unreachable');
    const relay = new OutboxRelay({ store, publisher, logger, pollIntervalMs: 5, maxBackoffMs: 40 });

    relay.start();
    await until(() => relay.status().consecutiveFailures >= 3);
    expect(relay.status().lastError).toBeDefined();
    await expect(relay.healthCheck()).rejects.toThrow(/publishing failing/);
    expect(relay.backoffDelay()).toBeGreaterThan(5);
    expect(relay.backoffDelay()).toBeLessThanOrEqual(40);

    publisher.outcome = () => 'ack';
    relay.kick();
    await until(() => relay.status().consecutiveFailures === 0);
    await expect(relay.healthCheck()).resolves.toBeUndefined();
    expect(relay.status().totalPublished).toBe(1);
    await relay.stop();
  });

  it('a DB outage during polling is survived (rows stay pending) and the loop keeps going', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    const e = issuedEvent();
    store.add(e);
    store.failNextSelect = new Error("Can't reach database server");
    const relay = new OutboxRelay({ store, publisher, logger, pollIntervalMs: 5 });
    relay.start();
    await until(() => publisher.delivered.length === 1);
    expect(publisher.deliveredIds()).toEqual([e.eventId]);
    await relay.stop();
  });

  it('stop() waits for the in-flight batch to finish', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    const e = issuedEvent();
    store.add(e);
    let release!: () => void;
    publisher.outcome = () => new Promise((r) => (release = () => r('ack')));
    const relay = new OutboxRelay({ store, publisher, logger, pollIntervalMs: 5 });
    relay.start();
    await until(() => publisher.attempts === 1);
    const stopped = relay.stop();
    release();
    await stopped;
    expect(store.row(e.eventId).publishedAt).toBeInstanceOf(Date);
    expect(relay.status().running).toBe(false);
  });

  it('kick() wakes a sleeping relay immediately', async () => {
    const store = new MemoryOutboxStore();
    const publisher = new FakePublisher();
    const relay = new OutboxRelay({ store, publisher, logger, pollIntervalMs: 60_000 });
    relay.start();
    await new Promise((r) => setTimeout(r, 10)); // first poll ran (idle); now sleeping for 60 s
    store.add(issuedEvent());
    relay.kick();
    await until(() => publisher.delivered.length === 1, 500);
    await relay.stop();
  });
});

describe('enqueueEvent', () => {
  const recorder = () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const tx: SqlClient = {
      $executeRawUnsafe: async (sql: string, ...values: unknown[]) => {
        calls.push({ sql, values });
        return 1;
      },
      $queryRawUnsafe: async () => [] as never,
    };
    return { tx, calls };
  };
  const payload = () => ({ certificate: snapshot(), recipientPhone: '+919876543210' });
  const meta = { aggregateId: snapshot().certificateId };

  it('inserts a validated envelope with bound parameters, inheriting correlation from the context', async () => {
    const { tx, calls } = recorder();
    const env = await runWithCorrelation({ correlationId: 'req-77', causationId: '99999999-9999-4999-8999-999999999999' }, () =>
      enqueueEvent(tx, EventTypes.CertificateIssued, payload(), meta),
    );
    expect(env).toMatchObject({ correlationId: 'req-77', causationId: '99999999-9999-4999-8999-999999999999' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toMatch(/INSERT INTO "outbox_events"/);
    expect(calls[0]!.values.slice(0, 4)).toEqual([env.eventId, 'certificate.issued', 'certificate', meta.aggregateId]);
    expect(JSON.parse(calls[0]!.values[4] as string)).toEqual(env);
  });

  it('explicit correlation wins over the context', async () => {
    const { tx } = recorder();
    const env = await runWithCorrelation({ correlationId: 'ctx' }, () =>
      enqueueEvent(tx, EventTypes.CertificateIssued, payload(), { ...meta, correlationId: 'explicit' }),
    );
    expect(env.correlationId).toBe('explicit');
    expect(env.causationId).toBeUndefined();
  });

  it('fails the business transaction (throws before any SQL) on an invalid payload', async () => {
    const { tx, calls } = recorder();
    await expect(
      enqueueEvent(tx, EventTypes.CertificateIssued, { ...payload(), recipientPhone: '123' }, { ...meta, correlationId: 'c' }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('refuses to create an uncorrelated event', async () => {
    const { tx, calls } = recorder();
    await expect(enqueueEvent(tx, EventTypes.CertificateIssued, payload(), meta)).rejects.toBeInstanceOf(
      MissingCorrelationError,
    );
    expect(calls).toHaveLength(0);
  });
});

describe('createSqlOutboxStore', () => {
  it('locks a batch with FOR UPDATE SKIP LOCKED in a transaction whose timeout exceeds confirm waits', async () => {
    const queries: Array<{ sql: string; values: unknown[] }> = [];
    const execs: Array<{ sql: string; values: unknown[] }> = [];
    const tx: SqlClient = {
      $queryRawUnsafe: async <T>(sql: string, ...values: unknown[]) => {
        queries.push({ sql, values });
        return [{ id: 'a', envelope: {}, attempts: 0 }] as T;
      },
      $executeRawUnsafe: async (sql: string, ...values: unknown[]) => {
        execs.push({ sql, values });
        return 1;
      },
    };
    const $transaction = vi.fn(async (fn: (t: SqlClient) => Promise<unknown>, _opts?: unknown) => fn(tx));
    const store = createSqlOutboxStore({ $transaction } as never, { transactionTimeoutMs: 15_000 });

    await store.withPendingBatch(25, async (rows, t) => {
      expect(rows).toHaveLength(1);
      await store.markPublished(t, ['id-1', 'id-2']);
      await store.markFailed(t, 'id-3', 'x'.repeat(5_000));
    });

    expect($transaction.mock.calls[0]![1]).toMatchObject({ timeout: 15_000 });
    expect(queries[0]!.sql).toMatch(/WHERE "publishedAt" IS NULL/);
    expect(queries[0]!.sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(queries[0]!.values).toEqual([25]);
    expect(execs[0]!.sql).toMatch(/"publishedAt" = CURRENT_TIMESTAMP/);
    expect(execs[0]!.sql).toContain('IN ($1::uuid, $2::uuid)');
    expect(execs[0]!.values).toEqual(['id-1', 'id-2']);
    expect((execs[1]!.values[1] as string).length).toBe(1_000); // lastError truncated
  });

  it('markPublished with no ids issues no SQL', async () => {
    const exec = vi.fn();
    await createSqlOutboxStore({ $transaction: vi.fn() } as never).markPublished(
      { $executeRawUnsafe: exec, $queryRawUnsafe: vi.fn() },
      [],
    );
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('AmqpEventPublisher', () => {
  const make = (ch: FakeConfirmChannel, ready = true) =>
    new AmqpEventPublisher({ isReady: () => ready, getChannel: () => ch.asChannel(), confirmTimeoutMs: 50 });

  it('publishes to skillpass.events with routing key = eventType and the documented properties', async () => {
    const ch = new FakeConfirmChannel();
    const e = issuedEvent('corr-9');
    await make(ch).publish(e);
    const [m] = ch.published;
    expect(m).toMatchObject({ exchange: 'skillpass.events', routingKey: 'certificate.issued' });
    expect(m!.options).toMatchObject({
      persistent: true,
      contentType: 'application/json',
      messageId: e.eventId,
      type: 'certificate.issued',
      appId: 'certificate-service',
      headers: { 'x-correlation-id': 'corr-9' },
    });
    expect(JSON.parse(m!.content.toString())).toEqual(e);
  });

  it('rejects on broker nack, on missing confirm (timeout) and on a closed channel', async () => {
    for (const behaviour of ['nack', 'never', 'throw'] as const) {
      const ch = new FakeConfirmChannel();
      ch.confirm = () => behaviour;
      await expect(make(ch).publish(issuedEvent())).rejects.toThrow();
    }
  });

  it('reports readiness from the AMQP client', () => {
    expect(make(new FakeConfirmChannel(), false).isReady()).toBe(false);
  });
});
