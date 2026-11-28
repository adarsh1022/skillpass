import { EventTypes } from '@skillpass/contracts';
import { HttpError, currentCorrelation, enqueueEvent, type AccessTokenClaims } from '@skillpass/service-kit';
import { Prisma } from '../../generated/prisma';
import type { Db } from '../db';
import { evaluateCandidate, explain, ruleSetRulesSchema, type RuleSetRules } from '../domain/eligibility';
import type { CandidateRow } from '../domain/spreadsheet';

type Tx = Prisma.TransactionClient;
type Auth = AccessTokenClaims;

const TX_OPTS = { timeout: 30_000, maxWait: 10_000 } as const;

// ---------------------------------------------------------------- audit (N7)

/** Every state change writes an append-only audit row in the SAME transaction (ADR-017). */
async function audit(
  tx: Tx,
  auth: Auth | null,
  action: string,
  entityType: string,
  entityId: string,
  data: Record<string, unknown>,
): Promise<void> {
  await tx.auditEvent.create({
    data: {
      actorId: auth?.sub ?? null,
      actorRole: auth?.role ?? null,
      action,
      entityType,
      entityId,
      correlationId: currentCorrelation()?.correlationId ?? null,
      data: data as Prisma.InputJsonValue,
    },
  });
}

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

// ---------------------------------------------------------------- courses & versioned rules (F4, M2, T5)

export async function listCourses(db: Db) {
  const courses = await db.course.findMany({
    orderBy: { code: 'asc' },
    include: { ruleSets: { where: { status: 'ACTIVE' }, take: 1 } },
  });
  return courses.map((c) => ({ code: c.code, name: c.name, activeRuleSet: c.ruleSets[0] ?? null }));
}

export async function createCourse(db: Db, auth: Auth, input: { code: string; name: string }) {
  return db.$transaction(async (tx) => {
    try {
      const course = await tx.course.create({ data: input });
      await audit(tx, auth, 'course.created', 'course', course.code, input);
      return course;
    } catch (err) {
      if (isUniqueViolation(err)) throw HttpError.conflict(`Course ${input.code} already exists`);
      throw err;
    }
  }, TX_OPTS);
}

/**
 * The state office changes a course's rules by publishing a NEW version: the previous ACTIVE
 * version is retired and the new one activated in one transaction. Old versions are never
 * edited (DB trigger), so batches judged under them stay reproducible (moment M2).
 */
export async function publishRuleSet(db: Db, auth: Auth, courseCode: string, rules: RuleSetRules) {
  const parsed = ruleSetRulesSchema.parse(rules);
  return db.$transaction(async (tx) => {
    const course = await tx.course.findUnique({ where: { code: courseCode } });
    if (!course) throw HttpError.notFound(`Course ${courseCode} not found`);
    // Serialise concurrent publishes for one course.
    await tx.$queryRaw`SELECT code FROM courses WHERE code = ${courseCode} FOR UPDATE`;
    const latest = await tx.courseRuleSet.findFirst({ where: { courseCode }, orderBy: { version: 'desc' } });
    const previous = await tx.courseRuleSet.findFirst({ where: { courseCode, status: 'ACTIVE' } });
    const now = new Date();
    if (previous) {
      await tx.courseRuleSet.update({ where: { id: previous.id }, data: { status: 'RETIRED', retiredAt: now } });
    }
    const created = await tx.courseRuleSet.create({
      data: {
        courseCode,
        version: (latest?.version ?? 0) + 1,
        status: 'ACTIVE',
        rules: parsed,
        createdById: auth.sub,
        activatedAt: now,
      },
    });
    await audit(tx, auth, 'rule_set.activated', 'course', courseCode, {
      ruleSetId: created.id,
      version: created.version,
      rules: parsed,
      retiredVersion: previous?.version ?? null,
    });
    return created;
  }, TX_OPTS);
}

