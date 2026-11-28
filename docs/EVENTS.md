# Event catalog and contracts

The source of truth is code: [`packages/contracts/src/events.ts`](../packages/contracts/src/events.ts)
(zod schemas) and [`topology.ts`](../packages/contracts/src/topology.ts) (queues). This page
explains them. If the two disagree, the code wins and this page is wrong.

## Envelope

Every message is JSON with this envelope (`.strict()`: unknown fields are rejected):

| Field | Type | Meaning |
|---|---|---|
| `eventId` | uuid | Globally unique. **The consumer idempotency key** (inbox primary key). Equals `outbox_events.id`. |
| `eventType` | string | e.g. `certificate.issued`. Also the RabbitMQ routing key. |
| `eventVersion` | int | Payload schema version. |
| `occurredAt` | ISO-8601 | When the fact happened (the producer's transaction time). |
| `producer` | enum | The service that owns the fact. |
| `aggregateType` / `aggregateId` | string | The entity the fact is about. |
| `correlationId` | string ≤128 | The originating HTTP `X-Request-Id`; copied onto every downstream event and log line. |
| `causationId` | string? | The `eventId` that caused this event, if any. |
| `payload` | object | Validated against the schema for (`eventType`, `eventVersion`). |

Message properties: `persistent: true`, `contentType: application/json`, `messageId = eventId`,
`type = eventType`, header `x-correlation-id`.

## Catalog

| Event (routing key) | v | Producer | Aggregate | Consumers | Emitted when |
|---|---|---|---|---|---|
| `workflow.candidate.certification_approved` | 1 | workflow | candidate | certificate | State officer gives final approval to a batch: **one event per eligible candidate**, written to the outbox in the same transaction. |
| `workflow.batch.rejected` | 1 | workflow | batch | — (none yet; audit/notification later) | A district or state officer rejects a batch. |
| `certificate.issued` | 1 | certificate | certificate | verification, notification | A certificate is created: initial issuance, or the new certificate from a correction/replacement. |
| `certificate.revoked` | 1 | certificate | certificate | verification, notification | An approved CANCELLATION change request. |
| `certificate.superseded` | 1 | certificate | certificate | verification | The old certificate in an approved CORRECTION/REPLACEMENT. Always written in the same transaction as the `certificate.issued` for its replacement. |
| `notification.delivered` | 1 | notification | notification | — (observability) | A message reached the recipient on some channel. |
| `notification.failed` | 1 | notification | notification | — (observability) | WhatsApp and SMS attempts are both exhausted. |

### Payloads (v1)

**`workflow.candidate.certification_approved`**: event-carried state transfer. certificate-service
never calls workflow-service.

```jsonc
{
  "approvalId": "uuid",            // BatchApproval row of the STATE decision
  "batchId": "uuid", "batchCode": "PUN-ELEC-2026-01",
  "trainingCenterId": "uuid", "trainingCenterCode": "TC-PUN-01", "trainingCenterName": "Pune Skills Centre",
  "districtCode": "MH-PUN",
  "candidateId": "uuid", "enrollmentNo": "E-0001",
  "candidateName": "Asha Verma", "candidatePhone": "+919876543210",
  "courseCode": "ELEC-101", "courseName": "Electrician Level 1",
  "ruleSetId": "uuid", "ruleSetVersion": 3, "evaluationId": "uuid",
  "approvedAt": "2026-11-28T10:00:00.000Z", "approvedByUserId": "uuid"
}
```

**`workflow.batch.rejected`**: `{ batchId, batchCode, trainingCenterId, stage: DISTRICT|QUALITY|STATE, reason, rejectedByUserId, rejectedAt }`

**Certificate snapshot** (embedded in every `certificate.*` event as `certificate`):

```jsonc
{
  "certificateId": "uuid", "certificateNumber": "SP-2026-7KQ2-M9XA",
  "verificationCode": "<22+ char base64url, 128-bit>",
  "version": 1,                       // strictly increasing per certificate
  "status": "ISSUED|REVOKED|SUPERSEDED",
  "issuanceReason": "INITIAL|CORRECTION|REPLACEMENT",
  "holderName": "Asha Verma", "candidateId": "uuid",
  "courseCode": "ELEC-101", "courseName": "Electrician Level 1",
  "trainingCenterName": "Pune Skills Centre", "batchId": "uuid",
  "issuedAt": "ISO", "revokedAt": "ISO|null", "revocationReason": "string|null",
  "replacesCertificateId": "uuid|null", "replacesCertificateNumber": "string|null",
  "supersededByCertificateId": "uuid|null", "supersededByCertificateNumber": "string|null"
}
```

- `certificate.issued`: `{ certificate, recipientPhone }`
- `certificate.revoked`: `{ certificate, recipientPhone, changeRequestId }`
- `certificate.superseded`: `{ certificate, changeRequestId, changeType: CORRECTION|REPLACEMENT }`

`recipientPhone` exists only for notification-service. verification-service must not store it
(its schema has no column for it).

**`notification.delivered`**: `{ notificationId, sourceEventId, template, channel: WHATSAPP|SMS, totalAttempts }`
**`notification.failed`**: `{ notificationId, sourceEventId, template, totalAttempts, lastError }`

## Delivery guarantees

| Concern | Guarantee | Mechanism |
|---|---|---|
| Lost events | None lost once the producer's DB transaction commits | Transactional outbox + relay with publisher confirms; a row is marked published only after the broker confirms it (ADR-004) |
| Duplicates | Delivered **at least once**; processed **effectively once** | Inbox row (`processed_events`, PK `(consumer, eventId)`) inserted in the same transaction as the side effects, plus business unique constraints (ADR-005) |
| Ordering | **Not guaranteed** (retries reorder) | Projections apply a snapshot only if `version >` stored version. Other consumers are commutative or idempotent. |
| Poison messages | Never block a queue | Schema or version failure → republished to `<queue>.dlq` immediately with `x-skillpass-dlq-reason` / `x-skillpass-dlq-error` headers, then acked. If that republish fails: `nack(requeue=false)` (queue dead-lettering) (ADR-022) |
| Transient failures | Retried with delay, then parked | Publish to `<queue>.retry` (TTL) with `x-skillpass-retry-count`+1 and `x-skillpass-last-error`, wait for the confirm, then ack the original. After `maxRetries` → DLQ (`RETRIES_EXHAUSTED`). A handler throwing `PermanentEventError` → DLQ (`PERMANENT_FAILURE`) without retries |
| Causation | Every event emitted while handling an event links to it | Handlers run in a correlation context. `enqueueEvent` copies `correlationId` and sets `causationId = <handled eventId>` |

Implementation: `packages/service-kit/src/{outbox,consumer,inbox}.ts`. The relay locks a batch
with `FOR UPDATE SKIP LOCKED` (failed rows are tried after fresh ones, so nothing blocks the
head), publishes with confirms, and sets `publishedAt` in the same transaction. A stored
envelope that no longer validates is never published. It's marked failed and logged instead.

## Topology

One durable topic exchange: **`skillpass.events`**. Each consumer queue is owned and declared by
exactly one service, which also declares its retry queue and DLQ on startup (idempotent):

| Queue | Owner | Bindings | maxRetries | retry delay |
|---|---|---|---|---|
| `certificate-service.issuance` | certificate | `workflow.candidate.certification_approved` | 5 | 5 s |
| `verification-service.projection` | verification | `certificate.issued`, `certificate.revoked`, `certificate.superseded` | 10 | 3 s |
| `notification-service.dispatch` | notification | `certificate.issued`, `certificate.revoked` | 5 | 5 s |

```
            publish (routing key = eventType)
producer ──────────────────────────────▶ [skillpass.events] ──binding──▶ <q> ──▶ consumer
                                                                         ▲  │
                              TTL expires, dead-letters back to <q> ─────┘  │ transient error:
                                                       <q>.retry ◀─────────┤ republish, ack original
                                                       <q>.dlq   ◀─────────┘ permanent error / retries exhausted
```

Queues are declared even before their consumer logic exists, so events published early are
retained rather than dropped.

## Versioning policy

1. **Additive, optional changes** (a new optional field) keep the version. Consumers ignore
   fields they don't know only inside `payload`. The envelope stays strict.
2. **Breaking changes** (rename, remove, type change, new required field) create `vN+1`. The
   producer publishes both versions until every consumer is upgraded, then stops `vN`.
3. A consumer receiving a version it doesn't support sends it to the DLQ (`UNSUPPORTED_VERSION`).
   It never guesses. After the consumer is upgraded, DLQ messages can be replayed.
4. Routing keys never change meaning. A different fact gets a different event type.
