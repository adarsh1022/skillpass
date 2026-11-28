import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { EventTypes, type CertificateSnapshotV1, type EventEnvelope } from '@skillpass/contracts';
import { currentCorrelation, enqueueEvent, runWithCorrelation, type EventHandlerContext } from '@skillpass/service-kit';
import { Prisma } from '../../generated/prisma';

export type Tx = Prisma.TransactionClient;
type CertificateRow = Prisma.CertificateGetPayload<object>;

// ---------------------------------------------------------------- identifiers (ADR-014, N2)

/** Crockford base32 without I, L, O, U: unambiguous when read aloud or typed. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const block = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

/** SP-<year>-XXXX-XXXX from a CSPRNG: ~10^12 per year, not sequential, not enumerable. */
export function newCertificateNumber(now = new Date()): string {
  return `SP-${now.getUTCFullYear()}-${block()}-${block()}`;
}

/** 128-bit secret printed only inside the QR / private link: proves possession (N6). */
export function newVerificationCode(): string {
  return randomBytes(16).toString('base64url');
}

export function codesMatch(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- snapshot + audit

/** Full state carried by every certificate.* event (ADR-007: version-guarded read models). */
export async function snapshotOf(tx: Tx, c: CertificateRow): Promise<CertificateSnapshotV1> {
  const [replaces, replacedBy] = await Promise.all([
    c.replacesCertificateId ? tx.certificate.findUnique({ where: { id: c.replacesCertificateId } }) : null,
    tx.certificate.findFirst({ where: { replacesCertificateId: c.id } }),
  ]);
  return {
    certificateId: c.id,
    certificateNumber: c.certificateNumber,
    verificationCode: c.verificationCode,
    version: c.version,
    status: c.status,
    issuanceReason: c.issuanceReason,
    holderName: c.holderName,
    candidateId: c.candidateId,
    courseCode: c.courseCode,
    courseName: c.courseName,
    trainingCenterName: c.trainingCenterName,
    batchId: c.batchId,
    issuedAt: c.issuedAt.toISOString(),
    revokedAt: c.revokedAt?.toISOString() ?? null,
    revocationReason: c.revocationReason,
    replacesCertificateId: replaces?.id ?? null,
    replacesCertificateNumber: replaces?.certificateNumber ?? null,
    supersededByCertificateId: replacedBy?.id ?? null,
    supersededByCertificateNumber: replacedBy?.certificateNumber ?? null,
  };
}

export async function audit(
  tx: Tx,
  actor: { id: string | null; role: string | null },
  action: string,
  entityId: string,
  data: Record<string, unknown>,
): Promise<void> {
  await tx.auditEvent.create({
    data: {
      actorId: actor.id,
      actorRole: actor.role,
      action,
      entityType: 'certificate',
      entityId,
      correlationId: currentCorrelation()?.correlationId ?? null,
      data: data as Prisma.InputJsonValue,
    },
  });
}

// ---------------------------------------------------------------- issuance (consumer)

/**
 * Handles `workflow.candidate.certification_approved` inside the inbox transaction
 * (idempotentHandler): a redelivered event never reaches here twice (N5). Three more lines of
 * defence against a second certificate (N2):
 *  - `sourceEventId` UNIQUE: the same approval event can never issue twice;
 *  - partial unique (candidateId, courseCode) WHERE ISSUED: a different event for the same
 *    candidate and course is a business duplicate -> recorded in the audit, acked, no certificate;
 *  - certificate number / code UNIQUE (collisions surface as a retryable error).
 * A crash anywhere before COMMIT rolls everything back and the message is redelivered, so a
 * batch whose worker died halfway finishes with no gaps and no duplicates (moment M5).
 */
export async function issueFromApproval(
  event: EventEnvelope<typeof EventTypes.CandidateCertificationApproved>,
  tx: Tx,
  ctx: Pick<EventHandlerContext, 'logger'>,
): Promise<'issued' | 'duplicate'> {
  // Self-contained correlation: outgoing events and audit rows link to THIS event even when the
  // handler is invoked outside the consumer (tests, replays).
  return runWithCorrelation({ correlationId: event.correlationId, causationId: event.eventId }, () => issue(event, tx, ctx));
}

async function issue(
  event: EventEnvelope<typeof EventTypes.CandidateCertificationApproved>,
  tx: Tx,
  ctx: Pick<EventHandlerContext, 'logger'>,
): Promise<'issued' | 'duplicate'> {
  const p = event.payload;
  const existing = await tx.certificate.findFirst({
    where: { candidateId: p.candidateId, courseCode: p.courseCode, status: 'ISSUED' },
  });
  if (existing) {
    await audit(tx, { id: null, role: 'SYSTEM' }, 'certificate.duplicate_issuance_ignored', existing.id, {
      sourceEventId: event.eventId,
      existingCertificateNumber: existing.certificateNumber,
    });
    ctx.logger.warn({ certificateId: existing.id }, 'candidate already holds a valid certificate for this course; not issuing another');
    return 'duplicate';
  }

  const cert = await tx.certificate.create({
    data: {
      certificateNumber: newCertificateNumber(),
      verificationCode: newVerificationCode(),
      issuanceReason: 'INITIAL',
      candidateId: p.candidateId,
      enrollmentNo: p.enrollmentNo,
      holderName: p.candidateName,
      recipientPhone: p.candidatePhone,
      courseCode: p.courseCode,
      courseName: p.courseName,
      trainingCenterId: p.trainingCenterId,
      trainingCenterName: p.trainingCenterName,
      batchId: p.batchId,
      batchCode: p.batchCode,
      ruleSetVersion: p.ruleSetVersion,
      sourceEventId: event.eventId,
      issuedAt: new Date(),
    },
  });
  await audit(tx, { id: p.approvedByUserId, role: 'STATE_OFFICER' }, 'certificate.issued', cert.id, {
    certificateNumber: cert.certificateNumber,
    batchId: p.batchId,
    approvalId: p.approvalId,
    ruleSetVersion: p.ruleSetVersion,
    evaluationId: p.evaluationId,
    sourceEventId: event.eventId,
  });
  await enqueueEvent(
    tx,
    EventTypes.CertificateIssued,
    { certificate: await snapshotOf(tx, cert), recipientPhone: cert.recipientPhone },
    { aggregateId: cert.id },
  );
  ctx.logger.info({ certificateId: cert.id, certificateNumber: cert.certificateNumber }, 'certificate issued');
  return 'issued';
}
