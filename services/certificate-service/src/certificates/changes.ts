import { EventTypes } from '@skillpass/contracts';
import { HttpError, enqueueEvent, type AccessTokenClaims } from '@skillpass/service-kit';
import { Prisma } from '../../generated/prisma';
import type { Db } from '../db';
import { audit, codesMatch, newCertificateNumber, newVerificationCode, snapshotOf, type Tx } from './core';

const TX_OPTS = { timeout: 30_000, maxWait: 10_000 } as const;
const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
const isCheck = (e: unknown) =>
  e instanceof Prisma.PrismaClientUnknownRequestError || (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2004');

async function lockCertificate(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM certificates WHERE id = ${id}::uuid FOR UPDATE`;
  const c = await tx.certificate.findUnique({ where: { id } });
  if (!c) throw HttpError.notFound('Certificate not found');
  return c;
}

async function createRequest(
  tx: Tx,
  data: { certificateId: string; type: 'CANCELLATION' | 'CORRECTION'; reason: string; proposedChanges?: Record<string, string>; requestedById: string; requestedByRole: string },
) {
  const cert = await lockCertificate(tx, data.certificateId);
  if (cert.status !== 'ISSUED') throw HttpError.conflict(`Certificate is ${cert.status}; only a valid certificate can be changed`);
  try {
    const req = await tx.certificateChangeRequest.create({
      data: { ...data, ...(data.proposedChanges ? { proposedChanges: data.proposedChanges } : {}) },
    });
    await audit(tx, { id: data.requestedById, role: data.requestedByRole }, `change_request.${data.type.toLowerCase()}_requested`, cert.id, {
      changeRequestId: req.id,
      reason: data.reason,
      proposedChanges: data.proposedChanges ?? null,
    });
    return req;
  } catch (err) {
    if (isUnique(err)) throw HttpError.conflict('This certificate already has a pending change request');
    throw err;
  }
}

/** Staff ask for a cancellation (e.g. a fake or fraudulent certificate). The state office decides. */
export async function requestCancellation(db: Db, auth: AccessTokenClaims, certificateId: string, reason: string) {
  return db.$transaction(async (tx) => {
    const cert = await tx.certificate.findUnique({ where: { id: certificateId } });
    if (!cert) throw HttpError.notFound('Certificate not found');
    if (auth.role === 'TRAINING_CENTER_ADMIN' && cert.trainingCenterId !== auth.trainingCenterId) throw HttpError.notFound('Certificate not found');
    return createRequest(tx, { certificateId, type: 'CANCELLATION', reason, requestedById: auth.sub, requestedByRole: auth.role });
  }, TX_OPTS);
}

/**
 * Candidate asks for a correction to their details (F5). Candidates have no accounts (the brief
 * never gives them one); the private verification code from their certificate link is the
 * proof that they hold it. Only the name is correctable, and the state office must approve.
 */
export async function requestCorrection(db: Db, certificateNumber: string, code: string, holderName: string, reason: string) {
  return db.$transaction(async (tx) => {
    const cert = await tx.certificate.findUnique({ where: { certificateNumber } });
    if (!cert || !codesMatch(cert.verificationCode, code)) throw HttpError.notFound('Certificate not found');
    if (holderName === cert.holderName) throw HttpError.badRequest('The corrected name is the same as the current one');
    return createRequest(tx, {
      certificateId: cert.id,
      type: 'CORRECTION',
      reason,
      proposedChanges: { holderName },
      requestedById: cert.candidateId,
      requestedByRole: 'CANDIDATE',
    });
  }, TX_OPTS);
}

export async function listChangeRequests(db: Db, status?: 'PENDING' | 'APPROVED' | 'REJECTED') {
  return db.certificateChangeRequest.findMany({
    where: status ? { status } : {},
    include: { certificate: { select: { certificateNumber: true, holderName: true, courseCode: true, status: true } } },
    orderBy: { createdAt: 'asc' },
    take: 200,
  });
}

/**
 * Maker-checker (ADR-015): a STATE_OFFICER other than the requester approves. Everything in one
 * transaction with the outbox events, so the read models can never see half a change.
 *  - CANCELLATION -> REVOKED (+ certificate.revoked)
 *  - CORRECTION   -> old SUPERSEDED pointing to a NEW certificate with a new number and code
 *                    (+ certificate.superseded, certificate.issued). The old data is never edited.
 */
export async function reviewChangeRequest(db: Db, auth: AccessTokenClaims, requestId: string, approve: boolean, comment: string | undefined) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM certificate_change_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
    const req = await tx.certificateChangeRequest.findUnique({ where: { id: requestId } });
    if (!req) throw HttpError.notFound('Change request not found');
    if (req.status !== 'PENDING') throw HttpError.conflict(`Change request is already ${req.status}`);
    if (req.requestedById === auth.sub) throw HttpError.forbidden('Maker-checker: you cannot review your own request');
    const now = new Date();
    const actor = { id: auth.sub, role: auth.role };

    try {
      await tx.certificateChangeRequest.update({
        where: { id: requestId },
        data: { status: approve ? 'APPROVED' : 'REJECTED', reviewedById: auth.sub, reviewedAt: now, reviewComment: comment ?? null },
      });
    } catch (err) {
      if (isCheck(err)) throw HttpError.forbidden('Maker-checker: reviewer must differ from requester');
      throw err;
    }

    if (!approve) {
      await audit(tx, actor, 'change_request.rejected', req.certificateId, { changeRequestId: req.id, comment: comment ?? null });
      return { status: 'REJECTED' as const };
    }

    const old = await lockCertificate(tx, req.certificateId);
    if (old.status !== 'ISSUED') throw HttpError.conflict(`Certificate is already ${old.status}`);

    if (req.type === 'CANCELLATION') {
      const revoked = await tx.certificate.update({
        where: { id: old.id },
        data: { status: 'REVOKED', revokedAt: now, revocationReason: req.reason, version: { increment: 1 } },
      });
      await audit(tx, actor, 'certificate.revoked', old.id, { changeRequestId: req.id, reason: req.reason, version: revoked.version });
      await enqueueEvent(
        tx,
        EventTypes.CertificateRevoked,
        { certificate: await snapshotOf(tx, revoked), recipientPhone: revoked.recipientPhone, changeRequestId: req.id },
        { aggregateId: revoked.id },
      );
      return { status: 'APPROVED' as const, certificate: revoked };
    }

    // CORRECTION (REPLACEMENT is handled the same way, without data changes).
    const changes = (req.proposedChanges ?? {}) as { holderName?: string };
    const superseded = await tx.certificate.update({
      where: { id: old.id },
      data: { status: 'SUPERSEDED', supersededAt: now, version: { increment: 1 } },
    });
    const replacement = await tx.certificate.create({
      data: {
        certificateNumber: newCertificateNumber(now),
        verificationCode: newVerificationCode(),
        issuanceReason: req.type === 'CORRECTION' ? 'CORRECTION' : 'REPLACEMENT',
        candidateId: old.candidateId,
        enrollmentNo: old.enrollmentNo,
        holderName: changes.holderName ?? old.holderName,
        recipientPhone: old.recipientPhone,
        courseCode: old.courseCode,
        courseName: old.courseName,
        trainingCenterId: old.trainingCenterId,
        trainingCenterName: old.trainingCenterName,
        batchId: old.batchId,
        batchCode: old.batchCode,
        ruleSetVersion: old.ruleSetVersion,
        replacesCertificateId: old.id,
        issuedAt: now,
      },
    });
    await tx.certificateChangeRequest.update({ where: { id: req.id }, data: { resultingCertificateId: replacement.id } });
    await audit(tx, actor, 'certificate.superseded', old.id, { changeRequestId: req.id, replacedBy: replacement.certificateNumber, changes });
    await audit(tx, actor, 'certificate.issued', replacement.id, { changeRequestId: req.id, replaces: old.certificateNumber, reason: 'CORRECTION' });
    await enqueueEvent(
      tx,
      EventTypes.CertificateSuperseded,
      { certificate: await snapshotOf(tx, superseded), changeRequestId: req.id, changeType: req.type === 'CORRECTION' ? 'CORRECTION' : 'REPLACEMENT' },
      { aggregateId: superseded.id },
    );
    await enqueueEvent(
      tx,
      EventTypes.CertificateIssued,
      { certificate: await snapshotOf(tx, replacement), recipientPhone: replacement.recipientPhone },
      { aggregateId: replacement.id },
    );
    return { status: 'APPROVED' as const, certificate: replacement, supersededCertificateId: old.id };
  }, TX_OPTS);
}