export async function listRuleSets(db: Db, courseCode: string) {
  return db.courseRuleSet.findMany({ where: { courseCode }, orderBy: { version: 'desc' } });
}

// ---------------------------------------------------------------- batches: access & scope (N1, N6)

const batchInclude = { trainingCenter: true, course: true, ruleSet: true } as const;
type BatchWithRefs = Prisma.BatchGetPayload<{ include: typeof batchInclude }>;

/** Out-of-scope batches are reported as 404, so callers can't probe which batches exist. */
function assertCanSee(auth: Auth, batch: BatchWithRefs): void {
  const ok =
    auth.role === 'STATE_OFFICER' ||
    auth.role === 'SYSTEM_ADMIN' ||
    (auth.role === 'TRAINING_CENTER_ADMIN' && batch.trainingCenterId === auth.trainingCenterId) ||
    (auth.role === 'DISTRICT_OFFICER' && batch.trainingCenter.districtCode === auth.districtCode);
  if (!ok) throw HttpError.notFound('Batch not found');
}

/** Locks the batch row for the rest of the transaction: all transitions of one batch serialise. */
async function lockBatch(tx: Tx, auth: Auth, batchId: string): Promise<BatchWithRefs> {
  await tx.$queryRaw`SELECT id FROM batches WHERE id = ${batchId}::uuid FOR UPDATE`;
  const batch = await tx.batch.findUnique({ where: { id: batchId }, include: batchInclude });
  if (!batch) throw HttpError.notFound('Batch not found');
  assertCanSee(auth, batch);
  return batch;
}

function assertOwnCentre(auth: Auth, batch: BatchWithRefs): void {
  if (auth.role !== 'TRAINING_CENTER_ADMIN' || batch.trainingCenterId !== auth.trainingCenterId) {
    throw HttpError.forbidden('Only the batch’s own training centre can do this');
  }
}

const EDITABLE = ['DRAFT', 'RETURNED'] as const;
const isEditable = (s: string) => (EDITABLE as readonly string[]).includes(s);
/** Round the centre is currently editing (next submission). */
const editingRound = (b: { submissionRound: number }) => b.submissionRound + 1;

// ---------------------------------------------------------------- centre actions (F1)

export interface CreateBatchInput {
  code: string;
  courseCode: string;
  startDate: string;
  endDate: string;
  requiredDistrictApprovals?: number;
}

export async function createBatch(db: Db, auth: Auth, input: CreateBatchInput) {
  if (auth.role !== 'TRAINING_CENTER_ADMIN' || !auth.trainingCenterId) {
    throw HttpError.forbidden('Only training centre admins create batches');
  }
  const centreId = auth.trainingCenterId;
  return db.$transaction(async (tx) => {
    const course = await tx.course.findUnique({ where: { code: input.courseCode } });
    if (!course) throw HttpError.badRequest(`Unknown course ${input.courseCode}`);
    try {
      const batch = await tx.batch.create({
        data: {
          code: input.code,
          courseCode: input.courseCode,
          trainingCenterId: centreId,
          startDate: new Date(`${input.startDate}T00:00:00Z`),
          endDate: new Date(`${input.endDate}T00:00:00Z`),
          requiredDistrictApprovals: input.requiredDistrictApprovals ?? 2,
          createdById: auth.sub,
        },
      });
      await audit(tx, auth, 'batch.created', 'batch', batch.id, { code: batch.code, courseCode: batch.courseCode });
      return batch;
    } catch (err) {
      if (isUniqueViolation(err)) throw HttpError.conflict(`Batch code ${input.code} already exists`);
      throw err;
    }
  }, TX_OPTS);
}

/**
 * Replace the candidates of the round being edited. All-or-nothing: the caller has already
 * validated the WHOLE file; this writes every row in one transaction (moment M1).
 */
