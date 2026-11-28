import { RETRY_COUNT_HEADER } from '@skillpass/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DLQ_HEADERS,
  PermanentEventError,
  createLogger,
  currentCorrelation,
  readRetryCount,
  startConsumer,
  type EventHandler,
} from '../src';
import { issuedEvent, testQueue } from './helpers/events';
import { FakeConfirmChannel, flush } from './helpers/fake-amqp';

const logger = createLogger({ service: 'test', level: 'silent' });
const RETRY_Q = `${testQueue.name}.retry`;
const DLQ = `${testQueue.name}.dlq`;

let ch: FakeConfirmChannel;
beforeEach(() => {
  ch = new FakeConfirmChannel();
});

async function consumeWith(handler: EventHandler) {
  return startConsumer({ channel: ch.asChannel(), queue: testQueue, handler, logger, publishTimeoutMs: 200 });
}

describe('startConsumer: setup', () => {
  it('declares queue + retry + DLQ, binds, and applies prefetch before consuming', async () => {
    await consumeWith(async () => undefined);
    expect(ch.asserted).toEqual(
      expect.arrayContaining(['exchange:skillpass.events', `queue:${DLQ}`, `queue:${RETRY_Q}`, `queue:${testQueue.name}`]),
    );
    expect(ch.bindings).toEqual([[testQueue.name, 'skillpass.events', 'certificate.issued']]);
    expect(ch.prefetchCount).toBe(testQueue.prefetch);
  });
});

describe('startConsumer: success path', () => {
  it('parses, runs the handler inside the event correlation context, then acks', async () => {
    const event = issuedEvent('corr-42');
    const seen: unknown[] = [];
    await consumeWith(async (e, ctx) => {
      seen.push({ eventId: e.eventId, ctx: currentCorrelation(), retryCount: ctx.retryCount, queue: ctx.queue });
    });
    expect(await ch.deliver(event)).toEqual({ kind: 'ack' });
    expect(seen).toEqual([
      {
        eventId: event.eventId,
        ctx: { correlationId: 'corr-42', causationId: event.eventId },
        retryCount: 0,
        queue: testQueue.name,
      },
    ]);
    expect(ch.published).toHaveLength(0);
  });

  it('acks only after the handler promise resolves (never before the side effect commits)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await consumeWith(() => gate);
    const settled = ch.deliver(issuedEvent());
    await flush();
    expect(ch.settlements.size).toBe(0);
    release();
    expect(await settled).toEqual({ kind: 'ack' });
  });
});

describe('startConsumer: poison messages go straight to the DLQ', () => {
  const cases: Array<[string, unknown, string]> = [
    ['invalid JSON', Buffer.from('{not json'), 'INVALID_JSON'],
    ['envelope with unknown field', { ...issuedEvent(), sneaky: 1 }, 'INVALID_ENVELOPE'],
    ['unknown event type', { ...issuedEvent(), eventType: 'certificate.exploded' }, 'UNKNOWN_EVENT_TYPE'],
    ['unsupported version', { ...issuedEvent(), eventVersion: 2 }, 'UNSUPPORTED_VERSION'],
    ['payload failing its schema', { ...issuedEvent(), payload: { recipientPhone: 'nope' } }, 'INVALID_PAYLOAD'],
  ];

  it.each(cases)('%s', async (_name, body, reason) => {
    const handler = vi.fn(async () => undefined);
    await consumeWith(handler);
    expect(await ch.deliver(body, { headers: { 'x-death': [{ count: 1 }] } })).toEqual({ kind: 'ack' });
    expect(handler).not.toHaveBeenCalled();
    const [dlq] = ch.publishedTo(DLQ);
    expect(dlq).toBeDefined();
    expect(dlq!.exchange).toBe('');
    expect(dlq!.options.headers).toMatchObject({ [DLQ_HEADERS.reason]: reason, [DLQ_HEADERS.originalQueue]: testQueue.name });
    // broker-managed headers are not copied
    expect(dlq!.options.headers).not.toHaveProperty('x-death');
    expect(ch.publishedTo(RETRY_Q)).toHaveLength(0);
  });
});

