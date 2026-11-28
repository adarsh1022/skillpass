import { randomUUID } from 'node:crypto';
import { EventTypes, createEvent, type CertificateSnapshotV1, type QueueDefinition } from '@skillpass/contracts';

export function snapshot(overrides: Partial<CertificateSnapshotV1> = {}): CertificateSnapshotV1 {
  return {
    certificateId: '11111111-1111-4111-8111-111111111111',
    certificateNumber: 'SP-2026-7KQ2-M9XA',
    verificationCode: 'abcdefghijklmnopqrstuv',
    version: 1,
    status: 'ISSUED',
    issuanceReason: 'INITIAL',
    holderName: 'Asha Verma',
    candidateId: '22222222-2222-4222-8222-222222222222',
    courseCode: 'ELEC-101',
    courseName: 'Electrician Level 1',
    trainingCenterName: 'Pune Skills Centre',
    batchId: '33333333-3333-4333-8333-333333333333',
    issuedAt: '2026-11-28T10:00:00.000Z',
    revokedAt: null,
    revocationReason: null,
    replacesCertificateId: null,
    replacesCertificateNumber: null,
    supersededByCertificateId: null,
    supersededByCertificateNumber: null,
    ...overrides,
  };
}

export function issuedEvent(correlationId = 'req-test-1', eventId: string = randomUUID()) {
  return createEvent(
    EventTypes.CertificateIssued,
    { certificate: snapshot(), recipientPhone: '+919876543210' },
    { aggregateId: snapshot().certificateId, correlationId, eventId },
  );
}

export const testQueue: QueueDefinition = {
  name: 'test-service.work',
  owner: 'verification-service',
  bindings: [EventTypes.CertificateIssued],
  maxRetries: 3,
  retryDelayMs: 1_000,
  prefetch: 5,
};
