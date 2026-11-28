import type { SqlClient, TransactionalClient } from '../../src';

/**
 * Transaction-aware fake of the tables the inbox touches. Writes made inside `$transaction`
 * are staged and only become visible on commit; a throw discards them (rollback). This is what
 * lets unit tests prove "the claim rolls back with the side effects".
 */
export class FakeInboxDb implements TransactionalClient<FakeTx> {
  processed = new Set<string>();
  sideEffects: string[] = [];
  statements: Array<{ sql: string; values: unknown[] }> = [];
  commits = 0;
  rollbacks = 0;
  /** Make the next $transaction fail before running fn (DB unavailable). */
  failNextTransaction: Error | undefined;

  async $transaction<R>(fn: (tx: FakeTx) => Promise<R>): Promise<R> {
    if (this.failNextTransaction) {
      const err = this.failNextTransaction;
      this.failNextTransaction = undefined;
      throw err;
    }
    const tx = new FakeTx(this);
    try {
      const result = await fn(tx);
      tx.stagedProcessed.forEach((k) => this.processed.add(k));
      this.sideEffects.push(...tx.stagedEffects);
      this.commits += 1;
      return result;
    } catch (err) {
      this.rollbacks += 1;
      throw err;
    }
  }
}

export class FakeTx implements SqlClient {
  stagedProcessed = new Set<string>();
  stagedEffects: string[] = [];
  constructor(private readonly db: FakeInboxDb) {}

  async $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number> {
    this.db.statements.push({ sql, values });
    if (sql.includes('INSERT INTO "processed_events"')) {
      const key = `${String(values[0])}:${String(values[1])}`;
      if (this.db.processed.has(key) || this.stagedProcessed.has(key)) return 0;
      this.stagedProcessed.add(key);
      return 1;
    }
    throw new Error(`FakeTx: unexpected statement ${sql}`);
  }

  async $queryRawUnsafe<T>(): Promise<T> {
    throw new Error('FakeTx: no queries expected');
  }

  /** A business write, e.g. "insert certificate". */
  effect(name: string): void {
    this.stagedEffects.push(name);
  }
}
