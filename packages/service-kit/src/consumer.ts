import type { ConfirmChannel, ConsumeMessage, MessagePropertyHeaders, Options } from 'amqplib';
import type { Logger } from 'pino';
import {
  EVENTS_EXCHANGE,
  RETRY_COUNT_HEADER,
  deadLetterQueueName,
  parseEvent,
  retryQueueName,
  type EventEnvelope,
  type QueueDefinition,
} from '@skillpass/contracts';
import { assertConsumerQueue, publishWithConfirm } from './amqp';
import { runWithCorrelation } from './correlation';
import { errorSummary } from './error-summary';

/** Diagnostic headers added when a message is parked in `<queue>.dlq` (visible in the RabbitMQ UI). */
export const DLQ_HEADERS = {
  reason: 'x-skillpass-dlq-reason',
  error: 'x-skillpass-dlq-error',
  originalQueue: 'x-skillpass-original-queue',
  deadLetteredAt: 'x-skillpass-dead-lettered-at',
} as const;
export const LAST_ERROR_HEADER = 'x-skillpass-last-error';

export type DeadLetterReason =
  | 'INVALID_JSON'
  | 'INVALID_ENVELOPE'
  | 'UNKNOWN_EVENT_TYPE'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_PAYLOAD'
  | 'PERMANENT_FAILURE'
  | 'RETRIES_EXHAUSTED';

/**
 * Throw from a handler when retrying cannot help (e.g. the event references something that
 * can never exist). The message goes straight to the DLQ instead of burning retries.
 * Any other error is treated as transient and retried.
 */
export class PermanentEventError extends Error {
  override name = 'PermanentEventError';
}

export interface EventHandlerContext {
  /** Child logger bound to eventId, eventType, correlationId, causationId, queue, retryCount. */
  logger: Logger;
  /** 0 on first delivery; n on the n-th retry. */
  retryCount: number;
  /** Broker redelivery flag: the previous delivery was not acked (crash / channel loss). */
  redelivered: boolean;
  queue: string;
}

/** Resolve = done, ack. Throw = failure (PermanentEventError -> DLQ, anything else -> retry). */
export type EventHandler = (event: EventEnvelope, ctx: EventHandlerContext) => Promise<void>;

export interface StartConsumerOptions {
  channel: ConfirmChannel;
  queue: QueueDefinition;
  handler: EventHandler;
  logger: Logger;
  /** Exchange to bind to when asserting topology. Default `skillpass.events`. */
  exchange?: string;
  /** Default true: (re)declare queue, retry queue, DLQ and bindings before consuming. */
  assertTopology?: boolean;
  /** Confirm timeout for retry / DLQ republishes. */
  publishTimeoutMs?: number;
}

export interface ConsumerHandle {
  consumerTag: string;
  /** Stop receiving new messages, then wait for in-flight handlers to settle. */
  cancel(): Promise<void>;
  inFlight(): number;
}

/** Broker-managed headers that must not be copied onto a republished message. */
const STRIPPED_HEADERS = ['x-death', 'x-first-death-exchange', 'x-first-death-queue', 'x-first-death-reason',
  'x-last-death-exchange', 'x-last-death-queue', 'x-last-death-reason'];

export function readRetryCount(headers: MessagePropertyHeaders | undefined): number {
  const v: unknown = headers?.[RETRY_COUNT_HEADER];
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;
  if (typeof v === 'string' && /^\d{1,6}$/.test(v)) return Number(v);
  return 0;
}

function republishOptions(msg: ConsumeMessage, extraHeaders: Record<string, unknown>): Options.Publish {
  const p = msg.properties;
  const headers: Record<string, unknown> = { ...(p.headers ?? {}) };
  for (const h of STRIPPED_HEADERS) delete headers[h];
  return {
    persistent: true,
    contentType: p.contentType ?? 'application/json',
    ...(p.contentEncoding ? { contentEncoding: p.contentEncoding } : {}),
    ...(p.messageId ? { messageId: p.messageId } : {}),
    ...(p.type ? { type: p.type } : {}),
    ...(p.correlationId ? { correlationId: p.correlationId } : {}),
    ...(p.appId ? { appId: p.appId } : {}),
    ...(p.timestamp ? { timestamp: p.timestamp } : {}),
    headers: { ...headers, ...extraHeaders },
  };
}

/**
 * Consume `queue` with at-least-once semantics and the retry/DLQ policy of ADR-006:
 *
 * | outcome                                   | action                                             |
 * |-------------------------------------------|----------------------------------------------------|
 * | handler resolves                          | ack                                                |
 * | invalid JSON / envelope / type / version  | -> `<q>.dlq` immediately (retrying cannot fix it)  |
 * | handler throws PermanentEventError        | -> `<q>.dlq` immediately                           |
 * | handler throws, retries left              | -> `<q>.retry` with retry-count+1, then ack        |
 * | handler throws, retries exhausted         | -> `<q>.dlq`                                       |
 *
 * Republishes wait for the publisher confirm BEFORE acking the original, so a message is
 * never lost between queues. If the DLQ republish fails, fall back to `nack(requeue=false)`
 * (the queue's dead-letter config routes it to the DLQ, without our diagnostic headers). If
 * the retry republish fails, `nack(requeue=true)`: the message is redelivered, not lost.
 *
 * Handlers run inside a correlation context (correlationId = event.correlationId,
 * causationId = event.eventId), so events they enqueue are linked automatically.
 *
 * Call this from `AmqpClient`'s `onConnected` so the consumer re-attaches on every reconnect.
 */