export async function replaceCandidates(db: Db, auth: Auth, batchId: string, rows: CandidateRow[], fileName: string | null) {
  return db.$transaction(async (tx) => {
    const batch = await lockBatch(tx, auth, batchId);
    assertOwnCentre(auth, batch);
    if (!isEditable(batch.status)) throw HttpError.conflict(`Batch is ${batch.status}; candidates can only be changed while DRAFT or RETURNED`);
    const round = editingRound(batch);
    await tx.candidate.deleteMany({ where: { batchId, round } });
    await tx.candidate.createMany({
      data: rows.map((r) => ({
        batchId,
        round,
        enrollmentNo: r.enrollmentNo,
        fullName: r.fullName,
        phone: r.phone,
        attendancePct: new Prisma.Decimal(r.attendancePct),
        assessmentScore: new Prisma.Decimal(r.assessmentScore),
        practicalPassed: r.practicalPassed,
        dateOfBirth: r.dateOfBirth ? new Date(`${r.dateOfBirth}T00:00:00Z`) : null,
      })),
    });
    await audit(tx, auth, 'batch.candidates_uploaded', 'batch', batchId, { round, count: rows.length, fileName });
    return { batchId, round, count: rows.length };
  }, TX_OPTS);
}

const toFacts = (c: { attendancePct: Prisma.Decimal; assessmentScore: Prisma.Decimal; practicalPassed: boolean }) => ({
  attendancePct: Number(c.attendancePct),
  assessmentScore: Number(c.assessmentScore),
  practicalPassed: c.practicalPassed,
});

/**
 * "See who qualifies and why". While editing: evaluated live against the course's ACTIVE rules.
 * After submission: the stored evaluations under the PINNED rule version.
 */
export async function eligibility(db: Db, auth: Auth, batchId: string) {
  const batch = await db.batch.findUnique({ where: { id: batchId }, include: batchInclude });
  if (!batch) throw HttpError.notFound('Batch not found');
  assertCanSee(auth, batch);

  if (isEditable(batch.status)) {
    const ruleSet = await db.courseRuleSet.findFirst({ where: { courseCode: batch.courseCode, status: 'ACTIVE' } });
    const candidates = await db.candidate.findMany({ where: { batchId, round: editingRound(batch) }, orderBy: { enrollmentNo: 'asc' } });
    if (!ruleSet) return { mode: 'preview', ruleSet: null, summary: null, candidates: [], message: 'Course has no active rules yet' };
    const rules = ruleSetRulesSchema.parse(ruleSet.rules);
    const rows = candidates.map((c) => {
      const e = evaluateCandidate(rules, toFacts(c));
      return { candidateId: c.id, enrollmentNo: c.enrollmentNo, fullName: c.fullName, eligible: e.eligible, reason: explain(e), results: e.results };
    });
    return {
      mode: 'preview' as const,
      round: editingRound(batch),
      ruleSet: { id: ruleSet.id, version: ruleSet.version, rules },
      summary: { total: rows.length, eligible: rows.filter((r) => r.eligible).length },
      candidates: rows,
    };
  }

  const evaluations = await db.eligibilityEvaluation.findMany({
    where: { batchId, candidate: { round: batch.submissionRound } },
    include: { candidate: true, ruleSet: true },
    orderBy: { candidate: { enrollmentNo: 'asc' } },
  });
  const rows = evaluations.map((e) => {
    const results = e.results as unknown as ReturnType<typeof evaluateCandidate>['results'];
    return {
      candidateId: e.candidateId,
      enrollmentNo: e.candidate.enrollmentNo,
      fullName: e.candidate.fullName,
      eligible: e.eligible,
      reason: explain({ eligible: e.eligible, results }),
      results,
      evaluationId: e.id,
    };
  });
  return {
    mode: 'decided' as const,
    round: batch.submissionRound,
    ruleSet: batch.ruleSet ? { id: batch.ruleSet.id, version: batch.ruleSet.version, rules: batch.ruleSet.rules } : null,
    summary: { total: rows.length, eligible: rows.filter((r) => r.eligible).length },
    candidates: rows,
  };
}

