import type { CertificateSnapshotV1, EventEnvelope } from '@skillpass/contracts';
import { PermanentEventError } from '@skillpass/service-kit';
import type { Prisma } from '../../generated/prisma';
import { enqueueWebhooks } from './webhooks';

type Tx = Prisma.TransactionClient;

/**
 * Event-carried state transfer (ADR-007): every certificate.* event holds the full snapshot.
 * The upsert is version-guarded IN SQL, so duplicates, late arrivals and out-of-order delivery
 * can never move a record backwards: a stale `issued v1` arriving after `revoked v2` is a no-op,
 * and a revoked or replaced certificate can never show as valid again (N4).
 * The recipient's phone number is never stored here (data minimisation, N6).
 * Returns true if the record changed.
 */
export async function projectCertificate(tx: Tx, event: EventEnvelope, c: CertificateSnapshotV1): Promise<boolean> {
  const changed = await tx.$executeRaw`
    INSERT INTO "certificate_records" (
      "certificateNumber", "certificateId", "verificationCode", "status", "holderName", "courseCode",
      "courseName", "trainingCenterName", "issuedAt", "revokedAt", "revocationReason",
      "replacesCertificateNumber", "supersededByNumber", "version", "lastEventId", "projectedAt")
    VALUES (
      ${c.certificateNumber}, ${c.certificateId}::uuid, ${c.verificationCode},
      ${c.status}::"CertificateRecordStatus", ${c.holderName}, ${c.courseCode}, ${c.courseName},
      ${c.trainingCenterName}, ${new Date(c.issuedAt)}, ${c.revokedAt ? new Date(c.revokedAt) : null},
      ${c.revocationReason}, ${c.replacesCertificateNumber}, ${c.supersededByCertificateNumber},
      ${c.version}, ${event.eventId}::uuid, CURRENT_TIMESTAMP)
    ON CONFLICT ("certificateNumber") DO UPDATE SET
      "status" = EXCLUDED."status",
      "holderName" = EXCLUDED."holderName",
      "courseCode" = EXCLUDED."courseCode",
      "courseName" = EXCLUDED."courseName",
      "trainingCenterName" = EXCLUDED."trainingCenterName",
      "revokedAt" = EXCLUDED."revokedAt",
      "revocationReason" = EXCLUDED."revocationReason",
      "replacesCertificateNumber" = EXCLUDED."replacesCertificateNumber",
      "supersededByNumber" = EXCLUDED."supersededByNumber",
      "version" = EXCLUDED."version",
      "lastEventId" = EXCLUDED."lastEventId",
      "projectedAt" = CURRENT_TIMESTAMP
    WHERE "certificate_records"."version" < EXCLUDED."version"`;
  return changed > 0;
}

/** "Asha Verma" -> "A*** V****": enough to sanity-check, not enough to harvest names. */
export function maskName(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0] + '*'.repeat(Math.max(w.length - 1, 1)))
    .join(' ');
}

/**
 * Everything the projection consumer does for one certificate.* event, in its inbox
 * transaction: update the read model, then queue signed webhooks for every partner that checked
 * a certificate that is now cancelled or replaced (same transaction => never lost, never twice).
 */
export async function applyCertificateEvent(tx: Tx, event: EventEnvelope): Promise<{ changed: boolean; webhooks: number }> {
  const c = (event.payload as { certificate?: CertificateSnapshotV1 }).certificate;
  if (!c) throw new PermanentEventError(`unexpected event ${event.eventType}`);
  const changed = await projectCertificate(tx, event, c);
  const webhooks = await enqueueWebhooks(tx, event, c);
  return { changed, webhooks };
}