describe('startConsumer: transient failures are retried via the retry queue', () => {
  it('republishes with retry-count+1 and the last error, then acks the original', async () => {
    const event = issuedEvent();
    await consumeWith(async () => {
      throw new Error('db connection reset');
    });
    expect(await ch.deliver(event, { headers: { [RETRY_COUNT_HEADER]: 1 } })).toEqual({ kind: 'ack' });
    const [retry] = ch.publishedTo(RETRY_Q);
    expect(retry!.options.headers).toMatchObject({
      [RETRY_COUNT_HEADER]: 2,
      'x-skillpass-last-error': 'db connection reset',
    });
    expect(retry!.options.persistent).toBe(true);
    expect(JSON.parse(retry!.content.toString()).eventId).toBe(event.eventId);
  });

  it('after maxRetries the message is parked in the DLQ (RETRIES_EXHAUSTED)', async () => {
    await consumeWith(async () => {
      throw new Error('still failing');
    });
    await ch.deliver(issuedEvent(), { headers: { [RETRY_COUNT_HEADER]: testQueue.maxRetries } });
    expect(ch.publishedTo(RETRY_Q)).toHaveLength(0);
    expect(ch.publishedTo(DLQ)[0]!.options.headers).toMatchObject({
      [DLQ_HEADERS.reason]: 'RETRIES_EXHAUSTED',
      [DLQ_HEADERS.error]: 'still failing',
      [RETRY_COUNT_HEADER]: testQueue.maxRetries,
    });
  });

  it('a handler that throws 3 times then succeeds is processed on the 4th delivery', async () => {
    let calls = 0;
    const sideEffects: string[] = [];
    await consumeWith(async (e) => {
      calls += 1;
      if (calls <= 3) throw new Error(`transient #${calls}`);
      sideEffects.push(e.eventId);
    });
    const event = issuedEvent();
    // Simulate the broker: whatever lands in .retry comes back to the main queue after the TTL.
    let headers: Record<string, unknown> = {};
    for (let i = 0; i < 4; i++) {
      const before = ch.publishedTo(RETRY_Q).length;
      await ch.deliver(event, { headers });
      const retried = ch.publishedTo(RETRY_Q);
      if (retried.length > before) headers = retried[retried.length - 1]!.options.headers as Record<string, unknown>;
    }
    expect(calls).toBe(4);
    expect(sideEffects).toEqual([event.eventId]);
    expect(ch.publishedTo(RETRY_Q).map((m) => m.options.headers![RETRY_COUNT_HEADER])).toEqual([1, 2, 3]);
    expect(ch.publishedTo(DLQ)).toHaveLength(0);
  });

  it('PermanentEventError skips retries and goes straight to the DLQ', async () => {
    await consumeWith(async () => {
      throw new PermanentEventError('course ELEC-999 does not exist');
    });
    await ch.deliver(issuedEvent());
    expect(ch.publishedTo(RETRY_Q)).toHaveLength(0);
    expect(ch.publishedTo(DLQ)[0]!.options.headers).toMatchObject({ [DLQ_HEADERS.reason]: 'PERMANENT_FAILURE' });
  });
});

describe('startConsumer: broker failures never lose the message', () => {
  const failing: EventHandler = async () => {
    throw new Error('transient');
  };

  it('retry publish nacked by broker -> original nacked with requeue (redelivered, not lost, not acked)', async () => {
    ch.confirm = (m) => (m.routingKey === RETRY_Q ? 'nack' : 'ack');
    await consumeWith(failing);
    expect(await ch.deliver(issuedEvent())).toEqual({ kind: 'nack', requeue: true });
  });

  it('retry publish never confirmed -> times out -> nack with requeue', async () => {
    ch.confirm = (m) => (m.routingKey === RETRY_Q ? 'never' : 'ack');
    await consumeWith(failing);
    expect(await ch.deliver(issuedEvent())).toEqual({ kind: 'nack', requeue: true });
  });

  it('DLQ publish fails -> nack(requeue=false) so the broker dead-letters it', async () => {
    ch.confirm = (m) => (m.routingKey === DLQ ? 'throw' : 'ack');
    await consumeWith(async () => undefined);
    expect(await ch.deliver(Buffer.from('garbage'))).toEqual({ kind: 'nack', requeue: false });
  });

  it('ack failing because the channel closed does not crash the consumer', async () => {
    ch.ackThrows = true;
    const handler = vi.fn(async () => undefined);
    const handle = await consumeWith(handler);
    ch.deliverNoWait(issuedEvent());
    await flush();
    await flush();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handle.inFlight()).toBe(0);
  });

  it('broker-initiated cancel (null message) is tolerated', async () => {
    await consumeWith(async () => undefined);
    expect(() => ch.brokerCancel()).not.toThrow();
  });

  it('cancel() stops consuming and waits for in-flight handlers', async () => {
    let release!: () => void;
    let finished = false;
    const handle = await consumeWith(async () => {
      await new Promise<void>((r) => (release = r));
      finished = true;
    });
    void ch.deliver(issuedEvent());
    await flush();
    expect(handle.inFlight()).toBe(1);
    const cancelled = handle.cancel();
    release();
    await cancelled;
    expect(finished).toBe(true);
    expect(ch.cancelled).toEqual(['ctag-test']);
  });
});

describe('readRetryCount', () => {
  it('accepts non-negative integers and numeric strings, defaults everything else to 0', () => {
    expect(readRetryCount(undefined)).toBe(0);
    expect(readRetryCount({ [RETRY_COUNT_HEADER]: 4 })).toBe(4);
    expect(readRetryCount({ [RETRY_COUNT_HEADER]: '3' })).toBe(3);
    expect(readRetryCount({ [RETRY_COUNT_HEADER]: -1 })).toBe(0);
    expect(readRetryCount({ [RETRY_COUNT_HEADER]: 1.5 })).toBe(0);
    expect(readRetryCount({ [RETRY_COUNT_HEADER]: 'lots' })).toBe(0);
  });
});
