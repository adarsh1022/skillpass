import type { ConfirmChannel } from 'amqplib';
import type { Logger } from 'pino';
import {
  EVENTS_EXCHANGE,
  createEvent,
  parseEvent,
  type CreateEventMeta,
  type EventEnvelope,
  type EventPayload,
  type EventType,
} from '@skillpass/contracts';
import { publishWithConfirm } from './amqp';
import { currentCorrelation } from './correlation';
import { errorSummary } from './error-summary';
import type { SqlClient, TransactionalClient } from './sql';

// ---------------------------------------------------------------- producer side: enqueue

/** Correlation fields are optional here: they default to the current request/event context. */
export type EnqueueMeta = Omit<CreateEventMeta, 'correlationId'> & { correlationId?: string };

export class MissingCorrelationError extends Error {
  override name = 'MissingCorrelationError';
}

/**
 * Validate an event (via `createEvent`) and insert it into `outbox_events` using the caller's
 * transaction client, so the event commits or rolls back together with the state change
 * (ADR-004). An invalid payload throws here and fails the business transaction rather than
 * poisoning consumers later.
 *
 * correlationId / causationId default to the active correlation context: inside an HTTP
 * handler that is the request id, inside an event handler it is the triggering event's
 * correlationId and eventId.
 */
export async function enqueueEvent<T extends EventType>(
  tx: SqlClient,
  eventType: T,
  payload: EventPayload<T>,
  meta: EnqueueMeta,
): Promise<EventEnvelope<T>> {
  const ctx = currentCorrelation();
  const correlationId = meta.correlationId ?? ctx?.correlationId;
  if (!correlationId) {
    throw new MissingCorrelationError(`enqueueEvent(${eventType}): no correlationId given and no active context`);
  }
  const causationId = meta.causationId ?? ctx?.causationId;
  const envelope = createEvent(eventType, payload, {
    ...meta,
    correlationId,
    ...(causationId ? { causationId } : {}),
  });
  await insertOutboxRow(tx, envelope);
  return envelope;
}

/** Low-level insert of an already-built envelope. Prefer `enqueueEvent`. */
export async function insertOutboxRow(tx: SqlClient, envelope: EventEnvelope): Promise<void> {
  await tx.$executeRawUnsafe(
    `INSERT INTO "outbox_events" ("id", "eventType", "aggregateType", "aggregateId", "envelope")
     VALUES ($1::uuid, $2, $3, $4, $5::jsonb)`,
    envelope.eventId,
    envelope.eventType,
    envelope.aggregateType,
    envelope.aggregateId,
    JSON.stringify(envelope),
  );
}

// ---------------------------------------------------------------- relay: storage

export interface PendingOutboxRow {
  id: string;
  /** The stored envelope (parsed JSON). Re-validated before publishing. */
  envelope: unknown;
  attempts: number;
}

/**
 * Storage operations the relay needs. `withPendingBatch` must run `fn` inside one transaction
 * that holds row locks on the returned rows (so concurrent relays never publish the same row
 * at the same time) and commits the mark* calls only if `fn` resolves.
 */
export interface OutboxStore<Tx = unknown> {
  withPendingBatch<R>(limit: number, fn: (rows: PendingOutboxRow[], tx: Tx) => Promise<R>): Promise<R>;
  markPublished(tx: Tx, ids: string[]): Promise<void>;
  markFailed(tx: Tx, id: string, error: string): Promise<void>;
}

const MAX_ERROR_LENGTH = 1_000;

/**
 * Postgres implementation over the shared `outbox_events` table.
 * - `FOR UPDATE SKIP LOCKED`: several relay instances can run; each row is owned by one at a time.
 * - Ordered by attempts first so a row that keeps failing never blocks fresh rows (no head-of-line
 *   blocking), then by createdAt. Ordering is best-effort anyway (docs/EVENTS.md).
 * - The transaction timeout must exceed the publisher confirm timeout, because the row locks
 *   are held while waiting for confirms.
 */
