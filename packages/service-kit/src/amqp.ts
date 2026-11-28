import amqp, { type ConfirmChannel, type Options } from 'amqplib';
import type { Logger } from 'pino';
import {
  EVENTS_EXCHANGE,
  deadLetterQueueName,
  retryQueueName,
  type QueueDefinition,
} from '@skillpass/contracts';
import { errorSummary } from './error-summary';

type AmqpConnection = Awaited<ReturnType<typeof amqp.connect>>;

export interface AmqpClientOptions {
  url: string;
  logger: Logger;
  /** Shown in the RabbitMQ management UI. */
  connectionName: string;
  /** Runs on every (re)connect before the client reports ready: declare topology, start consumers. */
  onConnected?: (channel: ConfirmChannel) => Promise<void>;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/**
 * One connection + one confirm channel, reconnecting with capped exponential backoff.
 * The HTTP server never waits for the broker: readiness simply reports `rabbitmq: down`
 * until connected. This is what lets verification-service keep answering while the broker
 * is unavailable (ADR-006).
 */
export class AmqpClient {
  private connection: AmqpConnection | undefined;
  private channel: ConfirmChannel | undefined;
  private stopped = false;
  private connecting: Promise<void> | undefined;

  constructor(private readonly opts: AmqpClientOptions) {}

  start(): void {
    this.ensureConnecting();
  }

  isReady(): boolean {
    return this.channel !== undefined;
  }

  getChannel(): ConfirmChannel {
    if (!this.channel) throw new Error('RabbitMQ channel not available');
    return this.channel;
  }

  async close(): Promise<void> {
    this.stopped = true;
    const conn = this.connection;
    this.connection = undefined;
    this.channel = undefined;
    if (conn) await conn.close().catch(() => undefined);
  }

  private ensureConnecting(): void {
    if (this.connecting || this.stopped) return;
    this.connecting = this.connectWithRetry().finally(() => {
      this.connecting = undefined;
    });
  }

  private async connectWithRetry(): Promise<void> {
    const log = this.opts.logger;
    let delay = this.opts.initialRetryDelayMs ?? 1_000;
    const maxDelay = this.opts.maxRetryDelayMs ?? 30_000;

    while (!this.stopped) {
      let conn: AmqpConnection | undefined;
      try {
        conn = await amqp.connect(this.opts.url, {
          clientProperties: { connection_name: this.opts.connectionName },
        });
        const thisConn = conn;
        // Listeners first: an 'error' event without a listener would crash the process.
        thisConn.on('error', (err) => log.error({ err }, 'rabbitmq connection error'));
        thisConn.once('close', () => {
          if (this.connection === thisConn) this.handleDisconnect('connection closed');
        });

        const channel = await thisConn.createConfirmChannel();
        channel.on('error', (err) => log.error({ err }, 'rabbitmq channel error'));
        // A channel can die alone (e.g. PRECONDITION_FAILED). Recycle the whole connection.
        channel.once('close', () => {
          if (this.channel === channel) thisConn.close().catch(() => undefined);
        });

        await this.opts.onConnected?.(channel);
        if (this.stopped) {
          await thisConn.close().catch(() => undefined);
          return;
        }
        this.connection = thisConn;
        this.channel = channel;
        log.info('rabbitmq connected');
        return;
      } catch (err) {
        await conn?.close().catch(() => undefined);
        log.warn({ error: errorSummary(err), retryInMs: delay }, 'rabbitmq connect failed; retrying');
        await sleep(delay);
        delay = Math.min(delay * 2, maxDelay);
      }
    }
  }

  private handleDisconnect(reason: string): void {
    this.connection = undefined;
    this.channel = undefined;
    if (this.stopped) return;
    this.opts.logger.warn({ reason }, 'rabbitmq disconnected; reconnecting');
    this.ensureConnecting();
  }
}

/** Producers only need the exchange. Idempotent (assert = create if missing). */
export async function assertEventsExchange(channel: ConfirmChannel, exchange: string = EVENTS_EXCHANGE): Promise<void> {
  await channel.assertExchange(exchange, 'topic', { durable: true });
}

export class PublishConfirmError extends Error {
  override name = 'PublishConfirmError';
}

/**
 * Publish one message on a confirm channel and resolve only when the broker has confirmed it
 * (basic.ack). Rejects on broker nack, on channel close (amqplib fails pending confirms with
 * "channel closed"), on a synchronous publish error (channel already closed), or when no
 * confirm arrives within `timeoutMs` (e.g. the broker is blocked by a resource alarm).
 *
 * A rejection does NOT prove the message was not delivered: a confirm can be lost after the
 * broker enqueued it. Callers must treat publishing as at-least-once (ADR-004/005).
 */
export function publishWithConfirm(
  channel: ConfirmChannel,
  exchange: string,
  routingKey: string,
  content: Buffer,
  options: Options.Publish,
  timeoutMs = 10_000,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (err?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err === undefined || err === null) resolve();
      else reject(err instanceof Error ? err : new PublishConfirmError(String(err)));
    };
    const timer = setTimeout(
      () => settle(new PublishConfirmError(`no publisher confirm within ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
    try {
      channel.publish(exchange, routingKey, content, options, (err) => settle(err ?? undefined));
    } catch (err) {
      settle(err);
    }
  });
}

/**
 * Declares a consumer queue with its retry and dead-letter queues:
 *
 *   <q>        --nack(requeue=false)--> <q>.dlq          (permanent failure / poison message)
 *   consumer   --publish on transient failure--> <q>.retry --TTL expiry--> <q>   (delayed retry)
 *
 * Changing a queue's arguments later requires deleting the queue first (RabbitMQ rejects
 * re-declaration with different arguments with PRECONDITION_FAILED).
 */
export async function assertConsumerQueue(
  channel: ConfirmChannel,
  q: QueueDefinition,
  exchange: string = EVENTS_EXCHANGE,
): Promise<void> {
  await assertEventsExchange(channel, exchange);
  const dlq = deadLetterQueueName(q.name);
  await channel.assertQueue(dlq, { durable: true });
  await channel.assertQueue(retryQueueName(q.name), {
    durable: true,
    arguments: {
      'x-message-ttl': q.retryDelayMs,
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': q.name,
    },
  });
  await channel.assertQueue(q.name, {
    durable: true,
    arguments: { 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': dlq },
  });
  for (const routingKey of q.bindings) await channel.bindQueue(q.name, exchange, routingKey);
}