export async function startConsumer(opts: StartConsumerOptions): Promise<ConsumerHandle> {
  const { channel, queue, handler } = opts;
  const baseLog = opts.logger.child({ queue: queue.name });
  const publishTimeoutMs = opts.publishTimeoutMs ?? 10_000;
  const inFlight = new Set<Promise<void>>();

  if (opts.assertTopology !== false) await assertConsumerQueue(channel, queue, opts.exchange ?? EVENTS_EXCHANGE);
  await channel.prefetch(queue.prefetch);

  const ack = (msg: ConsumeMessage, log: Logger) => {
    try {
      channel.ack(msg);
    } catch (err) {
      // Channel already closed: the broker requeues the message; the inbox absorbs the redelivery.
      log.warn({ error: errorSummary(err) }, 'ack failed; message will be redelivered');
    }
  };
  const nack = (msg: ConsumeMessage, requeue: boolean, log: Logger) => {
    try {
      channel.nack(msg, false, requeue);
    } catch (err) {
      log.warn({ error: errorSummary(err) }, 'nack failed; message will be redelivered');
    }
  };

  const deadLetter = async (
    msg: ConsumeMessage,
    reason: DeadLetterReason,
    detail: string,
    retryCount: number,
    log: Logger,
  ) => {
    try {
      await publishWithConfirm(
        channel,
        '',
        deadLetterQueueName(queue.name),
        msg.content,
        republishOptions(msg, {
          [DLQ_HEADERS.reason]: reason,
          [DLQ_HEADERS.error]: detail.slice(0, 1_000),
          [DLQ_HEADERS.originalQueue]: queue.name,
          [DLQ_HEADERS.deadLetteredAt]: new Date().toISOString(),
          [RETRY_COUNT_HEADER]: retryCount,
        }),
        publishTimeoutMs,
      );
      ack(msg, log);
    } catch (err) {
      log.error({ error: errorSummary(err) }, 'DLQ publish failed; falling back to broker dead-lettering');
      nack(msg, false, log);
    }
  };

  const scheduleRetry = async (msg: ConsumeMessage, nextRetryCount: number, detail: string, log: Logger) => {
    try {
      await publishWithConfirm(
        channel,
        '',
        retryQueueName(queue.name),
        msg.content,
        republishOptions(msg, { [RETRY_COUNT_HEADER]: nextRetryCount, [LAST_ERROR_HEADER]: detail.slice(0, 1_000) }),
        publishTimeoutMs,
      );
      ack(msg, log);
    } catch (err) {
      log.error({ error: errorSummary(err) }, 'retry publish failed; requeueing original');
      nack(msg, true, log);
    }
  };

  const handleMessage = async (msg: ConsumeMessage): Promise<void> => {
    const retryCount = readRetryCount(msg.properties.headers);
    const parsed = parseEvent(msg.content);
    if (!parsed.ok) {
      const log = baseLog.child({ messageId: msg.properties.messageId, retryCount });
      log.warn({ reason: parsed.reason, detail: parsed.detail.slice(0, 500) }, 'rejecting invalid event to DLQ');
      await deadLetter(msg, parsed.reason, parsed.detail, retryCount, log);
      return;
    }

    const event = parsed.event;
    const log = baseLog.child({
      eventId: event.eventId,
      eventType: event.eventType,
      correlationId: event.correlationId,
      ...(event.causationId ? { causationId: event.causationId } : {}),
      retryCount,
    });
    const started = Date.now();
    try {
      await runWithCorrelation({ correlationId: event.correlationId, causationId: event.eventId }, () =>
        handler(event, { logger: log, retryCount, redelivered: msg.fields.redelivered, queue: queue.name }),
      );
    } catch (err) {
      const detail = errorSummary(err);
      if (err instanceof PermanentEventError) {
        log.error({ error: detail }, 'permanent handler failure; sending to DLQ');
        await deadLetter(msg, 'PERMANENT_FAILURE', detail, retryCount, log);
      } else if (retryCount >= queue.maxRetries) {
        log.error({ error: detail, maxRetries: queue.maxRetries }, 'retries exhausted; sending to DLQ');
        await deadLetter(msg, 'RETRIES_EXHAUSTED', detail, retryCount, log);
      } else {
        log.warn({ error: detail, retryInMs: queue.retryDelayMs }, 'handler failed; scheduling retry');
        await scheduleRetry(msg, retryCount + 1, detail, log);
      }
      return;
    }
    ack(msg, log);
    log.info({ durationMs: Date.now() - started }, 'event processed');
  };

  const { consumerTag } = await channel.consume(
    queue.name,
    (msg) => {
      if (msg === null) {
        baseLog.warn('consumer cancelled by broker (queue deleted?)');
        return;
      }
      const p = handleMessage(msg).catch((err) => {
        // Defensive: handleMessage() handles its own errors; never let one escape as an unhandled rejection.
        baseLog.error({ error: errorSummary(err) }, 'unexpected consumer failure');
      });
      inFlight.add(p);
      void p.finally(() => inFlight.delete(p));
    },
    { noAck: false },
  );
  baseLog.info({ consumerTag, prefetch: queue.prefetch, maxRetries: queue.maxRetries }, 'consumer started');

  return {
    consumerTag,
    inFlight: () => inFlight.size,
    async cancel() {
      try {
        await channel.cancel(consumerTag);
      } catch (err) {
        baseLog.warn({ error: errorSummary(err) }, 'consumer cancel failed (channel closed?)');
      }
      await Promise.allSettled([...inFlight]);
    },
  };
}