export function createSqlOutboxStore<Tx extends SqlClient>(
  db: TransactionalClient<Tx>,
  opts: { transactionTimeoutMs?: number; maxWaitMs?: number } = {},
): OutboxStore<Tx> {
  return {
    withPendingBatch(limit, fn) {
      return db.$transaction(
        async (tx) => {
          const rows = await tx.$queryRawUnsafe<PendingOutboxRow[]>(
            `SELECT "id", "envelope", "attempts" FROM "outbox_events"
             WHERE "publishedAt" IS NULL
             ORDER BY "attempts" ASC, "createdAt" ASC
             LIMIT $1
             FOR UPDATE SKIP LOCKED`,
            limit,
          );
          return fn(rows, tx);
        },
        { timeout: opts.transactionTimeoutMs ?? 20_000, maxWait: opts.maxWaitMs ?? 5_000 },
      );
    },
    async markPublished(tx, ids) {
      if (ids.length === 0) return;
      const placeholders = ids.map((_, i) => `$${i + 1}::uuid`).join(', ');
      await tx.$executeRawUnsafe(
        `UPDATE "outbox_events"
         SET "publishedAt" = CURRENT_TIMESTAMP, "attempts" = "attempts" + 1, "lastError" = NULL
         WHERE "id" IN (${placeholders})`,
        ...ids,
      );
    },
    async markFailed(tx, id, error) {
      await tx.$executeRawUnsafe(
        `UPDATE "outbox_events" SET "attempts" = "attempts" + 1, "lastError" = $2 WHERE "id" = $1::uuid`,
        id,
        error.slice(0, MAX_ERROR_LENGTH),
      );
    },
  };
}

// ---------------------------------------------------------------- relay: publishing

export interface EventPublisher {
  /** False while the broker connection is down: the relay then leaves rows untouched. */
  isReady(): boolean;
  /** Resolve only after the broker confirmed the message. */
  publish(envelope: EventEnvelope): Promise<void>;
}

export interface AmqpEventPublisherOptions {
  /** Usually `() => amqpClient.isReady()` and `() => amqpClient.getChannel()`. */
  isReady: () => boolean;
  getChannel: () => ConfirmChannel;
  exchange?: string;
  confirmTimeoutMs?: number;
}

/** Message properties per docs/EVENTS.md: persistent, messageId = eventId, type = eventType. */
export function eventMessageOptions(envelope: EventEnvelope) {
  return {
    persistent: true,
    contentType: 'application/json',
    contentEncoding: 'utf-8',
    messageId: envelope.eventId,
    type: envelope.eventType,
    appId: envelope.producer,
    timestamp: Math.floor(Date.parse(envelope.occurredAt) / 1000),
    correlationId: envelope.correlationId,
    headers: { 'x-correlation-id': envelope.correlationId },
  };
}

export class AmqpEventPublisher implements EventPublisher {
  constructor(private readonly opts: AmqpEventPublisherOptions) {}

  isReady(): boolean {
    return this.opts.isReady();
  }

  publish(envelope: EventEnvelope): Promise<void> {
    return publishWithConfirm(
      this.opts.getChannel(),
      this.opts.exchange ?? EVENTS_EXCHANGE,
      envelope.eventType,
      Buffer.from(JSON.stringify(envelope)),
      eventMessageOptions(envelope),
      this.opts.confirmTimeoutMs ?? 10_000,
    );
  }
}

// ---------------------------------------------------------------- relay: factory

export interface OutboxRelayConfig {
  OUTBOX_POLL_INTERVAL_MS: number;
  OUTBOX_BATCH_SIZE: number;
  OUTBOX_CONFIRM_TIMEOUT_MS: number;
}

/**
 * Standard wiring used by every producer's main.ts: SQL store over the service's Prisma client,
 * confirm-based publisher over its AmqpClient. Row locks are held while waiting for confirms,
 * so the transaction timeout is derived from (and always exceeds) the confirm timeout.
 */
