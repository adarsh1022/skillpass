# Architecture

## 1. Shape

```
                 ┌──────────────┐   staff JWT    ┌──────────────────────────────────────────┐
  React (Vite) ──┤ /svc/* proxy ├──────────────▶ │ workflow-service :4001                   │
                 └──────┬───────┘                │ centers · batches · candidates · rules   │
                        │                        │ eligibility · approvals · audit · auth   │
                        │                        └───────────────┬──────────────────────────┘
                        │                         outbox ──▶ workflow.candidate.certification_approved
                        │                                        ▼
                        │                        ┌──────────────────────────────────────────┐
                        ├──────────────────────▶ │ certificate-service :4002                │
                        │                        │ issue · dedup · cancel/correct/replace   │
                        │                        └───────────────┬──────────────────────────┘
                        │                         outbox ──▶ certificate.issued | revoked | superseded
                        │                         ┌──────────────┴───────────────┐
                        │                         ▼                              ▼
                        │      ┌──────────────────────────────┐  ┌──────────────────────────────┐
  public / QR / partner ┴────▶ │ verification-service :4003   │  │ notification-service :4004   │
                               │ own read model · API keys    │  │ WhatsApp → SMS fallback      │
                               │ Redis rate limit + cache     │  │ retries · idempotent sends   │
                               └──────────────────────────────┘  └──────────────────────────────┘

   Postgres (one instance, 4 isolated DBs)     RabbitMQ (topic exchange skillpass.events)     Redis
```

- **Choreography, not orchestration.** Services react to facts. None calls another
  synchronously on a business path, so a slow or down service delays its consumers' work but
  never fails a user's request in another service.
- **Each service is independently runnable**: its own `package.json`, Prisma schema, migrations,
  `.env`, Dockerfile and health checks. It starts even when its dependencies are down and reports
  that through readiness.
- The only shared code is `packages/contracts` (schemas and names) and `packages/service-kit`
  (logging, config, HTTP, health, AMQP client). Neither holds domain logic or database access.

## 2. Service boundaries and data ownership

| Service | Owns (source of truth) | Database / role | Publishes | Consumes | Redis |
|---|---|---|---|---|---|
| workflow | users and roles, training centers, courses, **versioned rule sets**, batches, candidates, eligibility evaluations, approvals, audit | `skillpass_workflow` / `workflow_svc` | `workflow.*` | — | — |
| certificate | certificates, numbers and verification codes, change requests, audit | `skillpass_certificate` / `certificate_svc` | `certificate.*` | `workflow.candidate.certification_approved` | — |
| verification | **read model** of certificates (a copy, derived only from events), partner API keys, verification logs | `skillpass_verification` / `verification_svc` | — | `certificate.*` | rate limits, lookup cache |
| notification | notifications, delivery attempts | `skillpass_notification` / `notification_svc` | `notification.*` | `certificate.issued`, `certificate.revoked` | — |

Isolation is enforced in the database, not just by convention. `infra/postgres/init` revokes
`CONNECT` from `PUBLIC`, so each role can open only its own database. No service holds another
service's credentials.

Identity lives in workflow-service because officers and center admins are workflow actors.
Other services trust the signed token claims (ADR-009) and never read the `users` table.

## 3. Core flow (happy path)

```
TC admin       workflow                      certificate                verification     notification
  │ create batch, add candidates
  │ submit ──▶ pin ACTIVE rule set vN,
  │            evaluate each candidate,
  │            store results + input snapshot  (DRAFT → SUBMITTED)
District officers A, B ──▶ approve (2 distinct required) (→ DISTRICT_APPROVED)
State officer ──▶ final approve:
                 one TX { batch → STATE_APPROVED,
                          approval row, audit rows,
                          N outbox rows (eligible only) }
                 relay ─ certification_approved ─▶ one TX { inbox row,
                                                    certificate ISSUED v1,
                                                    audit, outbox row }
                                                   relay ─ certificate.issued ─┬─▶ upsert record ─┐
                                                                               └─▶ Notification row, dispatch
Employer scans QR ───────────────────────────────────────────────────────▶ GET verify?code= → VALID
```

## 4. State machines

**Batch** (workflow). Every transition runs in one transaction that first locks the batch row
(`SELECT … FOR UPDATE`), so concurrent decisions on one batch serialise. A request that arrives
after the stage has moved on gets `409`.

```
DRAFT ──submit──▶ SUBMITTED ──k-th distinct district APPROVE──▶ [QUALITY_REVIEW if large] ──▶ DISTRICT_APPROVED ──state APPROVE──▶ STATE_APPROVED
  ▲                  │                                                │                          │
  └── fix + resubmit ┴── RETURN (any stage, with reason) ─▶ RETURNED  └── REJECT (any stage) ─▶ REJECTED (final)
```

