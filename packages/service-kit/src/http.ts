import { randomUUID } from 'node:crypto';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import type { Logger } from 'pino';
import { ZodError } from 'zod';
import { runWithCorrelation } from './correlation';
import { errorSummary } from './error-summary';
import { HttpError } from './errors';
import { healthRouter, type ReadinessCheck } from './health';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Inbound X-Request-Id (if well-formed) or a new UUID. Propagated as event correlationId. */
      requestId: string;
      log: Logger;
    }
  }
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function requestContext(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const inbound = req.header('x-request-id');
    req.requestId = inbound && REQUEST_ID_PATTERN.test(inbound) ? inbound : randomUUID();
    req.log = logger.child({ requestId: req.requestId });
    res.setHeader('X-Request-Id', req.requestId);

    const started = process.hrtime.bigint();
    res.on('finish', () => {
      // Path only: query strings can carry verification codes.
      const path = req.originalUrl.split('?')[0];
      const entry = {
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
      };
      if (path?.startsWith('/health/')) req.log.debug(entry, 'request');
      else req.log.info(entry, 'request');
    });
    next();
  };
}

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(HttpError.notFound(`No route for ${req.method} ${req.path}`));
};

/**
 * `instanceof ZodError` alone is not enough: zod ships CJS and ESM builds, and a service whose
 * code loads one build while this package loads the other gets two distinct ZodError classes
 * (the dual-package hazard; it happens under Vitest). Fall back to the error's shape.
 */
function isZodError(err: unknown): err is ZodError {
  if (err instanceof ZodError) return true;
  const e = err as { name?: unknown; issues?: unknown } | null;
  return !!e && typeof e === 'object' && e.name === 'ZodError' && Array.isArray(e.issues);
}

/** Prisma codes meaning "the database is unreachable / overloaded right now" (retryable). */
const DB_UNAVAILABLE_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024']);

/**
 * Duck-typed so service-kit needs no Prisma import: a dependency outage is a 503 (clients and
 * load balancers may retry), not a 500 (a bug).
 */
export function isDependencyUnavailable(err: unknown): boolean {
  const e = err as { name?: unknown; code?: unknown; errorCode?: unknown } | null;
  if (!e || typeof e !== 'object') return false;
  if (e.name === 'PrismaClientInitializationError') return true;
  return DB_UNAVAILABLE_CODES.has(String(e.code)) || DB_UNAVAILABLE_CODES.has(String(e.errorCode));
}

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);
    const requestId = req.requestId;
    const send = (status: number, code: string, message: string, details?: unknown) =>
      res.status(status).json({ error: { code, message, ...(details !== undefined ? { details } : {}), requestId } });

    if (err instanceof HttpError) return send(err.status, err.code, err.message, err.details);
    if (isZodError(err)) {
      return send(
        400,
        'VALIDATION_FAILED',
        'Request validation failed',
        err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    // body-parser errors carry `type` and `status`
    if (err?.type === 'entity.parse.failed') return send(400, 'INVALID_JSON', 'Malformed JSON body');
    if (err?.type === 'entity.too.large') return send(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');

    if (isDependencyUnavailable(err)) {
      (req.log ?? logger).warn({ error: errorSummary(err).trim().split('\n').pop() }, 'dependency unavailable');
      res.setHeader('Retry-After', '5');
      return send(503, 'SERVICE_UNAVAILABLE', 'A required dependency is temporarily unavailable; retry shortly');
    }

    (req.log ?? logger).error({ err }, 'unhandled error');
    return send(500, 'INTERNAL_ERROR', 'Internal server error');
  };
}

/**
 * Enters the correlation context for the rest of the request. Mounted AFTER the body parser on
 * purpose: body-parser resumes the chain from a stream 'end' callback, which runs outside any
 * AsyncLocalStorage context entered before it.
 */
export const correlationContext: RequestHandler = (req, _res, next) => {
  runWithCorrelation({ correlationId: req.requestId }, () => next());
};

export interface HttpAppOptions {
  service: string;
  logger: Logger;
  readinessChecks: Record<string, ReadinessCheck>;
  /** Reported in /health/ready but only "degrade" the service (still 200). See HealthOptions. */
  optionalReadinessChecks?: Record<string, ReadinessCheck>;
  /** Mount the service's API routers here. */
  routes?: (app: Express) => void;
  jsonLimit?: string;
  /** Needed behind a proxy so req.ip is the client IP (used for public rate limiting). */
  trustProxy?: boolean | number | string;
}

/** Standard app: request context -> JSON body -> correlation -> health -> routes -> 404 -> errors. */
export function createHttpApp(opts: HttpAppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  if (opts.trustProxy !== undefined) app.set('trust proxy', opts.trustProxy);
  app.use(requestContext(opts.logger));
  app.use(express.json({ limit: opts.jsonLimit ?? '1mb' }));
  app.use(correlationContext);
  app.use(
    healthRouter({
      service: opts.service,
      checks: opts.readinessChecks,
      ...(opts.optionalReadinessChecks ? { optionalChecks: opts.optionalReadinessChecks } : {}),
    }),
  );
  opts.routes?.(app);
  app.use(notFoundHandler);
  app.use(errorHandler(opts.logger));
  return app;
}
