import type { EventEnvelope } from '@skillpass/contracts';
import type { EventPublisher, OutboxStore, PendingOutboxRow } from '../../src';

interface Row {
  id: string;
  envelope: unknown;
  attempts: number;
  publishedAt?: Date;
  lastError?: string;
  seq: number;
}

interface MemTx {
  published: string[];
  failed: Array<[string, string]>;
}

/**
 * In-memory OutboxStore with the same semantics as the SQL store: rows selected for a batch are
 * locked (SKIP LOCKED: concurrent batches don't see them), and mark* calls only take effect if
 * the batch function resolves AND the commit succeeds.
 */
export class MemoryOutboxStore implements OutboxStore<MemTx> {
  rows = new Map<string, Row>();
  private locked = new Set<string>();
  private seq = 0;
  /** Simulate the process dying / DB failing after publishing but before COMMIT. */
  failNextCommit: Error | undefined;
  failNextSelect: Error | undefined;

  add(envelope: EventEnvelope | unknown, id = (envelope as EventEnvelope).eventId): void {
    this.rows.set(id, { id, envelope, attempts: 0, seq: this.seq++ });
  }

  row(id: string): Row {
    const r = this.rows.get(id);
    if (!r) throw new Error(`no row ${id}`);
    return r;
  }

  pending(): Row[] {
    return [...this.rows.values()].filter((r) => !r.publishedAt);
  }

  async withPendingBatch<R>(limit: number, fn: (rows: PendingOutboxRow[], tx: MemTx) => Promise<R>): Promise<R> {
    if (this.failNextSelect) {
      const err = this.failNextSelect;
      this.failNextSelect = undefined;
      throw err;
    }
    const batch = this.pending()
      .filter((r) => !this.locked.has(r.id))
      .sort((a, b) => a.attempts - b.attempts || a.seq - b.seq)
      .slice(0, limit);
    batch.forEach((r) => this.locked.add(r.id));
    const tx: MemTx = { published: [], failed: [] };
    try {
      const result = await fn(
        batch.map((r) => ({ id: r.id, envelope: structuredClone(r.envelope), attempts: r.attempts })),
        tx,
      );
      if (this.failNextCommit) {
        const err = this.failNextCommit;
        this.failNextCommit = undefined;
        throw err; // rollback: nothing below is applied
      }
      for (const id of tx.published) {
        const r = this.row(id);
        r.publishedAt = new Date();
        r.attempts += 1;
        delete r.lastError;
      }
      for (const [id, error] of tx.failed) {
        const r = this.row(id);
        r.attempts += 1;
        r.lastError = error;
      }
      return result;
    } finally {
      batch.forEach((r) => this.locked.delete(r.id));
    }
  }

  async markPublished(tx: MemTx, ids: string[]): Promise<void> {
    tx.published.push(...ids);
  }

  async markFailed(tx: MemTx, id: string, error: string): Promise<void> {
    tx.failed.push([id, error]);
  }
}

/** Publisher whose readiness and per-message confirm outcome are controlled by the test. */
export class FakePublisher implements EventPublisher {
  ready = true;
  /** Everything the "broker" accepted (confirmed). */
  delivered: EventEnvelope[] = [];
  attempts = 0;
  outcome: (e: EventEnvelope) => 'ack' | Error | Promise<'ack' | Error> = () => 'ack';

  isReady(): boolean {
    return this.ready;
  }

  async publish(envelope: EventEnvelope): Promise<void> {
    this.attempts += 1;
    const result = await this.outcome(envelope);
    if (result instanceof Error) throw result;
    this.delivered.push(envelope);
  }

  deliveredIds(): string[] {
    return this.delivered.map((e) => e.eventId);
  }
}
