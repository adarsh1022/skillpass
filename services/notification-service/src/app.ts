import type { ServiceName } from '@skillpass/contracts';
import { HttpError, createHttpApp, requireAuth, requireRole, type Logger, type ReadinessCheck } from '@skillpass/service-kit';
import { Router, type Express } from 'express';
import { z } from 'zod';
import type { Db } from './db';

export const SERVICE_NAME: ServiceName = 'notification-service';

export interface AppDeps {
  logger: Logger;
  readinessChecks: { postgres: ReadinessCheck; rabbitmq: ReadinessCheck };
  /** Reported in readiness but never take the API out of rotation (e.g. the outbox relay). */
  optionalReadinessChecks?: Record<string, ReadinessCheck>;
  /** Business endpoints. main.ts always provides them; health-only tests may omit them. */
  api?: { db: Db; jwtSecret: string };
}

/** Staff can trace any message end to end (T10): status, channel and every attempt. */
function notificationRouter({ db, jwtSecret }: { db: Db; jwtSecret: string }): Router {
  const r = Router();
  const guard = [requireAuth({ secret: jwtSecret }), requireRole('STATE_OFFICER', 'SYSTEM_ADMIN')];
  r.get('/api/v1/notifications', ...guard, async (req, res) => {
    const q = z
      .object({ status: z.enum(['PENDING', 'DELIVERED', 'FAILED']).optional(), sourceEventId: z.string().uuid().optional() })
      .parse(req.query);
    const items = await db.notification.findMany({
      where: { ...(q.status ? { status: q.status } : {}), ...(q.sourceEventId ? { sourceEventId: q.sourceEventId } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 200,
      omit: { variables: true },
    });
    res.json({ items });
  });
  r.get('/api/v1/notifications/:id', ...guard, async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) throw HttpError.notFound('Notification not found');
    const n = await db.notification.findUnique({ where: { id: id.data }, include: { attempts: { orderBy: { createdAt: 'asc' } } }, omit: { variables: true } });
    if (!n) throw HttpError.notFound('Notification not found');
    res.json(n);
  });
  return r;
}

export function createApp(deps: AppDeps): Express {
  return createHttpApp({
    service: SERVICE_NAME,
    logger: deps.logger,
    readinessChecks: deps.readinessChecks,
    ...(deps.optionalReadinessChecks ? { optionalReadinessChecks: deps.optionalReadinessChecks } : {}),
    routes: (app) => {
      if (deps.api) app.use(notificationRouter(deps.api));
    },
  });
}
