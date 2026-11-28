# Architecture decision log

Each entry gives the decision, why it was made, and what it costs. Add new decisions at the end.
Don't rewrite old ones; supersede them.

### ADR-001 Four services, choreographed by events
**Decision.** workflow, certificate, verification and notification are separate processes with
separate databases. They communicate only through events on RabbitMQ. There's no synchronous
service-to-service call on any business path, and no HTTP endpoint creates a certificate.
**Why.** Issuance has to follow from an approval, and a down consumer must not fail an
approval. Without a "create certificate" endpoint, an authorized approval event is the only way to get one.
**Cost.** Eventual consistency. A certificate appears milliseconds to seconds after approval,
and the UI has to poll or show "processing". Debugging needs correlation IDs (ADR-019).

### ADR-002 npm-workspaces monorepo; two small shared packages
**Decision.** No Nx or Turborepo. Shared code is limited to `@skillpass/contracts` (zod schemas,
event and queue names) and `@skillpass/service-kit` (logger, config, HTTP basics, health, AMQP
client). Domain logic and DB access are never shared.
**Why.** Shared contracts stop schema drift. Shared plumbing stops four slightly different
retry loops. Keeping domain code out of the shared packages is what keeps the services
genuinely separate instead of a monolith split into folders.
**Cost.** Changing a contract touches several services in one PR. That's fine at this scale,
and the versioning policy in EVENTS.md covers independent rollout.

### ADR-003 Database per service, enforced by Postgres roles
**Decision.** One Postgres instance (for the hackathon) with four databases and four login
roles. `CONNECT` is revoked from `PUBLIC`, so each role reaches only its own database.
**Why.** Ownership enforced by the database rather than by convention. Nobody can "just join" another
service's table.
**Cost.** One instance is one failure domain. In production the four databases move to separate
instances by changing only `DATABASE_URL`.

### ADR-004 Transactional outbox with a polling relay
**Decision.** Producers insert the event envelope into `outbox_events` in the same transaction
as the state change. A relay loop in the same process claims unpublished rows
(`FOR UPDATE SKIP LOCKED`), publishes with **publisher confirms**, and sets `publishedAt` only
after the confirm.
**Why.** "Commit, then publish" loses events if the process dies in between. "Publish, then
commit" emits events for changes that rolled back. The outbox removes both dual-write failures.
**Cost.** At-least-once publishing, so duplicates are possible and consumers must be idempotent
(ADR-005). Adds 0–500 ms of latency, which is fine here. Change-data-capture (Debezium) would
remove polling but is too much infrastructure for 5 hours.

### ADR-005 Idempotent consumers: inbox table + business unique constraints
**Decision.** Every handler runs in one DB transaction that first inserts
`processed_events(consumer, eventId)`. A primary-key conflict means "already processed", so the
handler acks and does nothing. The message is acked only **after** commit. Business invariants
are also enforced by unique constraints, for example `certificates.sourceEventId UNIQUE` and
one ISSUED certificate per (candidate, course).
**Why.** The inbox handles redelivery. Constraints handle bugs, such as the same approval
emitted twice with different eventIds. Two independent layers.
**Cost.** One extra insert per message. The inbox grows without bound and needs a retention job
(rows older than the maximum redelivery window can be deleted). That job is noted, not built.

### ADR-006 Retry queue with TTL plus a dead-letter queue per consumer queue
**Decision.** For each queue `q`: `q.retry` (fixed `x-message-ttl`, dead-letters back to `q`)
and `q.dlq`. Transient errors republish to `q.retry` with an incremented
`x-skillpass-retry-count` header and ack the original. After `maxRetries` the message goes to
`q.dlq`. Permanent errors (invalid JSON, schema, unknown version) go straight to the DLQ via
`nack(requeue=false)`.
**Why.** `nack(requeue=true)` hot-loops a failing message and blocks the queue. A fixed TTL per
queue avoids the head-of-line problem of per-message TTLs. The DLQ keeps failures visible and
replayable instead of losing them.
**Cost.** Delay is fixed, not exponential. Exponential backoff would need several retry queues
or the delayed-message plugin.

