import type { Redis } from 'ioredis';

export interface RateDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

export interface RateLimiter {
  /** Charge `cost` units to `key` in the current one-minute window. */
  consume(key: string, cost: number, limitPerMinute: number): Promise<RateDecision>;
}

const WINDOW_S = 60;
const windowStart = (now: number) => Math.floor(now / 1000 / WINDOW_S) * WINDOW_S;

/** Per-instance fixed window. Used directly in tests and as the fallback when Redis is down. */
export class MemoryRateLimiter implements RateLimiter {
  private readonly counts = new Map<string, { window: number; used: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  async consume(key: string, cost: number, limit: number): Promise<RateDecision> {
    const now = this.now();
    const window = windowStart(now);
    const entry = this.counts.get(key);
    const used = entry && entry.window === window ? entry.used : 0;
    const resetSeconds = Math.max(window + WINDOW_S - Math.floor(now / 1000), 1);
    if (used + cost > limit) return { allowed: false, limit, remaining: limit - used, resetSeconds };
    this.counts.set(key, { window, used: used + cost });
    if (this.counts.size > 50_000) this.counts.clear(); // bound memory under abuse
    return { allowed: true, limit, remaining: limit - used - cost, resetSeconds };
  }
}

/**
 * Redis fixed window (ADR-008): shared across instances. If Redis fails, fall back to the
 * in-memory limiter: verification stays up (not fail-closed) and stays limited (not fail-open).
 * A request over the limit is not charged, so a throttled portal recovers next window.
 */
export class RedisRateLimiter implements RateLimiter {
  private readonly fallback = new MemoryRateLimiter();
  constructor(
    private readonly redis: Redis,
    private readonly onFallback: (err: unknown) => void,
  ) {}

  async consume(key: string, cost: number, limit: number): Promise<RateDecision> {
    const now = Date.now();
    const window = windowStart(now);
    const resetSeconds = Math.max(window + WINDOW_S - Math.floor(now / 1000), 1);
    const k = `rl:${key}:${window}`;
    try {
      const used = await this.redis.incrby(k, cost);
      if (used === cost) await this.redis.expire(k, WINDOW_S + 5);
      if (used > limit) {
        await this.redis.decrby(k, cost);
        return { allowed: false, limit, remaining: limit - (used - cost), resetSeconds };
      }
      return { allowed: true, limit, remaining: limit - used, resetSeconds };
    } catch (err) {
      this.onFallback(err);
      return this.fallback.consume(key, cost, limit);
    }
  }
}