/** Pin the ACTIVE rule version, store one evaluation per candidate, DRAFT/RETURNED -> SUBMITTED. */
export async function submitBatch(db: Db, auth: Auth, batchId: string) {
  return db.$transaction(async (tx) => {
    const batch = await lockBatch(tx, auth, batchId);
    assertOwnCentre(auth, batch);
    if (!isEditable(batch.status)) throw HttpError.conflict(`Batch is ${batch.status}; only DRAFT or RETURNED batches can be submitted`);
    const round = editingRound(batch);
    const candidates = await tx.candidate.findMany({ where: { batchId, round } });
    if (candidates.length === 0) {
      throw HttpError.conflict(
        batch.status === 'RETURNED'
          ? 'Upload the corrected spreadsheet before resubmitting'
          : 'Upload candidates before submitting',
      );
    }
    const ruleSet = await tx.courseRuleSet.findFirst({ where: { courseCode: batch.courseCode, status: 'ACTIVE' } });
    if (!ruleSet) throw HttpError.conflict(`Course ${batch.courseCode} has no active rules`);
    const rules = ruleSetRulesSchema.parse(ruleSet.rules);

    let eligibleCount = 0;
    for (const c of candidates) {
      const facts = toFacts(c);
      const e = evaluateCandidate(rules, facts);
      if (e.eligible) eligibleCount += 1;
      await tx.eligibilityEvaluation.create({
        data: {
          candidateId: c.id,
          batchId,
          ruleSetId: ruleSet.id,
          eligible: e.eligible,
          results: e.results as unknown as Prisma.InputJsonValue,
          inputSnapshot: { ...facts, enrollmentNo: c.enrollmentNo, ruleSetVersion: ruleSet.version },
        },
      });
    }
    const updated = await tx.batch.update({
      where: { id: batchId },
      data: {
        status: 'SUBMITTED',
        ruleSetId: ruleSet.id,
        submissionRound: round,
        submittedAt: new Date(),
        decisionReason: null,
        version: { increment: 1 },
      },
    });
    await audit(tx, auth, round === 1 ? 'batch.submitted' : 'batch.resubmitted', 'batch', batchId, {
      round,
      ruleSetId: ruleSet.id,
      ruleSetVersion: ruleSet.version,
      candidates: candidates.length,
      eligible: eligibleCount,
    });
    return { batch: updated, round, ruleSetVersion: ruleSet.version, candidates: candidates.length, eligible: eligibleCount };
  }, TX_OPTS);
}

// ---------------------------------------------------------------- officer decisions (F2, F4, M3, N1)

export type Decision = 'APPROVE' | 'REJECT' | 'RETURN';
const DECISION_TO_DB = { APPROVE: 'APPROVED', REJECT: 'REJECTED', RETURN: 'RETURNED' } as const;

/**
 * One decision by one officer at the batch's CURRENT stage. Race-safe (moment M3):
 * the batch row is locked, the decision row is unique per (batch, round, stage, officer), and
 * the transition to DISTRICT_APPROVED happens exactly once, when the k-th distinct approval
 * lands. A step that is not the caller's is refused (N1).
 */
