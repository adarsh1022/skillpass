import { HttpError, requireAuth, requireRole } from '@skillpass/service-kit';
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db';
import { listChangeRequests, requestCancellation, requestCorrection, reviewChangeRequest } from './changes';
import { codesMatch } from './core';
import { renderCertificatePdf, verifyUrl } from './pdf';

const uuid = (v: unknown, what = 'Certificate') => {
  const r = z.string().uuid().safeParse(v);
  if (!r.success) throw HttpError.notFound(`${what} not found`);
  return r.data;
};
const reasonBody = z.object({ reason: z.string().trim().min(3).max(1000) }).strict();

export function certificateRouter(deps: { db: Db; jwtSecret: string; publicVerifyBaseUrl: string }): Router {
  const { db } = deps;
  const r = Router();
  const auth = requireAuth({ secret: deps.jwtSecret });
  const staff = [auth, requireRole('SYSTEM_ADMIN', 'TRAINING_CENTER_ADMIN', 'DISTRICT_OFFICER', 'STATE_OFFICER')];

  // ---- staff reads. TC admins see only their own centre's certificates (N6).
  r.get('/api/v1/certificates', ...staff, async (req, res) => {
    const q = z.object({ batchId: z.string().uuid().optional(), status: z.enum(['ISSUED', 'REVOKED', 'SUPERSEDED']).optional() }).parse(req.query);
    const a = req.auth!;
    const items = await db.certificate.findMany({
      where: {
        ...(q.batchId ? { batchId: q.batchId } : {}),
        ...(q.status ? { status: q.status } : {}),
        ...(a.role === 'TRAINING_CENTER_ADMIN' ? { trainingCenterId: a.trainingCenterId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      omit: { verificationCode: true, recipientPhone: true },
    });
    res.json({ items });
  });

  r.get('/api/v1/certificates/:id', ...staff, async (req, res) => {
    const c = await db.certificate.findUnique({ where: { id: uuid(req.params.id) }, include: { replaces: true, replacedBy: true, changeRequests: true } });
    if (!c || (req.auth!.role === 'TRAINING_CENTER_ADMIN' && c.trainingCenterId !== req.auth!.trainingCenterId)) throw HttpError.notFound('Certificate not found');
    const auditTrail = await db.auditEvent.findMany({ where: { entityType: 'certificate', entityId: c.id }, orderBy: { id: 'asc' } });
    const { verificationCode, recipientPhone: _phone, ...rest } = c;
    res.json({
      ...rest,
      replaces: c.replaces ? { id: c.replaces.id, certificateNumber: c.replaces.certificateNumber, status: c.replaces.status } : null,
      replacedBy: c.replacedBy ? { id: c.replacedBy.id, certificateNumber: c.replacedBy.certificateNumber, status: c.replacedBy.status } : null,
      // The private link is what the candidate receives; staff may resend it.
      privateLink: verifyUrl(deps.publicVerifyBaseUrl, { certificateNumber: c.certificateNumber, verificationCode }),
      audit: auditTrail.map((x) => ({ ...x, id: x.id.toString() })),
    });
  });

  // ---- candidate download (F5): number + private code, no login. Wrong code = 404 (N6).
  r.get('/api/v1/public/certificates/:number/pdf', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : undefined;
    const c = await db.certificate.findUnique({ where: { certificateNumber: String(req.params.number) } });
    if (!c || !codesMatch(c.verificationCode, code)) throw HttpError.notFound('Certificate not found');
    const pdf = await renderCertificatePdf(c, deps.publicVerifyBaseUrl);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${c.certificateNumber}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  });

  // ---- candidate correction request (F5, M8)
  r.post('/api/v1/public/certificates/:number/correction-requests', async (req, res) => {
    const body = z
      .object({ code: z.string().min(16).max(64), holderName: z.string().trim().min(2).max(120), reason: z.string().trim().min(3).max(1000) })
      .strict()
      .parse(req.body);
    const created = await requestCorrection(db, String(req.params.number), body.code, body.holderName, body.reason);
    res.status(201).json({ id: created.id, status: created.status, type: created.type });
  });

  // ---- cancellation request by staff; review by the state office (F4, M7, maker-checker)
  r.post('/api/v1/certificates/:id/cancellation-requests', auth, requireRole('TRAINING_CENTER_ADMIN', 'DISTRICT_OFFICER', 'STATE_OFFICER'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body);
    res.status(201).json(await requestCancellation(db, req.auth!, uuid(req.params.id), reason));
  });
  r.get('/api/v1/change-requests', auth, requireRole('STATE_OFFICER', 'SYSTEM_ADMIN'), async (req, res) => {
    const status = z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional().parse(req.query.status);
    res.json({ items: await listChangeRequests(db, status) });
  });
  r.post('/api/v1/change-requests/:id/approve', auth, requireRole('STATE_OFFICER'), async (req, res) => {
    const body = z.object({ comment: z.string().trim().max(1000).optional() }).strict().parse(req.body ?? {});
    res.json(await reviewChangeRequest(db, req.auth!, uuid(req.params.id, 'Change request'), true, body.comment));
  });
  r.post('/api/v1/change-requests/:id/reject', auth, requireRole('STATE_OFFICER'), async (req, res) => {
    const body = z.object({ comment: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
    res.json(await reviewChangeRequest(db, req.auth!, uuid(req.params.id, 'Change request'), false, body.comment));
  });

  /**
   * Replay the certificate event log (M11, T4). outbox_events is never pruned in this service:
   * it is the record of everything that happened to certificates. Marking the certificate.*
   * events unpublished makes the outbox relay publish them again (publisher confirms, in order
   * of creation). Consumers that already processed them ignore them via their inbox; a consumer
   * that was reset (verification read model) rebuilds from them.
   */
  r.post('/api/v1/admin/event-log/replay', auth, requireRole('SYSTEM_ADMIN'), async (req, res) => {
    const count = await db.$executeRaw`
      UPDATE "outbox_events" SET "publishedAt" = NULL, "attempts" = 0, "lastError" = NULL
      WHERE "eventType" LIKE 'certificate.%' AND "publishedAt" IS NOT NULL`;
    const total = await db.outboxEvent.count({ where: { eventType: { startsWith: 'certificate.' } } });
    req.log.warn({ requeued: count, total }, 'certificate event log queued for replay');
    res.json({ requeued: count, totalCertificateEvents: total });
  });

  return r;
}
