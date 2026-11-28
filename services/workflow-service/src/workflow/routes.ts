import { HttpError, requireAuth, requireRole } from '@skillpass/service-kit';
import express, { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db';
import { ruleSetRulesSchema } from '../domain/eligibility';
import { CSV_TYPES, XLSX_TYPE, parseCandidateSpreadsheet } from '../domain/spreadsheet';
import * as svc from './service';

const uuidParam = (v: unknown): string => {
  const r = z.string().uuid().safeParse(v);
  if (!r.success) throw HttpError.notFound('Batch not found');
  return r.data;
};
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD');

const createCourseBody = z.object({ code: z.string().regex(/^[A-Z0-9-]{2,32}$/, 'uppercase letters, digits, -'), name: z.string().trim().min(2).max(120) }).strict();
const createBatchBody = z
  .object({
    code: z.string().regex(/^[A-Za-z0-9-]{3,40}$/),
    courseCode: z.string().min(1),
    startDate: isoDate,
    endDate: isoDate,
    requiredDistrictApprovals: z.number().int().min(2).max(5).optional(),
  })
  .strict()
  .refine((b) => b.endDate >= b.startDate, { message: 'endDate must not be before startDate', path: ['endDate'] });
const decisionBody = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT', 'RETURN']),
    reason: z.string().trim().min(3).max(1000).optional(),
    /** Act in the quorum slot of an absent officer who handed their queue to the caller. */
    onBehalfOf: z.string().uuid().optional(),
  })
  .strict()
  .refine((b) => b.decision === 'APPROVE' || !!b.reason, { message: 'A reason is required to reject or send back', path: ['reason'] });

export function workflowRouter(deps: { db: Db; jwtSecret: string }): Router {
  const { db } = deps;
  const r = Router();
  const auth = requireAuth({ secret: deps.jwtSecret });
  const staff = [auth, requireRole('SYSTEM_ADMIN', 'TRAINING_CENTER_ADMIN', 'DISTRICT_OFFICER', 'STATE_OFFICER', 'QUALITY_OFFICER')];

  // ---- courses & versioned rules (state office sets rules: F4)
  r.get('/api/v1/courses', ...staff, async (_req, res) => {
    res.json({ items: await svc.listCourses(db) });
  });
  r.post('/api/v1/courses', auth, requireRole('STATE_OFFICER', 'SYSTEM_ADMIN'), async (req, res) => {
    res.status(201).json(await svc.createCourse(db, req.auth!, createCourseBody.parse(req.body)));
  });
  r.get('/api/v1/courses/:code/rule-sets', ...staff, async (req, res) => {
    res.json({ items: await svc.listRuleSets(db, String(req.params.code)) });
  });
  r.post('/api/v1/courses/:code/rule-sets', auth, requireRole('STATE_OFFICER'), async (req, res) => {
    const rules = ruleSetRulesSchema.parse(req.body?.rules ?? req.body);
    res.status(201).json(await svc.publishRuleSet(db, req.auth!, String(req.params.code), rules));
  });

  // ---- batches (F1)
  r.post('/api/v1/batches', auth, requireRole('TRAINING_CENTER_ADMIN'), async (req, res) => {
    res.status(201).json(await svc.createBatch(db, req.auth!, createBatchBody.parse(req.body)));
  });
  r.get('/api/v1/batches', ...staff, async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : undefined;
    if (status && !['DRAFT', 'SUBMITTED', 'QUALITY_REVIEW', 'DISTRICT_APPROVED', 'STATE_APPROVED', 'RETURNED', 'REJECTED'].includes(status)) {
      throw HttpError.badRequest('Unknown status filter');
    }
    res.json({ items: await svc.listBatches(db, req.auth!, status) });
  });
  // Overdue stages (M9). Declared before /batches/:id.
  r.get('/api/v1/batches/stuck', auth, requireRole('STATE_OFFICER', 'SYSTEM_ADMIN'), async (_req, res) => {
    res.json({ items: await svc.listStuck(db) });
  });
  r.get('/api/v1/batches/:id', ...staff, async (req, res) => {
    res.json(await svc.getBatch(db, req.auth!, uuidParam(req.params.id)));
  });

  /**
   * Upload the spreadsheet as the raw request body:
   *   Content-Type: text/csv  or  application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
   * 422 with every row error and NOTHING saved, or 200 with the saved count (moment M1).
   */
  r.put(
    '/api/v1/batches/:id/candidates',
    auth,
    requireRole('TRAINING_CENTER_ADMIN'),
    express.raw({ type: [...CSV_TYPES, XLSX_TYPE], limit: '5mb' }),
    async (req, res) => {
      const batchId = uuidParam(req.params.id);
      const contentType = (req.header('content-type') ?? '').toLowerCase();
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', `Send the spreadsheet as the request body with Content-Type text/csv or ${XLSX_TYPE}`);
      }
      const parsed = await parseCandidateSpreadsheet(req.body, contentType);
      if (!parsed.ok) {
        req.log.info({ batchId, errors: parsed.errors.length }, 'spreadsheet rejected');
        throw new HttpError(422, 'SPREADSHEET_INVALID', `The spreadsheet has ${parsed.errors.length} problem(s); nothing was saved`, parsed.errors);
      }
      const fileName = req.header('x-file-name') ?? null;
      res.json(await svc.replaceCandidates(db, req.auth!, batchId, parsed.candidates, fileName));
    },
  );
  r.get('/api/v1/batches/:id/eligibility', ...staff, async (req, res) => {
    res.json(await svc.eligibility(db, req.auth!, uuidParam(req.params.id)));
  });
  r.post('/api/v1/batches/:id/submit', auth, requireRole('TRAINING_CENTER_ADMIN'), async (req, res) => {
    res.json(await svc.submitBatch(db, req.auth!, uuidParam(req.params.id)));
  });

  // ---- officer decisions (F2, F4)
  r.post('/api/v1/batches/:id/decisions', auth, requireRole('DISTRICT_OFFICER', 'QUALITY_OFFICER', 'STATE_OFFICER'), async (req, res) => {
    const body = decisionBody.parse(req.body);
    res.json(await svc.decide(db, req.auth!, uuidParam(req.params.id), body.decision, body.reason, body.onBehalfOf));
  });
  r.get('/api/v1/queue', ...staff, async (req, res) => {
    res.json({ items: await svc.myQueue(db, req.auth!) });
  });

  // ---- hand-overs (F2, M9, N1)
  const delegationBody = z.object({ toEmail: z.string().email(), endsAt: z.string().datetime({ offset: true }), reason: z.string().trim().min(3).max(500) }).strict();
  r.post('/api/v1/delegations', auth, requireRole('DISTRICT_OFFICER'), async (req, res) => {
    res.status(201).json(await svc.createDelegation(db, req.auth!, delegationBody.parse(req.body)));
  });
  r.get('/api/v1/delegations', auth, requireRole('DISTRICT_OFFICER'), async (req, res) => {
    res.json(await svc.listDelegations(db, req.auth!));
  });
  r.post('/api/v1/delegations/:id/revoke', auth, requireRole('DISTRICT_OFFICER'), async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) throw HttpError.notFound('Hand-over not found');
    res.json(await svc.revokeDelegation(db, req.auth!, id.data));
  });

  // ---- audit (N7)
  r.get('/api/v1/audit', auth, requireRole('STATE_OFFICER', 'SYSTEM_ADMIN'), async (req, res) => {
    const q = z.object({ entityType: z.string().min(1), entityId: z.string().min(1) }).parse(req.query);
    res.json({ items: await svc.listAudit(db, q.entityType, q.entityId) });
  });

  return r;
}
