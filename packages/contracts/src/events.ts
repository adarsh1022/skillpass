import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { eventEnvelopeSchema, type ServiceName } from './envelope';

/** Routing keys. Format: <producing-domain>.<aggregate>.<past-tense-fact> */
export const EventTypes = {
  CandidateCertificationApproved: 'workflow.candidate.certification_approved',
  BatchRejected: 'workflow.batch.rejected',
  CertificateIssued: 'certificate.issued',
  CertificateRevoked: 'certificate.revoked',
  CertificateSuperseded: 'certificate.superseded',
  NotificationDelivered: 'notification.delivered',
  NotificationFailed: 'notification.failed',
} as const;
export type EventType = (typeof EventTypes)[keyof typeof EventTypes];

const uuid = z.string().uuid();
const isoDateTime = z.string().datetime({ offset: true });
/** E.164, e.g. +919876543210 */
export const phoneE164 = z.string().regex(/^\+[1-9]\d{7,14}$/, 'must be E.164, e.g. +919876543210');

// ---------------------------------------------------------------- workflow-service

/** One event per eligible candidate, written to the outbox in the same transaction as the
 *  state-level final approval. Carries everything the certificate needs (event-carried
 *  state transfer), so certificate-service never calls workflow-service synchronously. */
export const candidateCertificationApprovedV1 = z
  .object({
    approvalId: uuid,
    batchId: uuid,
    batchCode: z.string().min(1),
    trainingCenterId: uuid,
    trainingCenterCode: z.string().min(1),
    trainingCenterName: z.string().min(1),
    districtCode: z.string().min(1),
    candidateId: uuid,
    enrollmentNo: z.string().min(1),
    candidateName: z.string().min(1),
    candidatePhone: phoneE164,
    courseCode: z.string().min(1),
    courseName: z.string().min(1),
    ruleSetId: uuid,
    ruleSetVersion: z.number().int().positive(),
    evaluationId: uuid,
    approvedAt: isoDateTime,
    approvedByUserId: uuid,
  })
  .strict();

export const batchRejectedV1 = z
  .object({
    batchId: uuid,
    batchCode: z.string().min(1),
    trainingCenterId: uuid,
    stage: z.enum(['DISTRICT', 'QUALITY', 'STATE']),
    reason: z.string().min(1),
    rejectedByUserId: uuid,
    rejectedAt: isoDateTime,
  })
  .strict();

// ---------------------------------------------------------------- certificate-service

/** Full certificate state at `version`. Every certificate.* event carries the whole snapshot so
 *  the verification read model can be rebuilt from any event and can ignore stale ones
 *  (apply only if snapshot.version > stored version). */
export const certificateSnapshotV1 = z
  .object({
    certificateId: uuid,
    certificateNumber: z.string().min(1),
    verificationCode: z.string().min(16),
    version: z.number().int().positive(),
    status: z.enum(['ISSUED', 'REVOKED', 'SUPERSEDED']),
    issuanceReason: z.enum(['INITIAL', 'CORRECTION', 'REPLACEMENT']),
    holderName: z.string().min(1),
    candidateId: uuid,
    courseCode: z.string().min(1),
    courseName: z.string().min(1),
    trainingCenterName: z.string().min(1),
    batchId: uuid,
    issuedAt: isoDateTime,
    revokedAt: isoDateTime.nullable(),
    revocationReason: z.string().nullable(),
    replacesCertificateId: uuid.nullable(),
    replacesCertificateNumber: z.string().nullable(),
    supersededByCertificateId: uuid.nullable(),
    supersededByCertificateNumber: z.string().nullable(),
  })
  .strict();
export type CertificateSnapshotV1 = z.infer<typeof certificateSnapshotV1>;

export const certificateIssuedV1 = z
  .object({
    certificate: certificateSnapshotV1,
    /** For notification-service only. verification-service MUST NOT persist it. */
    recipientPhone: phoneE164,
  })
  .strict();

export const certificateRevokedV1 = z
  .object({
    certificate: certificateSnapshotV1,
    recipientPhone: phoneE164,
    changeRequestId: uuid,
  })
  .strict();

export const certificateSupersededV1 = z
  .object({
    certificate: certificateSnapshotV1,
    changeRequestId: uuid,
    changeType: z.enum(['CORRECTION', 'REPLACEMENT']),
  })
  .strict();

// ---------------------------------------------------------------- notification-service

export const notificationDeliveredV1 = z
  .object({
    notificationId: uuid,
    sourceEventId: uuid,
    template: z.string().min(1),
    channel: z.enum(['WHATSAPP', 'SMS']),
    totalAttempts: z.number().int().positive(),
  })
  .strict();

export const notificationFailedV1 = z
  .object({
    notificationId: uuid,
    sourceEventId: uuid,
    template: z.string().min(1),
    totalAttempts: z.number().int().positive(),
    lastError: z.string(),
  })
  .strict();

