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

interface ActiveDelegation {
  id: string;
  fromOfficerId: string;
  role: string;
  districtCode: string | null;
  endsAt: Date;
}

/**
 * Hand-overs in force RIGHT NOW, judged by database time at the moment of acting. An ended or
 * revoked hand-over simply isn't returned, so it can never authorise anything (N1).
 */
async function activeDelegationsTo(tx: Tx | Db, userId: string): Promise<ActiveDelegation[]> {
  return tx.$queryRaw<ActiveDelegation[]>`
    SELECT d."id", d."fromOfficerId", u."role"::text AS "role", u."districtCode", d."endsAt"
    FROM "delegations" d JOIN "users" u ON u."id" = d."fromOfficerId"
    WHERE d."toOfficerId" = ${userId}::uuid AND d."revokedAt" IS NULL AND u."active"
      AND d."startsAt" <= CURRENT_TIMESTAMP AND d."endsAt" > CURRENT_TIMESTAMP`;
}

/** Out-of-scope batches are reported as 404, so callers can't probe which batches exist. */
async function assertCanSee(tx: Tx | Db, auth: Auth, batch: BatchWithRefs): Promise<void> {
  const ok =
    auth.role === 'STATE_OFFICER' ||
    auth.role === 'SYSTEM_ADMIN' ||
    auth.role === 'QUALITY_OFFICER' ||
    (auth.role === 'TRAINING_CENTER_ADMIN' && batch.trainingCenterId === auth.trainingCenterId) ||
    (auth.role === 'DISTRICT_OFFICER' && batch.trainingCenter.districtCode === auth.districtCode);
  if (ok) return;
  if (auth.role === 'DISTRICT_OFFICER') {
    // Covering for an absent officer of another district (active hand-over only).
    const covering = (await activeDelegationsTo(tx, auth.sub)).some(
      (d) => d.role === 'DISTRICT_OFFICER' && d.districtCode === batch.trainingCenter.districtCode,
    );
    if (covering) return;
  }
  throw HttpError.notFound('Batch not found');
}

/** Locks the batch row for the rest of the transaction: all transitions of one batch serialise. */
async function lockBatch(tx: Tx, auth: Auth, batchId: string): Promise<BatchWithRefs> {
  await tx.$queryRaw`SELECT id FROM batches WHERE id = ${batchId}::uuid FOR UPDATE`;
  const batch = await tx.batch.findUnique({ where: { id: batchId }, include: batchInclude });
  if (!batch) throw HttpError.notFound('Batch not found');
  await assertCanSee(tx, auth, batch);
  return batch;
}

// ---------------------------------------------------------------- deadlines (M9)

