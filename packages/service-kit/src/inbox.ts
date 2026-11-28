import type { EventEnvelope } from '@skillpass/contracts';
import type { SqlClient, TransactionalClient, TransactionOptions } from './sql';
import type { EventHandler, EventHandlerContext } from './consumer';

/**
 * Inbox claim (ADR-005). Inserts `(consumer, eventId)` into `processed_events` using the
 * caller's transaction. Returns true if this transaction now owns the event, false if it was
 * already processed.
 *
 * `ON CONFLICT DO NOTHING` (not "insert and catch P2002") matters: in Postgres a unique
 * violation aborts the whole transaction, so catching it would leave the transaction unusable.
 *
 * Concurrency: if two deliveries of the same event run at once, the second INSERT blocks on
 * the first transaction's uncommitted row. If the first commits, the second gets 0 rows (a
 * duplicate). If the first rolls back, the second claims it and processes the event.
 */
export async function claimEvent(
  tx: SqlClient,
  consumer: string,
  event: Pick<EventEnvelope, 'eventId' | 'eventType'>,
): Promise<boolean> {
  const inserted = await tx.$executeRawUnsafe(
    `INSERT INTO "processed_events" ("consumer", "eventId", "eventType")
     VALUES ($1, $2::uuid, $3)
     ON CONFLICT ("consumer", "eventId") DO NOTHING`,
    consumer,
    event.eventId,
    event.eventType,
  );
  return inserted === 1;
}

export type IdempotentOutcome = 'processed' | 'duplicate';

/**
 * Run `fn` exactly once per (consumer, eventId): claim + side effects in ONE transaction. If `fn`
 * throws, the claim rolls back with everything else, so a retry processes the event again.
 */
export async function processOnce<Tx extends SqlClient>(
  db: TransactionalClient<Tx>,
  consumer: string,
  event: EventEnvelope,
  fn: (tx: Tx) => Promise<void>,
  options?: TransactionOptions,
): Promise<IdempotentOutcome> {
  return db.$transaction(async (tx) => {
    if (!(await claimEvent(tx, consumer, event))) return 'duplicate' as const;
    await fn(tx);
    return 'processed' as const;
  }, options);
}

export interface IdempotentHandlerOptions<Tx extends SqlClient> {
  db: TransactionalClient<Tx>;
  /** Inbox namespace. Use the queue name, e.g. `certificate-service.issuance`. */
  consumer: string;
  /** Business logic. Runs inside the inbox transaction; use `tx` for every write. */
  handle: (event: EventEnvelope, tx: Tx, ctx: EventHandlerContext) => Promise<void>;
  transactionOptions?: TransactionOptions;
}

/**
 * Wraps business logic into an `EventHandler` for `startConsumer`. Duplicates are logged and
 * acked without running `handle`. The message is acked only after the transaction commits,
 * because `startConsumer` acks only after the returned promise resolves.
 */
export function idempotentHandler<Tx extends SqlClient>(opts: IdempotentHandlerOptions<Tx>): EventHandler {
  return async (event, ctx) => {
    const outcome = await processOnce(
      opts.db,
      opts.consumer,
      event,
      (tx) => opts.handle(event, tx, ctx),
      opts.transactionOptions,
    );
    if (outcome === 'duplicate') ctx.logger.info('duplicate event ignored (already processed)');
  };
}
