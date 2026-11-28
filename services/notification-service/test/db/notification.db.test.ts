/**
 * notification-service against a REAL PostgreSQL 16 with stand-in providers that fail, time out
 * (while actually delivering), report delivery late and go offline. The providers' own records
 * are the ground truth for "how many messages reached this phone".
 */
import { randomUUID } from 'node:crypto';
import { EventTypes, createEvent, parseEvent, type CertificateSnapshotV1, type EventEnvelope } from '@skillpass/contracts';
import { createLogger, processOnce } from '@skillpass/service-kit';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createPrismaClient, type Db } from '../../src/db';
import { Dispatcher, createNotificationFromEvent, type DeliveryPolicy } from '../../src/delivery/dispatcher';
import { MockProvider, type MockBehaviour } from '../../src/delivery/providers';

const logger = createLogger({ service: 'notification-db-test', level: 'silent' });
const CONSUMER = 'notification-service.dispatch';
const policy: DeliveryPolicy = { whatsappMaxAttempts: 3, smsMaxAttempts: 5, retryBaseDelayMs: 1, providerTimeoutMs: 20, leaseMs: 30_000 };

let db: Db;
beforeAll(() => {
  db = createPrismaClient(inject('databaseUrl'), logger);
});
afterAll(async () => {
  await db?.$disconnect();
});