/** Stage deadlines (SLA). Configured from env in main.ts; data-driven per course is a next step. */
const SLA = { districtHours: 48, stateHours: 24, qualityMinCandidatesDefault: 50 };
export function configureSla(s: Partial<typeof SLA>): void {
  Object.assign(SLA, s);
}
const dueIn = (hours: number) => new Date(Date.now() + hours * 3_600_000);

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
  await assertCanSee(db, auth, batch);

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
        dueAt: dueIn(SLA.districtHours),
        escalatedAt: null,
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
export async function decide(db: Db, auth: Auth, batchId: string, decision: Decision, reason: string | undefined, onBehalfOf?: string) {
  return db.$transaction(async (tx) => {
    const batch = await lockBatch(tx, auth, batchId);

    let stage: 'DISTRICT' | 'QUALITY' | 'STATE';
    if (batch.status === 'SUBMITTED') {
      stage = 'DISTRICT';
      if (auth.role !== 'DISTRICT_OFFICER') throw HttpError.forbidden('This batch is awaiting a district officer of its district');
      if (!onBehalfOf && auth.districtCode !== batch.trainingCenter.districtCode) {
        throw HttpError.forbidden('This batch is awaiting a district officer of its district');
      }
    } else if (batch.status === 'QUALITY_REVIEW') {
      stage = 'QUALITY';
      if (auth.role === 'DISTRICT_OFFICER') throw HttpError.conflict('District review of this batch is already complete');
      if (auth.role !== 'QUALITY_OFFICER') throw HttpError.forbidden('This batch is awaiting the quality team');
      if (onBehalfOf) throw HttpError.badRequest('Quality decisions are made in person');
    } else if (batch.status === 'DISTRICT_APPROVED') {
      stage = 'STATE';
      if (auth.role === 'QUALITY_OFFICER') throw HttpError.conflict('Quality review of this batch is already complete');
      // A district officer who lost the approval race gets a clear answer, not "forbidden".
      if (auth.role === 'DISTRICT_OFFICER') throw HttpError.conflict('District review of this batch is already complete');
      if (auth.role !== 'STATE_OFFICER') throw HttpError.forbidden('This batch is awaiting the state office');
      if (onBehalfOf) throw HttpError.badRequest('State decisions are made in person');
    } else {
      throw HttpError.conflict(`Batch is ${batch.status}; no decision is pending`);
    }

    // Acting on behalf of an absent officer requires a hand-over in force NOW (N1).
    let officerId = auth.sub;
    let delegationId: string | null = null;
    if (onBehalfOf && onBehalfOf !== auth.sub) {
      const d = (await activeDelegationsTo(tx, auth.sub)).find(
        (x) => x.fromOfficerId === onBehalfOf && x.role === 'DISTRICT_OFFICER' && x.districtCode === batch.trainingCenter.districtCode,
      );
      if (!d) throw HttpError.forbidden('No hand-over from that officer is in force for this district (it may have ended or been revoked)');
      officerId = onBehalfOf;
      delegationId = d.id;
    }

    let approval;
    try {
      approval = await tx.batchApproval.create({
        data: {
          batchId,
          round: batch.submissionRound,
          stage,
          officerId,
          actedById: auth.sub,
          decision: DECISION_TO_DB[decision],
          comment: reason ?? null,
        },
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw HttpError.conflict('Already decided in this round (each officer counts once, in person or through a hand-over)');
      }
      throw err;
    }
    const now = new Date();
    const base = {
      round: batch.submissionRound,
      stage,
      approvalId: approval.id,
      ruleSetVersion: batch.ruleSet?.version ?? null,
      ...(delegationId ? { onBehalfOf: officerId, delegationId } : {}),
    };

    if (decision === 'RETURN') {
      await tx.batch.update({ where: { id: batchId }, data: { status: 'RETURNED', decisionReason: reason, dueAt: null, escalatedAt: null, version: { increment: 1 } } });
      await audit(tx, auth, 'batch.returned', 'batch', batchId, { ...base, reason });
      return { status: 'RETURNED' as const, stage };
    }

    if (decision === 'REJECT') {
      await tx.batch.update({
        where: { id: batchId },
        data: { status: 'REJECTED', rejectedAt: now, rejectionReason: reason, decisionReason: reason, dueAt: null, escalatedAt: null, version: { increment: 1 } },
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
        // Large batch? Extra scrutiny by the quality team before the state office (F3). The
        // threshold is part of the pinned, versioned course rules.
        const size = await tx.candidate.count({ where: { batchId, round: batch.submissionRound } });
        const pinned = ruleSetRulesSchema.safeParse(batch.ruleSet?.rules);
        const threshold = (pinned.success ? pinned.data.qualityReviewMinCandidates : undefined) ?? SLA.qualityMinCandidatesDefault;
        const next = size >= threshold ? ('QUALITY_REVIEW' as const) : ('DISTRICT_APPROVED' as const);
        await tx.batch.update({
          where: { id: batchId },
          data: { status: next, districtApprovedAt: now, dueAt: dueIn(SLA.stateHours), escalatedAt: null, version: { increment: 1 } },
        });
        await audit(tx, auth, 'batch.district_approved', 'batch', batchId, {
          ...base,
          approvals,
          required: batch.requiredDistrictApprovals,
          next,
          candidates: size,
          qualityThreshold: threshold,
        });
        return { status: next, stage, approvals, required: batch.requiredDistrictApprovals };
      }
      await audit(tx, auth, 'batch.district_approval_recorded', 'batch', batchId, { ...base, approvals, required: batch.requiredDistrictApprovals });
      return { status: 'SUBMITTED' as const, stage, approvals, required: batch.requiredDistrictApprovals };
    }

    if (stage === 'QUALITY') {
      await tx.batch.update({ where: { id: batchId }, data: { status: 'DISTRICT_APPROVED', dueAt: dueIn(SLA.stateHours), escalatedAt: null, version: { increment: 1 } } });
      await audit(tx, auth, 'batch.quality_approved', 'batch', batchId, base);
      return { status: 'DISTRICT_APPROVED' as const, stage };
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
    await tx.batch.update({ where: { id: batchId }, data: { status: 'STATE_APPROVED', stateApprovedAt: now, dueAt: null, escalatedAt: null, version: { increment: 1 } } });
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
    // My district, plus districts of officers I am covering for (hand-over in force now).
    const covering = (await activeDelegationsTo(db, auth.sub)).filter((d) => d.role === 'DISTRICT_OFFICER');
    const districts = [...new Set([auth.districtCode ?? '', ...covering.map((d) => d.districtCode ?? '')])];
    const batches = await db.batch.findMany({
      where: { status: 'SUBMITTED', trainingCenter: { districtCode: { in: districts } } },
      include: { trainingCenter: true, approvals: true },
      orderBy: [{ dueAt: 'asc' }, { submittedAt: 'asc' }],
    });
    // Not yet decided by me (in person or as a delegate) in the current round.
    return batches
      .filter((b) => !b.approvals.some((a) => a.round === b.submissionRound && a.stage === 'DISTRICT' && a.actedById === auth.sub))
      .map((b) => ({
        ...b,
        overdue: !!b.dueAt && b.dueAt < new Date(),
        coveringFor: b.trainingCenter.districtCode === auth.districtCode ? [] : covering.filter((d) => d.districtCode === b.trainingCenter.districtCode).map((d) => d.fromOfficerId),
      }));
  }
  if (auth.role === 'QUALITY_OFFICER') {
    return db.batch.findMany({ where: { status: 'QUALITY_REVIEW' }, include: { trainingCenter: true }, orderBy: { dueAt: 'asc' } });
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
  await assertCanSee(db, auth, batch);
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

// ---------------------------------------------------------------- escalation sweeper (M9)

/**
 * Marks every batch whose stage deadline has passed as escalated (once per stage), with an audit
 * row, so the state office sees it in GET /batches/stuck without anyone having to chase it.
 * Safe to run on every instance at once: rows are claimed with FOR UPDATE SKIP LOCKED.
 */
export async function escalateOverdue(db: Db): Promise<number> {
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string; code: string; status: string; dueAt: Date; districtCode: string }>>`
      UPDATE "batches" b SET "escalatedAt" = CURRENT_TIMESTAMP
      FROM (
        SELECT b2."id" FROM "batches" b2
        WHERE b2."status" IN ('SUBMITTED', 'QUALITY_REVIEW', 'DISTRICT_APPROVED') AND b2."dueAt" < CURRENT_TIMESTAMP AND b2."escalatedAt" IS NULL
        ORDER BY b2."dueAt" LIMIT 100 FOR UPDATE SKIP LOCKED) due, "training_centers" tc
      WHERE b."id" = due."id" AND tc."id" = b."trainingCenterId"
      RETURNING b."id", b."code", b."status"::text AS "status", b."dueAt", tc."districtCode"`;
    for (const r of rows) {
      await audit(tx, null, 'batch.escalated', 'batch', r.id, {
        stage: r.status === 'SUBMITTED' ? 'DISTRICT' : r.status === 'QUALITY_REVIEW' ? 'QUALITY' : 'STATE',
        dueAt: r.dueAt.toISOString(),
        districtCode: r.districtCode,
        escalatedTo: 'STATE_OFFICER',
      });
    }
    return rows.length;
  }, TX_OPTS);
}

/** "See what is stuck" (F4): overdue stages, oldest first. */
export async function listStuck(db: Db) {
  const items = await db.batch.findMany({
    where: { status: { in: ['SUBMITTED', 'QUALITY_REVIEW', 'DISTRICT_APPROVED'] }, dueAt: { lt: new Date() } },
    include: { trainingCenter: { select: { code: true, name: true, districtCode: true } }, approvals: true },
    orderBy: { dueAt: 'asc' },
  });
  return items.map((b) => ({
    id: b.id,
    code: b.code,
    status: b.status,
    trainingCenter: b.trainingCenter,
    dueAt: b.dueAt,
    escalatedAt: b.escalatedAt,
    overdueHours: Math.round(((Date.now() - (b.dueAt?.getTime() ?? Date.now())) / 3_600_000) * 10) / 10,
    approvalsThisRound: b.approvals.filter((a) => a.round === b.submissionRound && a.decision === 'APPROVED').length,
    required: b.requiredDistrictApprovals,
  }));
}

// ---------------------------------------------------------------- hand-overs (F2, M9, N1)

export async function createDelegation(db: Db, auth: Auth, input: { toEmail: string; endsAt: string; reason: string }) {
  if (auth.role !== 'DISTRICT_OFFICER') throw HttpError.forbidden('Only district officers hand over their queue');
  const endsAt = new Date(input.endsAt);
  if (Number.isNaN(endsAt.getTime()) || endsAt.getTime() <= Date.now()) throw HttpError.badRequest('endsAt must be in the future');
  if (endsAt.getTime() - Date.now() > 31 * 86_400_000) throw HttpError.badRequest('A hand-over lasts at most 31 days');
  return db.$transaction(async (tx) => {
    const to = await tx.user.findUnique({ where: { email: input.toEmail.toLowerCase() } });
    if (!to || !to.active || to.role !== 'DISTRICT_OFFICER') throw HttpError.badRequest('The colleague must be an active district officer');
    if (to.id === auth.sub) throw HttpError.badRequest('You cannot hand over to yourself');
    const d = await tx.delegation.create({ data: { fromOfficerId: auth.sub, toOfficerId: to.id, endsAt, reason: input.reason } });
    await audit(tx, auth, 'delegation.created', 'user', auth.sub, { delegationId: d.id, to: to.id, endsAt: endsAt.toISOString(), reason: input.reason });
    return d;
  }, TX_OPTS);
}

export async function listDelegations(db: Db, auth: Auth) {
  const include = { fromOfficer: { select: { email: true, fullName: true, districtCode: true } }, toOfficer: { select: { email: true, fullName: true, districtCode: true } } };
  const [given, received] = await Promise.all([
    db.delegation.findMany({ where: { fromOfficerId: auth.sub }, include, orderBy: { createdAt: 'desc' } }),
    db.delegation.findMany({ where: { toOfficerId: auth.sub }, include, orderBy: { createdAt: 'desc' } }),
  ]);
  const active = (d: { revokedAt: Date | null; startsAt: Date; endsAt: Date }) => !d.revokedAt && d.startsAt <= new Date() && d.endsAt > new Date();
  return { given: given.map((d) => ({ ...d, active: active(d) })), received: received.map((d) => ({ ...d, active: active(d) })) };
}

export async function revokeDelegation(db: Db, auth: Auth, id: string) {
  return db.$transaction(async (tx) => {
    const d = await tx.delegation.findUnique({ where: { id } });
    if (!d || d.fromOfficerId !== auth.sub) throw HttpError.notFound('Hand-over not found');
    if (d.revokedAt) return d;
    const updated = await tx.delegation.update({ where: { id }, data: { revokedAt: new Date() } });
    await audit(tx, auth, 'delegation.revoked', 'user', auth.sub, { delegationId: id });
    return updated;
  }, TX_OPTS);
}
