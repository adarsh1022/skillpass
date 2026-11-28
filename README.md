# SkillPass: skill certificate issuance and verification

An event-driven platform with four independently deployable services. Training centers submit
candidate batches. Eligibility is evaluated against versioned course rules. Batches go through
multi-officer district approval and then state approval. Certificates are issued, corrected,
replaced or cancelled. Anyone can verify a certificate (public, QR, bulk, partner API), and
holders are notified over WhatsApp with SMS fallback.

> **Current state: M0 (scaffold) complete. M1 (platform plumbing) implemented and unit-tested,
> but not yet verified against real infrastructure.** The transactional outbox relay (publisher
> confirms), reusable idempotent consumer (inbox, retry, DLQ), JWT auth/RBAC, correlation
> context and degradable readiness are in `packages/service-kit`. workflow-service serves
> login and `/auth/me`. **The M1 integration suite has not been run** (no Docker on the dev
> machine). It is written and fails loudly without infra. No business endpoints beyond auth
> yet. See [docs/ROADMAP.md](docs/ROADMAP.md).

## Documentation

| Doc | Contents |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Service boundaries, data ownership, flows, state machines, failure handling, security |
| [docs/EVENTS.md](docs/EVENTS.md) | Event catalog, payload contracts, delivery guarantees, queue topology, versioning |
| [docs/API.md](docs/API.md) | REST API boundaries per service, roles, conventions |
| [docs/DECISIONS.md](docs/DECISIONS.md) | ADR-001…019: every major decision with its trade-offs |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Prioritized, time-boxed milestones with acceptance checks |

## Services

| Service | Port | Owns | DB | Publishes | Consumes |
|---|---|---|---|---|---|
| workflow-service | 4001 | users/roles, centers, courses, versioned rules, batches, candidates, evaluations, approvals, audit | `skillpass_workflow` | `workflow.*` | — |
| certificate-service | 4002 | certificates, change requests, audit | `skillpass_certificate` | `certificate.*` | `workflow.candidate.certification_approved` |
| verification-service | 4003 | certificate read model, partner keys, verification logs (+ Redis) | `skillpass_verification` | — | `certificate.*` |
| notification-service | 4004 | notifications, delivery attempts | `skillpass_notification` | `notification.*` | `certificate.issued`, `certificate.revoked` |
| web (React + Vite) | 5173 | UI. Proxies `/svc/<name>/*` to the services in dev | — | — | — |

## Requirements traceability

Status key: **Designed** = schema, contract and docs are in place but no logic yet.
**Scaffolded** = infrastructure code runs. **Not started**. **Done** = implemented and tested.

| Requirement | Where | Status |
|---|---|---|
| Training center batches, candidate records | workflow: `Batch`, `Candidate` | Designed (M2) |
| Configurable, versioned course eligibility rules | workflow: `CourseRuleSet` + immutability trigger + one-active index (ADR-010) | Designed (M2) |
| Eligibility evaluation | workflow: `EligibilityEvaluation` (results + input snapshot) | Designed (M2) |
| District multi-officer approvals | workflow: `BatchApproval` unique(batch, stage, officer), `requiredDistrictApprovals` | Designed (M2) |
| State-level final approval | workflow: batch state machine → outbox events | Designed (M2) |
| Audit history (immutable) | workflow + certificate `audit_events` with append-only triggers (ADR-017) | Designed (M2/M3) |
| Certificate generation, unique identifiers | certificate: `certificateNumber`/`verificationCode` unique (ADR-014) | Designed (M3) |
| Duplicate prevention | inbox PK + `sourceEventId` unique + partial unique (candidate, course) WHERE ISSUED | Designed (M3) |
| Cancellation, correction, replacement workflows | certificate: `CertificateChangeRequest`, maker-checker CHECK, guard trigger (ADR-015) | Designed (M3) |
| Public / QR verification | verification: `CertificateRecord`, masked vs full by code | Designed (M4) |
| Bulk verification API, partner API keys | verification: `PartnerApiKey` (hashed), bulk ≤100 | Designed (M4) |
| Rate limiting | verification: Redis fixed window + in-memory fallback (ADR-008). Redis client and health wired | Scaffolded / logic M4 |
| Independent verification read model | own DB, built from events only, version-guarded (ADR-007) | Designed (M4) |
| Mock WhatsApp / SMS, fallback, retries, idempotent delivery | notification: `Notification` (dedupKey), `DeliveryAttempt` (ADR-016) | Designed (M5) |
| Event-driven communication via RabbitMQ | `skillpass.events` topic exchange. Queues declared on connect, auto-reconnect | Scaffolded |
| Transactional outbox | `enqueueEvent` + `OutboxRelay` (SKIP LOCKED, publisher confirms) running in workflow, certificate and notification (ADR-004) | Implemented, unit-tested with mocks. Integration test written, **not run** |
| Idempotent event consumers | `startConsumer` + `idempotentHandler`: inbox claim (`ON CONFLICT DO NOTHING`) in the handler transaction (ADR-005/022) | Implemented, unit-tested. Attached per service with its business logic (M3–M5) |
| Retry and dead-letter handling | `<q>.retry` (TTL) / `<q>.dlq` with reason headers, `PermanentEventError`, confirm-before-ack (ADR-006/022) | Implemented, unit-tested. Integration test written, **not run** |
| DB transactions and unique constraints | Prisma schemas + `0002_constraints_and_triggers` migrations | Designed |
| Service-owned databases, isolated schemas | 4 DBs, 4 roles, `CONNECT` revoked from PUBLIC (ADR-003) | **Done** (infra script; runs on first `infra:up`) |
| Role-based access control | HS256 JWT (`signAccessToken`/`requireAuth`/`requireRole`), login + `/auth/me`, seed users (ADR-009/020) | Implemented, unit-tested. Per-endpoint scope checks arrive with the endpoints (M2+) |
| Versioned event contracts | `packages/contracts`: zod schemas, `createEvent`/`parseEvent`, tests | **Done** |
| Structured logging | pino JSON, request IDs, `userId`/`role` after auth, event `correlationId`/`causationId` via AsyncLocalStorage, redaction | **Done** |
| Health checks | `/health/live`, `/health/ready` with timeouts. Critical vs degradable deps (Redis, outbox) (ADR-021) | **Done** |
| Automated unit + integration tests | 130 unit tests passing. `npm run test:integration` written, **never run** (needs Docker) | Partial |
| Docker / Docker Compose | `docker-compose.yml` (infra + `apps` profile), Dockerfile per service | Written. **Not yet run** (no Docker on the dev machine) |
| Simple frontend | React + Vite shell with a live service-health panel | Scaffolded (screens M6) |