export function createOutboxRelay<Tx extends SqlClient>(opts: {
  db: TransactionalClient<Tx>;
  amqp: { isReady(): boolean; getChannel(): ConfirmChannel };
  logger: Logger;
  config: OutboxRelayConfig;
}): OutboxRelay<Tx> {
  const { config } = opts;
  return new OutboxRelay({
    store: createSqlOutboxStore(opts.db, { transactionTimeoutMs: config.OUTBOX_CONFIRM_TIMEOUT_MS * 2 + 5_000 }),
    publisher: new AmqpEventPublisher({
      isReady: () => opts.amqp.isReady(),
      getChannel: () => opts.amqp.getChannel(),
      confirmTimeoutMs: config.OUTBOX_CONFIRM_TIMEOUT_MS,
    }),
    logger: opts.logger.child({ component: 'outbox-relay' }),
    pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
    batchSize: config.OUTBOX_BATCH_SIZE,
  });
}

// ---------------------------------------------------------------- relay: loop

export interface OutboxRelayOptions<Tx = unknown> {
  store: OutboxStore<Tx>;
  publisher: EventPublisher;
  logger: Logger;
  pollIntervalMs?: number;
  batchSize?: number;
  /** Cap for the exponential backoff applied when a whole batch fails. */
  maxBackoffMs?: number;
  /** Log at error level once a row has failed this many times (it is still retried). */
  stuckAttemptsThreshold?: number;
}

export type RelayTickResult =
  | { status: 'skipped'; reason: 'publisher_not_ready' }
  | { status: 'idle' }
  | { status: 'done'; published: number; failed: number; batchFull: boolean };

export interface RelayStatus {
  running: boolean;
  consecutiveFailures: number;
  lastSuccessAt: Date | undefined;
  lastError: string | undefined;
  totalPublished: number;
}

/**
 * Polls `outbox_events` and publishes unpublished rows with publisher confirms. A row is marked
 * published only after its confirm, inside the same transaction that locked it. Guarantees:
 *
 * - broker down      -> rows are not even selected; they publish once the broker is back
 * - nack / timeout   -> row stays unpublished, `attempts` +1 and `lastError` recorded, retried
 * - crash after publish but before commit -> row is published again (duplicate). Consumers
 *   are idempotent (inbox), so this is safe: delivery is at-least-once by design.
 * - an envelope that no longer validates is never published (it would only poison consumers);
 *   it is marked failed and logged so an operator can fix it.
 */
export class OutboxRelay<Tx = unknown> {
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly maxBackoffMs: number;
  private readonly stuckAttemptsThreshold: number;

  private running = false;
  private loopPromise: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private wakeRequested = false;
  private readonly state: Omit<RelayStatus, 'running'> = {
    consecutiveFailures: 0,
    lastSuccessAt: undefined,
    lastError: undefined,
    totalPublished: 0,
  };

  constructor(private readonly opts: OutboxRelayOptions<Tx>) {
    this.pollIntervalMs = opts.pollIntervalMs ?? 500;
    this.batchSize = opts.batchSize ?? 50;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30_000;
    this.stuckAttemptsThreshold = opts.stuckAttemptsThreshold ?? 10;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopPromise = this.loop();
  }

  /** Stops polling and waits for an in-flight batch to finish (its transaction commits or rolls back). */
  async stop(): Promise<void> {
    this.running = false;
    this.kick();
    await this.loopPromise;
  }

  /** Run the next poll now, e.g. right after the broker (re)connects. */
  kick(): void {
    this.wakeRequested = true;
    this.wake?.();
  }

  status(): RelayStatus {
    return { running: this.running, ...this.state };
  }

  /** Readiness-style check: rejects while the relay is failing to publish. */
  healthCheck = async (): Promise<void> => {
    if (this.state.consecutiveFailures > 0) {
      throw new Error(`publishing failing (${this.state.consecutiveFailures}x): ${this.state.lastError ?? 'unknown'}`);
    }
  };

