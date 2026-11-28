import { Router } from 'express';
import { errorSummary } from './error-summary';

/** Resolve = dependency healthy. Reject/throw = unhealthy (the message is reported). */
export type ReadinessCheck = () => Promise<unknown>;

export interface HealthOptions {
  service: string;
  /** Critical dependencies: any one down -> 503 `not_ready`. */
  checks: Record<string, ReadinessCheck>;
  /**
   * Non-critical dependencies: reported, but a failure only makes the service `degraded`
   * (still 200). For dependencies the service has a documented fallback for, e.g.
   * verification-service's Redis (ADR-008), or background work such as the outbox relay
   * that must not take the API out of rotation.
   */
  optionalChecks?: Record<string, ReadinessCheck>;
  timeoutMs?: number;
}

interface CheckResult {
  status: 'up' | 'down';
  latencyMs: number;
  error?: string;
  critical?: false;
}

async function runCheck(check: ReadinessCheck, timeoutMs: number): Promise<CheckResult> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    return { status: 'up', latencyMs: Date.now() - started };
  } catch (err) {
    return { status: 'down', latencyMs: Date.now() - started, error: errorSummary(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET /health/live  - process is up and serving HTTP (use for restart decisions).
 * GET /health/ready - every dependency answered within the timeout (use for routing traffic).
 * They are separate on purpose: a broker outage must NOT get a service restarted.
 */
export function healthRouter({ service, checks, optionalChecks = {}, timeoutMs = 2_000 }: HealthOptions): Router {
  const router = Router();
  const startedAt = Date.now();

  router.get('/health/live', (_req, res) => {
    res.json({ status: 'ok', service, uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) });
  });

  router.get('/health/ready', async (_req, res) => {
    const names = Object.keys(checks);
    const optionalNames = Object.keys(optionalChecks).filter((n) => !(n in checks));
    const [results, optionalResults] = await Promise.all([
      Promise.all(names.map((n) => runCheck(checks[n]!, timeoutMs))),
      Promise.all(optionalNames.map((n) => runCheck(optionalChecks[n]!, timeoutMs))),
    ]);
    const report = Object.fromEntries([
      ...names.map((n, i) => [n, results[i]]),
      ...optionalNames.map((n, i) => [n, { ...optionalResults[i]!, critical: false }]),
    ]);
    const ready = results.every((r) => r.status === 'up');
    const degraded = optionalResults.some((r) => r.status === 'down');
    const status = !ready ? 'not_ready' : degraded ? 'degraded' : 'ready';
    res.status(ready ? 200 : 503).json({ status, service, checks: report });
  });

  return router;
}
