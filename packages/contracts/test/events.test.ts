import { describe, expect, it } from 'vitest';
import {
  EventTypes,
  QUEUES,
  createEvent,
  deadLetterQueueName,
  eventCatalog,
  isEvent,
  parseEvent,
  queuesOwnedBy,
  retryQueueName,
  type CertificateSnapshotV1,
} from '../src';

const ids = {
  a: '11111111-1111-4111-8111-111111111111',
  b: '22222222-2222-4222-8222-222222222222',
  c: '33333333-3333-4333-8333-333333333333',
};

const snapshot: CertificateSnapshotV1 = {
  certificateId: ids.a,
  certificateNumber: 'SP-2026-7KQ2-M9XA',
  verificationCode: 'abcdefghijklmnopqrstuv',
  version: 1,
  status: 'ISSUED',
  issuanceReason: 'INITIAL',
  holderName: 'Asha Verma',
  candidateId: ids.b,
  courseCode: 'ELEC-101',
  courseName: 'Electrician Level 1',
  trainingCenterName: 'Pune Skills Centre',
  batchId: ids.c,
  issuedAt: '2026-11-28T10:00:00.000Z',
  revokedAt: null,
  revocationReason: null,
  replacesCertificateId: null,
  replacesCertificateNumber: null,
  supersededByCertificateId: null,
  supersededByCertificateNumber: null,
};

describe('createEvent', () => {
  it('builds a valid envelope from the catalog', () => {
    const evt = createEvent(
      EventTypes.CertificateIssued,
      { certificate: snapshot, recipientPhone: '+919876543210' },
      { aggregateId: ids.a, correlationId: 'req-1' },
    );
    expect(evt.eventVersion).toBe(1);
    expect(evt.producer).toBe('certificate-service');
    expect(evt.aggregateType).toBe('certificate');
    expect(parseEvent(JSON.stringify(evt))).toMatchObject({ ok: true });
  });

  it('rejects an invalid payload at the producer (fails the business transaction)', () => {
    expect(() =>
      createEvent(
        EventTypes.CertificateIssued,
        { certificate: snapshot, recipientPhone: '98765' },
        { aggregateId: ids.a, correlationId: 'req-1' },
      ),
    ).toThrow();
  });
});

describe('parseEvent', () => {
  const valid = () =>
    createEvent(
      EventTypes.CertificateRevoked,
      { certificate: { ...snapshot, version: 2, status: 'REVOKED' }, recipientPhone: '+919876543210', changeRequestId: ids.c },
      { aggregateId: ids.a, correlationId: 'req-2' },
    );

  it('rejects non-JSON', () => {
    expect(parseEvent(Buffer.from('{oops'))).toMatchObject({ ok: false, reason: 'INVALID_JSON' });
  });

  it('rejects unknown event types', () => {
    expect(parseEvent({ ...valid(), eventType: 'certificate.exploded' })).toMatchObject({
      ok: false,
      reason: 'UNKNOWN_EVENT_TYPE',
    });
  });

  it('rejects unsupported versions instead of guessing', () => {
    expect(parseEvent({ ...valid(), eventVersion: 2 })).toMatchObject({ ok: false, reason: 'UNSUPPORTED_VERSION' });
  });

  it('rejects envelopes with extra fields', () => {
    expect(parseEvent({ ...valid(), sneaky: true })).toMatchObject({ ok: false, reason: 'INVALID_ENVELOPE' });
  });

  it('rejects payloads that do not match the schema', () => {
    const evt = valid();
    expect(parseEvent({ ...evt, payload: { ...evt.payload, certificate: { ...snapshot, version: 0 } } })).toMatchObject({
      ok: false,
      reason: 'INVALID_PAYLOAD',
    });
  });

  it('narrows with isEvent', () => {
    const res = parseEvent(valid());
    if (!res.ok) throw new Error('expected ok');
    expect(isEvent(res.event, EventTypes.CertificateRevoked)).toBe(true);
    expect(isEvent(res.event, EventTypes.CertificateIssued)).toBe(false);
  });
});

describe('topology', () => {
  it('every bound event type exists in the catalog', () => {
    for (const q of Object.values(QUEUES)) {
      for (const b of q.bindings) expect(eventCatalog[b]).toBeDefined();
    }
  });

  it('every queue has exactly one owner and derived retry/DLQ names', () => {
    expect(queuesOwnedBy('certificate-service').map((q) => q.name)).toEqual(['certificate-service.issuance']);
    expect(queuesOwnedBy('workflow-service')).toEqual([]);
    expect(retryQueueName('x')).toBe('x.retry');
    expect(deadLetterQueueName('x')).toBe('x.dlq');
  });
});