export async function decide(db: Db, auth: Auth, batchId: string, decision: Decision, reason: string | undefined) {
  return db.$transaction(async (tx) => {
    const batch = await lockBatch(tx, auth, batchId);

    let stage: 'DISTRICT' | 'STATE';
    if (batch.status === 'SUBMITTED') {
      stage = 'DISTRICT';
      if (auth.role !== 'DISTRICT_OFFICER' || auth.districtCode !== batch.trainingCenter.districtCode) {
        throw HttpError.forbidden('This batch is awaiting a district officer of its district');
      }
    } else if (batch.status === 'DISTRICT_APPROVED') {
      stage = 'STATE';
      // A district officer who lost the approval race gets a clear answer, not "forbidden".
      if (auth.role === 'DISTRICT_OFFICER') throw HttpError.conflict('District review of this batch is already complete');
      if (auth.role !== 'STATE_OFFICER') throw HttpError.forbidden('This batch is awaiting the state office');
    } else {
      throw HttpError.conflict(`Batch is ${batch.status}; no decision is pending`);
    }

    let approval;
    try {
      approval = await tx.batchApproval.create({
        data: {
          batchId,
          round: batch.submissionRound,
          stage,
          officerId: auth.sub,
          decision: DECISION_TO_DB[decision],
          comment: reason ?? null,
        },
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw HttpError.conflict('You have already decided on this batch in this round');
      throw err;
    }
    const now = new Date();
    const base = { round: batch.submissionRound, stage, approvalId: approval.id, ruleSetVersion: batch.ruleSet?.version ?? null };

    if (decision === 'RETURN') {
      await tx.batch.update({ where: { id: batchId }, data: { status: 'RETURNED', decisionReason: reason, version: { increment: 1 } } });
      await audit(tx, auth, 'batch.returned', 'batch', batchId, { ...base, reason });
      return { status: 'RETURNED' as const, stage };
    }

    if (decision === 'REJECT') {
      await tx.batch.update({
        where: { id: batchId },
        data: { status: 'REJECTED', rejectedAt: now, rejectionReason: reason, decisionReason: reason, version: { increment: 1 } },
      });
      await enqueueEvent(
        tx,
        EventTypes.BatchRejected,
        {
          batchId,
          batchCode: batch.code,
          trainingCenterId: batch.trainingCenterId,
          stage,
          reason: reason!,
          rejectedByUserId: auth.sub,
          rejectedAt: now.toISOString(),
        },
        { aggregateId: batchId },
      );
      await audit(tx, auth, 'batch.rejected', 'batch', batchId, { ...base, reason });
      return { status: 'REJECTED' as const, stage };
    }

    if (stage === 'DISTRICT') {
      const approvals = await tx.batchApproval.count({
        where: { batchId, round: batch.submissionRound, stage: 'DISTRICT', decision: 'APPROVED' },
      });
      if (approvals >= batch.requiredDistrictApprovals) {
        await tx.batch.update({
          where: { id: batchId },
          data: { status: 'DISTRICT_APPROVED', districtApprovedAt: now, version: { increment: 1 } },
        });
        await audit(tx, auth, 'batch.district_approved', 'batch', batchId, { ...base, approvals, required: batch.requiredDistrictApprovals });
        return { status: 'DISTRICT_APPROVED' as const, stage, approvals, required: batch.requiredDistrictApprovals };
      }
      await audit(tx, auth, 'batch.district_approval_recorded', 'batch', batchId, { ...base, approvals, required: batch.requiredDistrictApprovals });
      return { status: 'SUBMITTED' as const, stage, approvals, required: batch.requiredDistrictApprovals };
    }

    // Final state approval: one certification event per ELIGIBLE candidate, same transaction (outbox).
    const evaluations = await tx.eligibilityEvaluation.findMany({
      where: { batchId, eligible: true, candidate: { round: batch.submissionRound } },
      include: { candidate: true },
    });
    for (const e of evaluations) {
      await enqueueEvent(
        tx,
        EventTypes.CandidateCertificationApproved,
        {
          approvalId: approval.id,
          batchId,
          batchCode: batch.code,
          trainingCenterId: batch.trainingCenterId,
          trainingCenterCode: batch.trainingCenter.code,
          trainingCenterName: batch.trainingCenter.name,
          districtCode: batch.trainingCenter.districtCode,
          candidateId: e.candidateId,
          enrollmentNo: e.candidate.enrollmentNo,
          candidateName: e.candidate.fullName,
          candidatePhone: e.candidate.phone,
          courseCode: batch.courseCode,
          courseName: batch.course.name,
          ruleSetId: batch.ruleSetId!,
          ruleSetVersion: batch.ruleSet!.version,
          evaluationId: e.id,
          approvedAt: now.toISOString(),
          approvedByUserId: auth.sub,
        },
        { aggregateId: e.candidateId },
      );
    }
    await tx.batch.update({ where: { id: batchId }, data: { status: 'STATE_APPROVED', stateApprovedAt: now, version: { increment: 1 } } });
    await audit(tx, auth, 'batch.state_approved', 'batch', batchId, { ...base, certificationsRequested: evaluations.length });
    return { status: 'STATE_APPROVED' as const, stage, certificationsRequested: evaluations.length };
  }, TX_OPTS);
}

// ---------------------------------------------------------------- reads

export async function listBatches(db: Db, auth: Auth, status?: string) {
  const scope: Prisma.BatchWhereInput =
    auth.role === 'TRAINING_CENTER_ADMIN'
      ? { trainingCenterId: auth.trainingCenterId ?? '00000000-0000-0000-0000-000000000000' }
      : auth.role === 'DISTRICT_OFFICER'
        ? { trainingCenter: { districtCode: auth.districtCode ?? '' } }
        : {};
  return db.batch.findMany({
    where: { ...scope, ...(status ? { status: status as Prisma.EnumBatchStatusFilter['equals'] } : {}) },
    include: { trainingCenter: { select: { code: true, name: true, districtCode: true } }, _count: { select: { candidates: true } } },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
}

/** What is waiting for the caller (F2 "see what is waiting for them"). */
export async function myQueue(db: Db, auth: Auth) {
  if (auth.role === 'DISTRICT_OFFICER') {
    const batches = await db.batch.findMany({
      where: { status: 'SUBMITTED', trainingCenter: { districtCode: auth.districtCode ?? '' } },
      include: { trainingCenter: true, approvals: true },
      orderBy: { submittedAt: 'asc' },
    });
    // Not yet decided by me in the current round.
    return batches.filter((b) => !b.approvals.some((a) => a.round === b.submissionRound && a.stage === 'DISTRICT' && a.officerId === auth.sub));
  }
  if (auth.role === 'STATE_OFFICER') {
    return db.batch.findMany({ where: { status: 'DISTRICT_APPROVED' }, include: { trainingCenter: true }, orderBy: { districtApprovedAt: 'asc' } });
  }
  if (auth.role === 'TRAINING_CENTER_ADMIN') {
    return db.batch.findMany({
      where: { trainingCenterId: auth.trainingCenterId ?? '', status: { in: ['DRAFT', 'RETURNED'] } },
      include: { trainingCenter: true },
      orderBy: { updatedAt: 'desc' },
    });
  }
  return [];
}

export async function getBatch(db: Db, auth: Auth, batchId: string) {
  const batch = await db.batch.findUnique({ where: { id: batchId }, include: batchInclude });
  if (!batch) throw HttpError.notFound('Batch not found');
  assertCanSee(auth, batch);
  const [approvals, auditTrail, candidateCount] = await Promise.all([
    db.batchApproval.findMany({
      where: { batchId },
      include: { officer: { select: { fullName: true, email: true, role: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    db.auditEvent.findMany({ where: { entityType: 'batch', entityId: batchId }, orderBy: { id: 'asc' } }),
    db.candidate.count({ where: { batchId, round: isEditable(batch.status) ? editingRound(batch) : batch.submissionRound } }),
  ]);
  return {
    ...batch,
    candidateCount,
    approvals,
    audit: auditTrail.map((a) => ({ ...a, id: a.id.toString() })),
  };
}

export async function listAudit(db: Db, entityType: string, entityId: string) {
  const rows = await db.auditEvent.findMany({ where: { entityType, entityId }, orderBy: { id: 'asc' } });
  return rows.map((a) => ({ ...a, id: a.id.toString() }));
}