/** Deterministic PRNG so the "random" failures are reproducible run to run. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function issuedEvent(phone: string, type: typeof EventTypes.CertificateIssued | typeof EventTypes.CertificateRevoked = EventTypes.CertificateIssued) {
  const c: CertificateSnapshotV1 = {
    certificateId: randomUUID(),
    certificateNumber: `SP-2026-${randomUUID().slice(0, 4).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`,
    verificationCode: 'abcdefghijklmnopqrstuv',
    version: type === EventTypes.CertificateIssued ? 1 : 2,
    status: type === EventTypes.CertificateIssued ? 'ISSUED' : 'REVOKED',
    issuanceReason: 'INITIAL',
    holderName: 'Asha Verma',
    candidateId: randomUUID(),
    courseCode: 'ELEC-101',
    courseName: 'Electrician Level 1',
    trainingCenterName: 'Pune Skills Centre',
    batchId: randomUUID(),
    issuedAt: '2026-11-28T10:00:00.000Z',
    revokedAt: type === EventTypes.CertificateIssued ? null : '2026-11-28T11:00:00.000Z',
    revocationReason: type === EventTypes.CertificateIssued ? null : 'Fake',
    replacesCertificateId: null,
    replacesCertificateNumber: null,
    supersededByCertificateId: null,
    supersededByCertificateNumber: null,
  };
  return type === EventTypes.CertificateIssued
    ? createEvent(EventTypes.CertificateIssued, { certificate: c, recipientPhone: phone }, { aggregateId: c.certificateId, correlationId: 'corr-notify' })
    : createEvent(EventTypes.CertificateRevoked, { certificate: c, recipientPhone: phone, changeRequestId: randomUUID() }, { aggregateId: c.certificateId, correlationId: 'corr-notify' });
}

const consume = (e: EventEnvelope) => processOnce(db, CONSUMER, e, async (tx) => void (await createNotificationFromEvent(tx, e, 'http://localhost:4002/api/v1/public/certificates')));

function providers(wa: Partial<MockBehaviour>, sms: Partial<MockBehaviour>, seed = 42) {
  const random = mulberry32(seed);
  return {
    WHATSAPP: new MockProvider('WHATSAPP', { failure: 'none', timeout: 'none', offline: false, ...wa }, random),
    SMS: new MockProvider('SMS', { failure: 'none', timeout: 'none', offline: false, ...sms }, random),
  };
}

async function drain(dispatchers: Dispatcher[], maxRounds = 200) {
  for (let i = 0; i < maxRounds; i++) {
    const worked = (await Promise.all(dispatchers.map((d) => d.runOnce()))).reduce((a, b) => a + b, 0);
    const pending = await db.notification.count({ where: { status: 'PENDING' } });
    if (pending === 0) return;
    if (worked === 0) await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('notifications still pending');
}

describe('M4: a 75-candidate batch with unreliable providers', () => {
  it('every candidate ends up with exactly ONE message (WhatsApp, or SMS when WhatsApp keeps failing)', async () => {
    const p = providers({ failure: 'rate:0.3', timeout: 'rate:0.25' }, { failure: 'rate:0.2' }, 7);
    const phones = Array.from({ length: 75 }, (_, i) => `+91987654${String(i).padStart(4, '0')}`);
    const events = phones.map((ph) => issuedEvent(ph));
    for (const e of events) await consume(e);
    for (const e of events.slice(0, 20)) expect(await consume(e)).toBe('duplicate'); // redelivered events
    expect(await db.notification.count({ where: { sourceEventId: { in: events.map((e) => e.eventId) } } })).toBe(75);

    await drain([new Dispatcher({ db, providers: p, policy, logger })]);

    const rows = await db.notification.findMany({ where: { sourceEventId: { in: events.map((e) => e.eventId) } } });
    expect(rows.every((r) => r.status === 'DELIVERED')).toBe(true);
    for (const ph of phones) expect(p.WHATSAPP.deliveriesTo(ph) + p.SMS.deliveriesTo(ph)).toBe(1);
    // the unreliability really happened: fallbacks, timeouts with late delivery reports
    expect(rows.some((r) => r.deliveredVia === 'SMS')).toBe(true);
    const late = await db.deliveryAttempt.count({ where: { error: 'late delivery report for an earlier attempt' } });
    expect(late).toBeGreaterThan(0);
    // and it is traceable: one delivered event per notification, correlated to the approval
    const delivered = (await db.outboxEvent.findMany({ where: { eventType: EventTypes.NotificationDelivered } })).map((o) => parseEvent(o.envelope));
    expect(delivered.filter((d) => d.ok && d.event.correlationId === 'corr-notify').length).toBeGreaterThanOrEqual(75);
  });
});

describe('dispatcher safety', () => {
  it('two dispatchers working at once never send the same attempt twice', async () => {
    const p = providers({ failure: 'rate:0.5' }, {}, 99);
    const events = Array.from({ length: 30 }, (_, i) => issuedEvent(`+91912345${String(i).padStart(4, '0')}`));
    for (const e of events) await consume(e);
    await drain([new Dispatcher({ db, providers: p, policy, logger }), new Dispatcher({ db, providers: p, policy, logger })]);
    const ids = (await db.notification.findMany({ where: { sourceEventId: { in: events.map((e) => e.eventId) } } })).map((n) => n.id);
    const attempts = await db.deliveryAttempt.count({ where: { notificationId: { in: ids } } });
    // every provider call was recorded exactly once (unique per notification/channel/attempt)
    expect(attempts).toBe(p.WHATSAPP.calls + p.SMS.calls);
    for (const e of events) {
      const ph = (e.payload as { recipientPhone: string }).recipientPhone;
      expect(p.WHATSAPP.deliveriesTo(ph) + p.SMS.deliveriesTo(ph)).toBe(1);
    }
  });

  it('WhatsApp offline -> SMS delivers; both down -> FAILED with notification.failed', async () => {
    const p1 = providers({ offline: true }, {});
    const e1 = issuedEvent('+919000000001');
    await consume(e1);
    await drain([new Dispatcher({ db, providers: p1, policy, logger })]);
    expect(await db.notification.findFirst({ where: { sourceEventId: e1.eventId } })).toMatchObject({ status: 'DELIVERED', deliveredVia: 'SMS' });

    const p2 = providers({ offline: true }, { offline: true });
    const e2 = issuedEvent('+919000000002');
    await consume(e2);
    await drain([new Dispatcher({ db, providers: p2, policy, logger })]);
    const n = await db.notification.findFirstOrThrow({ where: { sourceEventId: e2.eventId } });
    expect(n).toMatchObject({ status: 'FAILED', smsAttempts: policy.smsMaxAttempts });
    expect(await db.outboxEvent.count({ where: { eventType: EventTypes.NotificationFailed, aggregateId: n.id } })).toBe(1);
  });

  it('a cancellation is announced with its own template', async () => {
    const p = providers({}, {});
    const e = issuedEvent('+919000000003', EventTypes.CertificateRevoked);
    await consume(e);
    await drain([new Dispatcher({ db, providers: p, policy, logger })]);
    const [msg] = [...p.WHATSAPP.delivered.values()];
    expect(msg!.body).toMatch(/has been cancelled and is no longer valid/);
  });
});