### ADR-007 Verification has its own read model (event-carried state transfer)
**Decision.** Every `certificate.*` event carries the full certificate snapshot plus a strictly
increasing `version`. verification-service upserts its own `certificate_records`, applying an
event only if `version > stored.version`. It never calls certificate-service.
**Why.** "Independent verification availability". Verification keeps working with the
certificate and workflow services down, and even with RabbitMQ down (reads continue, updates
pause). Version-guarded upserts make out-of-order and duplicate events harmless. A late
`issued` can't resurrect a revoked certificate.
**Cost.** Data is duplicated, and staleness is bounded by consumer lag. Responses expose `asOf`
for this reason. The read model can be rebuilt by replaying events, but there's no replay
tooling yet (stretch goal).

### ADR-008 Redis fixed-window rate limiting with an in-memory fallback
**Decision.** `INCR key; EXPIRE key 60 NX` per (API key | client IP) per minute. If Redis is
unavailable, fall back to a per-instance in-memory limiter with the same limits, log it, and
show `redis: down` in readiness. The verification cache in Redis is optional: on a miss or
error, read Postgres. Cache entries are deleted when a revoked or superseded event is projected.
**Why.** A Redis outage shouldn't make verification unavailable (that's fail-closed) or
unlimited (that's fail-open). Per-instance limits are a safe middle ground.
**Cost.** With N instances and Redis down, the effective limit is N times the configured limit.
A fixed window allows up to 2× bursts at window edges. Acceptable for this use.

### ADR-009 Staff auth: JWT HS256 from workflow-service, verified locally everywhere
**Decision.** workflow-service owns users and issues short-lived JWTs (`sub`, `role`,
`trainingCenterId?`, `districtCode?`). Every service verifies them locally with a shared
`JWT_SECRET`. Partners use API keys (ADR-014), not JWTs. Passwords are hashed with
`node:crypto` scrypt, which avoids a bcrypt native dependency.
**Why.** No runtime dependency on an auth service, and nothing extra to deploy.
**Cost.** With a shared secret, any service could mint tokens. Upgrade path: RS256 with the
private key only in workflow-service and the public key or JWKS everywhere else. There's no
refresh token or revocation list, so the TTL bounds exposure.

### ADR-010 Versioned, immutable eligibility rules pinned per batch
**Decision.** A rule set is a row `(courseCode, version)` with `DRAFT → ACTIVE → RETIRED`.
Rules are frozen by a trigger once a set leaves DRAFT, and one ACTIVE set per course is
enforced by a partial unique index. A batch pins the ACTIVE set at **submission**. Each
evaluation stores `ruleSetId`, per-rule results and an input snapshot. The evaluator is a pure
function (rules, candidate, referenceDate) → results, unit-tested in isolation.
**Why.** Every decision has to be reproducible and auditable later. "Why was this candidate
ineligible on 3 March?" is answered from the stored data alone.
**Cost.** A rule change doesn't affect batches already submitted. That's intentional, and it
has to be explained to users.

### ADR-011 Raw SQL for constraints Prisma can't express
**Decision.** Partial unique indexes, CHECK constraints and guard/append-only triggers live in
hand-written migration `0002_constraints_and_triggers`. Migrations are generated with
`prisma migrate diff` and reviewed.
**Why.** These constraints are the actual guarantees behind duplicate prevention, immutable
audit and maker-checker.
**Cost.** Prisma doesn't know about the partial indexes. A future `migrate diff`/`migrate dev`
will propose `DROP INDEX "uq_partial_*"`, and **those lines must be deleted** from generated
migrations. Triggers don't stop a database owner. The production fix is separate migration and
runtime roles.

### ADR-012 Prisma client generated per service into `./generated/prisma`
**Decision.** Each service's generator `output = "../generated/prisma"` (gitignored).
**Why.** npm workspaces hoist `@prisma/client`. With the default output, all four services
would overwrite one shared `node_modules/.prisma/client`, and whichever ran `prisma generate`
last would win. That's a silent cross-service coupling.
**Cost.** Run `npm run prisma:generate` after install or after schema changes (`npm run setup`
does both).

### ADR-013 Pinned, previous-major dependency versions; single-stage Dockerfiles
**Decision.** Exact pins: Prisma 6.19, TypeScript 5.9, Vitest 3.2, Vite 6.4, ioredis 5,
amqplib 0.10, Express 5, zod 3.25, pino 9. Backends compile to CommonJS
(`module: NodeNext`, no `"type": "module"`).
**Why.** Newer majors exist (Prisma 7/8, TS 7, Vitest 5), but they change configuration models,
and a hackathon is the wrong time for migrations. Vite 7 needs Node ≥ 20.19, and this machine
has 20.17. CommonJS avoids ESM interop problems with the generated Prisma client.
**Cost.** Upgrades are deferred. Dockerfiles are single-stage because `prisma migrate deploy`
runs at container start and needs the CLI, so images are larger than they need to be. Use a
multi-stage build or a separate migration job in production.

### ADR-014 Certificate identifiers and the QR secret
**Decision.** `certificateNumber` = `SP-<year>-<4>-<4>` from a CSPRNG over Crockford base32
(no I, L, O or U), retried on unique collision. A separate 128-bit `verificationCode` goes in the QR
URL. A number-only lookup returns status and a masked name. Number plus matching code returns
the full name.
**Why.** Sequential IDs can be enumerated. Splitting "is this number valid" (public, low
detail) from "I hold this certificate" (the QR) protects holders' PII while keeping public
verification useful.
**Cost.** Lookups by number alone deliberately show less.

### ADR-015 Corrections and replacements never mutate an issued certificate
**Decision.** CANCELLATION → `REVOKED`. CORRECTION and REPLACEMENT → old certificate
`SUPERSEDED`, plus a **new** certificate (new number and code) with `replacesCertificateId`,
both in one transaction emitting `certificate.superseded` and `certificate.issued`. All three
require an approved change request (maker-checker, DB-enforced).
**Why.** A verifier holding an old printout must be told it's superseded and where the current
one is. In-place edits would erase that history.
**Cost.** More certificates and events. Lineage has to be displayed.

### ADR-016 Notifications: DB-driven dispatcher with WhatsApp → SMS fallback
**Decision.** The consumer only creates a `notifications` row (`dedupKey =
sourceEventId:template`, unique). A dispatcher loop leases due rows (`FOR UPDATE SKIP LOCKED` +
`lockedUntil`) and calls the provider. Up to `WHATSAPP_MAX_ATTEMPTS` with exponential backoff
via `nextAttemptAt`, then SMS up to `SMS_MAX_ATTEMPTS`, then `FAILED` plus
`notification.failed`. Every call is recorded in `delivery_attempts` (unique per
notification, channel and attempt number). Providers are in-process mocks behind an interface,
with deterministic failure rules (`suffix:<digits>`) so tests and demos are repeatable.
**Why.** Provider failures are business state (they're audited and visible in the API), not
message-broker state. Keeping them out of RabbitMQ retries also means a slow provider never
blocks event consumption.
**Cost.** Delivery to providers is at-least-once (see ARCHITECTURE §5 residual risks). The mocks
don't exercise real network failure modes.

### ADR-017 Per-service append-only audit, written in the business transaction
**Decision.** workflow and certificate each have an `audit_events` table, inserted in the same
transaction as the change and protected by an append-only trigger. Decision tables
(`batch_approvals`, `eligibility_evaluations`, `delivery_attempts`, `verification_logs`) are
append-only too.
**Why.** An audit row that can be missing while the change exists, or the reverse, isn't an
audit trail.
**Cost.** No central audit view yet. Hash-chaining rows for tamper evidence is a stretch goal.

### ADR-018 Separate liveness and readiness; start without dependencies
**Decision.** `/health/live` means the process serves HTTP. `/health/ready` means every
dependency answered within 2 s, otherwise 503 with the reason. Services start their HTTP
server immediately and connect to RabbitMQ in the background with capped exponential backoff.
**Why.** A broker outage should take a service out of rotation, not restart-loop it. It's also
what lets verification serve reads during broker outages.
**Cost.** A service can be live but not ready. Orchestrators must use the right probe for each
purpose.

### ADR-019 Structured logs and correlation
**Decision.** pino JSON on stdout. `X-Request-Id` (validated or generated) becomes each
event's `correlationId`, and consumers log `eventId`, `eventType` and `correlationId`. Secrets
and phone numbers are redacted. Query strings aren't logged because they can contain
verification codes. Errors are logged through `errorSummary()`, because Node 20's dual-stack
connect errors are AggregateErrors with an empty message.
**Why.** One `grep correlationId` reconstructs a whole flow across four services.
**Cost.** None worth noting.

### ADR-020 JWT HS256 implemented on node:crypto, with fixed issuer and audience
**Decision.** `@skillpass/service-kit` signs and verifies access tokens itself (`signAccessToken`,
`verifyAccessToken`) with `node:crypto` HMAC-SHA256, instead of adding `jsonwebtoken`. It
accepts exactly one header (`alg: HS256`, `typ` absent or `JWT`, no `crit`), compares the
signature in constant time **before** parsing claims, and requires `iss =
skillpass.workflow-service`, `aud = skillpass.staff`, `exp`/`iat` (5 s clock tolerance) and the
role-scope rule of `ck_users_role_scope` (TC admins carry `trainingCenterId`, district officers
`districtCode`). `requireAuth` → 401 with an RFC 6750 `WWW-Authenticate` header and
`details.reason`. `requireRole(...)` → 403 and fails closed (401) if it runs without
`requireAuth`.
**Why.** No new dependency or lockfile change (versions are pinned, ADR-013). A deliberately
narrow verifier also removes whole bug classes: `alg: none`, RS/HS confusion, unknown critical
headers.
**Cost.** We own ~150 lines of security code. They are covered by unit tests for each rejection
path. If RS256/JWKS is adopted (ADR-009 upgrade path), switch to a maintained library at that
point rather than extending this one.

### ADR-021 Readiness distinguishes critical from degradable dependencies
**Decision.** `/health/ready` takes critical checks (any down → 503 `not_ready`) and optional
checks (down → 200 `degraded`, reported with `critical: false`). Optional today:
verification-service `redis` (ADR-008 fallback exists) and every producer's `outbox` relay
check.
**Why.** M0 made Redis critical, which contradicted ADR-008: a Redis outage would have taken
verification out of rotation even though it can serve. The outbox relay must never block
writes, because buffering events while the broker is down is the outbox's whole purpose.
**Cost.** Operators must alert on `degraded`, not only on 503.

### ADR-022 Consumer runtime: republish-then-ack, diagnostic DLQ headers, correlation context
**Decision.** `startConsumer` republishes to `<q>.retry` (retry-count+1) or `<q>.dlq` and waits
for the **publisher confirm before acking** the original. DLQ messages carry
`x-skillpass-dlq-reason` (`INVALID_JSON|INVALID_ENVELOPE|UNKNOWN_EVENT_TYPE|UNSUPPORTED_VERSION|INVALID_PAYLOAD|PERMANENT_FAILURE|RETRIES_EXHAUSTED`),
`x-skillpass-dlq-error`, the original queue and a timestamp. If the DLQ republish fails, it
falls back to `nack(requeue=false)` (queue dead-lettering, ADR-006). If the retry republish
fails, it uses `nack(requeue=true)`. Handlers that know retrying can't help throw
`PermanentEventError`. The inbox claim is `INSERT … ON CONFLICT DO NOTHING` inside the handler's
transaction (`idempotentHandler`). Handlers run in an AsyncLocalStorage correlation context, so
`enqueueEvent` stamps `correlationId` and `causationId` automatically.
**Why.** Plain `nack` loses *why* a message was parked. A unique violation on the inbox (if we
inserted and caught P2002) would abort the surrounding Postgres transaction. Without automatic
causation links, events emitted while handling events would lose them.
**Cost.** A crash between the confirmed republish and the ack duplicates the message in the
retry queue or DLQ. The inbox absorbs that on the next delivery.
**Not yet attached.** Consumers are attached together with their business logic (M3–M5).
Attaching a placeholder handler now would ack and inbox-claim real events without processing
them.
