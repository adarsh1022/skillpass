import { describe, expect, it } from 'vitest';
import { errorSummary } from '../src';

describe('errorSummary', () => {
  it('unwraps the empty-message AggregateError Node 20 throws for dual-stack connects', () => {
    const inner = (addr: string) =>
      Object.assign(new Error(`connect ECONNREFUSED ${addr}`), { code: 'ECONNREFUSED' });
    const agg = new AggregateError([inner('::1:5672'), inner('127.0.0.1:5672')], '');
    expect(agg.message).toBe('');
    expect(errorSummary(agg)).toBe('connect ECONNREFUSED ::1:5672; connect ECONNREFUSED 127.0.0.1:5672');
  });

  it('falls back to the error code, then the name', () => {
    expect(errorSummary(Object.assign(new Error(''), { code: 'ECONNRESET' }))).toBe('ECONNRESET');
    expect(errorSummary(new TypeError(''))).toBe('TypeError');
  });

  it('handles non-errors', () => {
    expect(errorSummary('boom')).toBe('boom');
  });
});
