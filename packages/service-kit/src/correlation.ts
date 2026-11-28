import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The causal context of the work currently running: an HTTP request or an event being consumed.
 * Kept in AsyncLocalStorage so that code deep inside a handler (e.g. `enqueueEvent`) can stamp
 * outgoing events with the right `correlationId` / `causationId` without threading them
 * through every function signature (ADR-019).
 */
export interface CorrelationContext {
  /** Originating X-Request-Id; copied unchanged onto every downstream event. */
  correlationId: string;
  /** eventId of the event being handled, if this work was caused by an event. */
  causationId?: string;
}

const storage = new AsyncLocalStorage<CorrelationContext>();

export function runWithCorrelation<T>(ctx: CorrelationContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function currentCorrelation(): CorrelationContext | undefined {
  return storage.getStore();
}