  /** One poll. Exposed for tests and for callers that want to drain synchronously. */
  async runOnce(): Promise<RelayTickResult> {
    const { store, publisher, logger } = this.opts;
    if (!publisher.isReady()) return { status: 'skipped', reason: 'publisher_not_ready' };

    return store.withPendingBatch(this.batchSize, async (rows, tx) => {
      if (rows.length === 0) return { status: 'idle' } as const;

      const outcomes = await Promise.all(
        rows.map(async (row) => {
          const parsed = parseEvent(row.envelope);
          if (!parsed.ok) {
            return { row, error: `stored envelope is invalid (${parsed.reason}): ${parsed.detail}`, poison: true };
          }
          try {
            // Publishes are issued in row order on one channel, so the broker sees that order.
            await publisher.publish(parsed.event);
            return { row, error: undefined, poison: false };
          } catch (err) {
            return { row, error: errorSummary(err), poison: false };
          }
        }),
      );

      const publishedIds = outcomes.filter((o) => o.error === undefined).map((o) => o.row.id);
      await store.markPublished(tx, publishedIds);

      const failures = outcomes.filter((o) => o.error !== undefined);
      for (const f of failures) {
        await store.markFailed(tx, f.row.id, f.error!);
        const attempts = f.row.attempts + 1;
        const level = f.poison || attempts >= this.stuckAttemptsThreshold ? 'error' : 'warn';
        logger[level]({ outboxId: f.row.id, attempts, error: f.error }, 'outbox publish failed');
      }

      if (publishedIds.length > 0) {
        logger.debug({ published: publishedIds.length, failed: failures.length }, 'outbox batch published');
      }
      return {
        status: 'done',
        published: publishedIds.length,
        failed: failures.length,
        batchFull: rows.length === this.batchSize,
      } as const;
    });
  }

  private async loop(): Promise<void> {
    const { logger } = this.opts;
    while (this.running) {
      let delay = this.pollIntervalMs;
      try {
        const result = await this.runOnce();
        if (result.status === 'done') {
          this.state.totalPublished += result.published;
          if (result.published > 0) this.state.lastSuccessAt = new Date();
          if (result.published === 0 && result.failed > 0) {
            // Nothing got through: systemic (broker/channel) problem -> back off.
            this.recordFailure('every publish in the batch failed');
            delay = this.backoffDelay();
          } else {
            this.recordRecovery();
            // A full batch means there is probably more waiting: drain without sleeping.
            if (result.batchFull) delay = 0;
          }
        } else if (result.status === 'idle') {
          this.recordRecovery();
        }
      } catch (err) {
        // DB unavailable, transaction timeout, ... -> nothing was marked; rows stay pending.
        this.recordFailure(errorSummary(err));
        delay = this.backoffDelay();
        logger.warn({ error: this.state.lastError, retryInMs: delay }, 'outbox relay poll failed');
      }
      if (this.running && delay > 0) await this.sleep(delay);
    }
  }

  private recordFailure(error: string): void {
    this.state.consecutiveFailures += 1;
    this.state.lastError = error;
  }

  private recordRecovery(): void {
    if (this.state.consecutiveFailures > 0) {
      this.opts.logger.info({ afterFailures: this.state.consecutiveFailures }, 'outbox relay recovered');
    }
    this.state.consecutiveFailures = 0;
    this.state.lastError = undefined;
  }

  /** pollInterval * 2^(failures-1), capped. */
  backoffDelay(): number {
    const exp = Math.min(this.state.consecutiveFailures - 1, 16);
    return Math.min(this.pollIntervalMs * 2 ** Math.max(exp, 0), this.maxBackoffMs);
  }

  private sleep(ms: number): Promise<void> {
    if (this.wakeRequested) {
      this.wakeRequested = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      // Called by the timer or by kick(); always clears `wake` so no stale closure swallows a later kick.
      const finish = () => {
        clearTimeout(timer);
        this.wake = undefined;
        this.wakeRequested = false;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      this.wake = finish;
    });
  }
}
