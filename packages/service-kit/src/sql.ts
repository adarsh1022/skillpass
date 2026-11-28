/**
 * The minimal database surface the platform plumbing needs. Each service passes its own
 * generated PrismaClient (or interactive-transaction client), which satisfies these interfaces
 * structurally. service-kit therefore never imports a service's schema or a DB driver (ADR-002):
 * it only touches the two tables every service shares by convention, `outbox_events` and
 * `processed_events`.
 *
 * All statements use positional parameters ($1, $2, ...). Values are never interpolated.
 */
export interface SqlClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): PromiseLike<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): PromiseLike<number>;
}

export interface TransactionOptions {
  /** Max time to wait for a connection from the pool (Prisma default 2 s). */
  maxWait?: number;
  /** Max time the interactive transaction may run before it is rolled back (Prisma default 5 s). */
  timeout?: number;
}

/** A client that can open an interactive transaction whose client is `Tx`. */
export interface TransactionalClient<Tx extends SqlClient = SqlClient> {
  $transaction<R>(fn: (tx: Tx) => Promise<R>, options?: TransactionOptions): Promise<R>;
}