// ---------------------------------------------------------------- catalog

interface CatalogEntry {
  version: number;
  producer: ServiceName;
  aggregateType: string;
  schema: z.ZodTypeAny;
}

export const eventCatalog = {
  [EventTypes.CandidateCertificationApproved]: {
    version: 1,
    producer: 'workflow-service',
    aggregateType: 'candidate',
    schema: candidateCertificationApprovedV1,
  },
  [EventTypes.BatchRejected]: {
    version: 1,
    producer: 'workflow-service',
    aggregateType: 'batch',
    schema: batchRejectedV1,
  },
  [EventTypes.CertificateIssued]: {
    version: 1,
    producer: 'certificate-service',
    aggregateType: 'certificate',
    schema: certificateIssuedV1,
  },
  [EventTypes.CertificateRevoked]: {
    version: 1,
    producer: 'certificate-service',
    aggregateType: 'certificate',
    schema: certificateRevokedV1,
  },
  [EventTypes.CertificateSuperseded]: {
    version: 1,
    producer: 'certificate-service',
    aggregateType: 'certificate',
    schema: certificateSupersededV1,
  },
  [EventTypes.NotificationDelivered]: {
    version: 1,
    producer: 'notification-service',
    aggregateType: 'notification',
    schema: notificationDeliveredV1,
  },
  [EventTypes.NotificationFailed]: {
    version: 1,
    producer: 'notification-service',
    aggregateType: 'notification',
    schema: notificationFailedV1,
  },
} as const satisfies Record<EventType, CatalogEntry>;

export type EventPayload<T extends EventType> = z.infer<(typeof eventCatalog)[T]['schema']>;

export interface EventEnvelope<T extends EventType = EventType> {
  eventId: string;
  eventType: T;
  eventVersion: number;
  occurredAt: string;
  producer: ServiceName;
  aggregateType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  payload: EventPayload<T>;
}

export interface CreateEventMeta {
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt?: Date;
  eventId?: string;
}

/** Builds a validated envelope. Producers call this before writing to their outbox, so an
 *  invalid event fails the business transaction instead of poisoning consumers later. */
export function createEvent<T extends EventType>(
  eventType: T,
  payload: EventPayload<T>,
  meta: CreateEventMeta,
): EventEnvelope<T> {
  const entry = eventCatalog[eventType];
  const envelope = {
    eventId: meta.eventId ?? randomUUID(),
    eventType,
    eventVersion: entry.version,
    occurredAt: (meta.occurredAt ?? new Date()).toISOString(),
    producer: entry.producer,
    aggregateType: entry.aggregateType,
    aggregateId: meta.aggregateId,
    correlationId: meta.correlationId,
    ...(meta.causationId ? { causationId: meta.causationId } : {}),
    payload: entry.schema.parse(payload) as EventPayload<T>,
  };
  eventEnvelopeSchema.parse(envelope);
  return envelope;
}

export type ParseEventResult =
  | { ok: true; event: EventEnvelope }
  | {
      ok: false;
      reason: 'INVALID_JSON' | 'INVALID_ENVELOPE' | 'UNKNOWN_EVENT_TYPE' | 'UNSUPPORTED_VERSION' | 'INVALID_PAYLOAD';
      detail: string;
    };

/** Consumer-side validation. Any non-ok result is a permanent failure: the message goes
 *  straight to the DLQ (retrying cannot fix a malformed message). */
export function parseEvent(raw: Buffer | string | unknown): ParseEventResult {
  let data: unknown = raw;
  if (Buffer.isBuffer(raw) || typeof raw === 'string') {
    try {
      data = JSON.parse(raw.toString());
    } catch (err) {
      return { ok: false, reason: 'INVALID_JSON', detail: (err as Error).message };
    }
  }
  const env = eventEnvelopeSchema.safeParse(data);
  if (!env.success) return { ok: false, reason: 'INVALID_ENVELOPE', detail: env.error.message };

  const entry = (eventCatalog as Record<string, CatalogEntry>)[env.data.eventType];
  if (!entry) return { ok: false, reason: 'UNKNOWN_EVENT_TYPE', detail: env.data.eventType };
  if (env.data.eventVersion !== entry.version) {
    return {
      ok: false,
      reason: 'UNSUPPORTED_VERSION',
      detail: `${env.data.eventType} v${env.data.eventVersion} (supported: v${entry.version})`,
    };
  }
  const payload = entry.schema.safeParse(env.data.payload);
  if (!payload.success) return { ok: false, reason: 'INVALID_PAYLOAD', detail: payload.error.message };

  return { ok: true, event: { ...env.data, payload: payload.data } as EventEnvelope };
}

/** Narrowing helper for consumers: `if (isEvent(e, EventTypes.CertificateIssued)) e.payload...` */
export function isEvent<T extends EventType>(event: EventEnvelope, type: T): event is EventEnvelope<T> {
  return event.eventType === type;
}