- Candidates can be edited only in DRAFT or RETURNED. Each submission is a numbered round:
  candidates, evaluations and approvals belong to a round, so a resubmission needs fresh
  approvals and earlier rounds stay as history. REJECTED is final.
- `requiredDistrictApprovals` (default 2) is stored on the batch. `UNIQUE(batch, round, stage,
  officer)` and `UNIQUE(batch, round, stage, actedBy)` stop anyone counting twice, in person or
  through a hand-over, even when requests race.
- Officers act on batches in their district, or in a district they cover through a hand-over
  that is in force at the moment of acting.
- A batch whose candidate count reaches the course's `qualityReviewMinCandidates` goes to the
  quality team after the district quorum. Every pending stage has a deadline, and overdue
  batches are escalated.

**Rule sets** (workflow): `DRAFT → ACTIVE → RETIRED`. Rules are frozen by a DB trigger once a
set leaves DRAFT. A partial unique index allows one ACTIVE set per course. A batch pins the set
that was ACTIVE at submission, and every evaluation records `ruleSetId`, per-rule results and an
input snapshot. Changing rules never changes a past decision.

**Certificate** (certificate): `ISSUED → REVOKED` (cancellation) or `ISSUED → SUPERSEDED`
(correction/replacement, which issues a new certificate linked by `replacesCertificateId`). An
issued certificate's data is never edited in place. Every change bumps `version`.

**Change request**: `PENDING → APPROVED | REJECTED`. Maker-checker: the reviewer must be a
STATE_OFFICER and must not be the requester, enforced by a DB check as well as the service.
There's at most one PENDING request per certificate.

## 5. Failure handling

| Failure | Behaviour | Mechanism |
|---|---|---|
| RabbitMQ down when a state officer approves | Approval succeeds. Events wait in `outbox_events` and publish on reconnect | Outbox. The relay retries with backoff |
| Relay crashes after publish, before marking published | Event re-published, duplicate dropped by consumer | Inbox PK `(consumer, eventId)` |
| Same candidate approved twice (bug or replayed workflow) | Second issuance rejected | `sourceEventId UNIQUE` + partial unique `(candidateId, courseCode) WHERE status='ISSUED'` |
| Consumer's DB briefly down | Message retried 5–10× with delay, then DLQ | Retry queue (TTL) → DLQ |
| Malformed or unknown-version event | Straight to DLQ. Nothing else is blocked | `parseEvent` → `nack(requeue=false)` |
| Out-of-order certificate events | Read model never regresses | Apply only if `version > stored.version` |
| certificate-service or workflow-service down | Verification still answers from its read model | No synchronous dependency (ADR-007) |
| Redis down | Verification still serves. Rate limiting falls back to a per-instance in-memory limiter. Cache is bypassed | ADR-008 |
| WhatsApp provider failing | Retried with backoff, then SMS fallback, then FAILED + `notification.failed` | DB-driven dispatcher (ADR-016) |
| Two notification workers | Each notification is owned by one worker at a time | `FOR UPDATE SKIP LOCKED` + `lockedUntil` lease |
| Two district officers approve concurrently | Both recorded once; exactly one transition fires | Row lock / optimistic version + unique constraint |
| Process crash mid-request | Transaction rolls back; no half-state | Every state change + audit + outbox row in one DB transaction |

Residual risks are written down, not hidden:
- **At-least-once to providers.** A crash after the provider accepted a message but before the
  attempt row is saved re-sends it. Real providers' idempotency keys would close this. The mocks
  simulate it.
- **Read-model staleness.** Verification is as fresh as the last consumed event, typically
  sub-second. During a broker outage a just-revoked certificate can still show VALID. Responses
  include `asOf` (the record's `projectedAt`) so callers can see this.
- **Single Postgres instance** in dev: one failure domain for all four databases. Production
  would run separate instances. The code needs no change, only a different `DATABASE_URL`.

## 6. Security

- Staff: JWT (HS256, short TTL). RBAC via `requireRole(...)` plus scope checks (center or
  district) in every handler that loads a resource.
- Partners: API keys `spk_<prefix>_<secret>`. Only `sha256(key)` is stored, compared in
  constant time, looked up by prefix, revocable, with a per-key rate limit.
- Public verification: rate-limited per IP. Certificate numbers are random, not sequential,
  so they can't be enumerated. A full name is shown only with the 128-bit QR code. Bulk and
  partner calls are logged in `verification_logs` (IP stored only as a salted hash).
- Audit rows are append-only (trigger) and written in the same transaction as the change.
- Logs redact authorization headers, API keys, passwords and phone numbers.

## 7. Observability

- pino JSON logs with `service`, `requestId`, and for consumers `eventId`, `eventType` and
  `correlationId`. One request can be followed across all four services by `correlationId`.
- `/health/live` and `/health/ready` per service, plus a status panel in the web app.
- RabbitMQ management UI (http://localhost:15672) for queue depth and DLQ inspection.