## Quick start

Prerequisites: Node ≥ 20.17, npm 10, Docker Desktop (or any Docker engine with Compose v2).

```bash
npm install                 # all workspaces
npm run setup               # build shared packages + generate the 4 Prisma clients
npm run infra:up            # postgres, redis, rabbitmq (first start creates the 4 DBs + roles)
npm run db:migrate          # prisma migrate deploy in every service
npm run db:seed             # demo users, one per role (password: SEED_PASSWORD, default SkillPass#dev1)
npm run test:integration    # M1 outbox/consumer/inbox/DLQ suite against the real infra
# per service, in separate terminals (each reads its own services/<name>/.env):
npm run dev:workflow        # :4001
npm run dev:certificate     # :4002
npm run dev:verification    # :4003
npm run dev:notification    # :4004
npm run dev:web             # :5173 (status panel shows every service's readiness)
```

Each `services/<name>/.env` is a copy of its `.env.example`. Create them with
`cp services/<name>/.env.example services/<name>/.env` on a fresh clone.

Whole stack in containers: `docker compose --profile apps up -d --build` (migrations run on
container start).

Useful URLs: RabbitMQ UI http://localhost:15672 (skillpass / skillpass), where you can inspect
`*.dlq` queues. Health: `curl localhost:4001/health/ready`.

Other commands: `npm test` · `npm run typecheck` · `npm run build` · `npm run infra:down` ·
`npm run infra:reset` (deletes all data).

Seeded staff (all `@skillpass.local`): `admin` (SYSTEM_ADMIN), `tc.pune` and `tc.nagpur`
(TRAINING_CENTER_ADMIN), `do1.pune` and `do2.pune` (DISTRICT_OFFICER, MH-PUN), `do.nagpur`
(DISTRICT_OFFICER, MH-NAG), `state` (STATE_OFFICER). Log in with
`curl -s localhost:4001/api/v1/auth/login -H "Content-Type: application/json" -d "{\"email\":\"state@skillpass.local\",\"password\":\"SkillPass#dev1\"}"`.

## Repository layout

```
docker-compose.yml          infra (default) + services (profile "apps")
infra/postgres/init/        per-service database + role creation
packages/contracts/         event envelope, payload schemas, topology names  (+ tests)
packages/service-kit/       logger, config, HTTP app, health, AMQP client, shutdown  (+ tests)
services/<name>-service/
  prisma/schema.prisma      the service's data model (only this service touches it)
  prisma/migrations/        0001_init (generated) + 0002_constraints_and_triggers (hand-written)
  src/{main,app,config,db}.ts
  test/                     unit tests
  .env.example  Dockerfile
apps/web/                   React + Vite + TypeScript
docs/                       architecture, events, API, decisions, roadmap
```

## Known limitations (current)
- Business logic isn't implemented yet (M2–M6). Consumers aren't attached yet. They attach with their handlers.
- **M1 has not run against real Postgres or RabbitMQ.** Everything infra-facing is unit-tested
  with mocks only. Specifically unverified: the raw SQL in `createSqlOutboxStore`/`claimEvent`
  against Postgres, publisher-confirm and retry-TTL behaviour on a live broker, the seed script
  and login against a real `users` table, and the relay holding row locks inside a Prisma
  interactive transaction. Run `npm run test:integration` once Docker is available.
- No login rate limiting or lockout yet. No token revocation (short TTL only, ADR-009).
- Outbox and inbox rows are never pruned (retention job is a known follow-up, ADR-005).
- An event published before any consumer queue is bound to it is dropped by the broker (no
  `mandatory`/alternate exchange). Start every service once, or declare queues, before producing.
- Docker isn't installed on the machine this was scaffolded on, so Compose and the Dockerfiles
  were validated statically (YAML parse, merge keys, paths) but **not run**. The same goes for
  the migrations: the SQL was generated offline by `prisma migrate diff` and hasn't been applied
  to a live Postgres yet.
- A Postgres readiness failure currently reports `timed out after 2000ms` instead of the
  underlying connection error, because Prisma keeps retrying the connection internally.
