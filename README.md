# SkillPass: skill certificate issuance and verification

Four independently deployable services that decide who qualifies for a certificate, get it
to the candidate reliably, and let anyone (a person or a job portal) check it's genuine, even
when parts of the system are failing.

**Contents:** [Requirements note](#requirements-note) · [Architecture](#architecture) ·
[What is built and how it is proven](#what-is-built-and-how-it-is-proven) ·
[Setup guide](#setup-guide) · [Key decisions](#key-decisions) · [AI usage](#ai-usage) ·
[Known bugs, limitations and next steps](#known-bugs-limitations-and-next-steps) · Docs:
[API and webhooks](docs/API.md) · [Events](docs/EVENTS.md) · [Architecture detail](docs/ARCHITECTURE.md) ·
[Decision log (ADR-001…022)](docs/DECISIONS.md) · [Deployment plan](DEPLOYMENT.md) · [Roadmap and requirement IDs](docs/ROADMAP.md)

---

## Requirements note

The brief is a programme officer's paragraph, not a spec. [docs/ROADMAP.md](docs/ROADMAP.md)
turns it into numbered requirements (F1–F8 functions, M1–M11 moments, N1–N7 never-rules, T1–T10
technical). Tests and commits refer to those IDs. Where the brief was unclear, I decided as
follows:

| Unclear point | Decision | Why |
|---|---|---|
| "Upload the spreadsheet they already keep" | CSV **and** XLSX. Headers matched leniently (`Enrollment No`, `Marks`, `Attendance %`…). Indian 10-digit mobiles normalised to +91 | Centres use Excel. Rejecting a file over header spelling helps nobody |
| "Nothing half-saved" | Validate **every** row first and return **all** errors with line and column. Save in one transaction or not at all | Moment M1 |
| Rules "change every few months" | A rule change publishes a **new immutable version** (DB trigger). A batch pins the version active at submission. Each evaluation stores the version and an input snapshot | Moment M2 and N7: every decision stays reproducible |
| "Send back with a reason" vs reject | Three decisions: approve, **return** (editable, resubmitted as a new round), reject (final). Approvals are counted per round | A fix shouldn't reuse stale approvals |
| "More than one officer" | `requiredDistrictApprovals` (default 2) **distinct people**. Enforced by a row lock plus unique indexes | Moment M3 |
| "Hand their queue to a colleague" | Time-boxed, revocable hand-over to **any** district officer. The delegate fills the absent officer's quorum slot. Checked against DB time at the moment of acting | A same-district colleague can already act, so a hand-over only matters across districts. N1 rules out ended hand-overs |
| "Nothing sits past its deadline" | Stage deadlines (SLA hours). A sweeper escalates overdue batches once (audited) and the state office sees a live "stuck" list | Moment M9 |
| How candidates authenticate | **No candidate accounts.** The brief never gives them one. The WhatsApp/SMS message carries a private link with a 128-bit code. That code downloads the PDF and authorises a correction request | N6: a number alone reveals only a masked name |
| Who cancels | Maker-checker: anyone on staff requests, and a **different** state officer approves (DB check constraint) | A single click shouldn't be able to destroy a valid certificate |
| What partners see, and what they're told | Full record for a valid API key. Webhook to **every partner that checked** that certificate, with no personal data in the payload | F7, M7, N6 |
| "Exactly one certificate on their phone" | One notification per certificate event. Provider idempotency key per notification and channel. Timeouts are treated as ambiguous and retried on the same channel before falling back to SMS | Moment M4 with providers that time out after delivering |
| Which batches are "big" (quality team) | `qualityReviewMinCandidates` in the **versioned course rules** (default 50). After the district quorum a big batch goes to `QUALITY_REVIEW`; the quality team approves, sends back or rejects | Thresholds are policy, like pass marks, so they live in data (T5) |

## Architecture

```
 React console (/verify/:no?code= is the QR target)   partner portals (X-API-Key)   public
        │ /svc/* proxy                                       │                          │
        ▼                                                    ▼                          ▼
 ┌──────────────────────┐   outbox    ┌───────────────────────┐  outbox   ┌─────────────────────────┐
 │ workflow-service     │──────────▶ │ certificate-service     │─────────▶ │ verification-service    │
 │ rules (versioned)    │  certifica-│ issue (idempotent)      │ certificate│ read model (version-    │
 │ upload + eligibility │  tion_     │ PDF + QR, cancel,       │ .issued    │ guarded), public/QR/bulk│
 │ approvals, hand-over │  approved  │ correction (maker-      │ .revoked   │ API keys, rate limits,  │
 │ deadlines, audit     │            │ checker), event log     │ .superseded│ signed webhooks, rebuild│
 └──────────────────────┘            └───────────────────────┘     │      └─────────────────────────┘
   skillpass_workflow                  skillpass_certificate         │        skillpass_verification + Redis
                                                                      ▼
                                                        ┌─────────────────────────┐
                                                        │ notification-service    │ WhatsApp → SMS fallback
                                                        │ dispatcher, leases,     │ (stand-in providers that
                                                        │ idempotent sends        │  fail, time out, go offline)
                                                        └─────────────────────────┘ skillpass_notification
            RabbitMQ topic exchange `skillpass.events` · per-queue retry (TTL) + DLQ · Postgres per service
```

**Boundaries.** Each service owns its data and database role (one role can't connect to
another service's database) and talks to the others only through events.
- **workflow** owns the people and the decisions.
- **certificate** owns the system of record for certificates and their event log.
- **verification** owns a read model built only from events, so it keeps answering when
  everything else is down (T3).
- **notification** owns messages and delivery attempts.

**Events** ([catalog](docs/EVENTS.md)): `workflow.candidate.certification_approved` (one per eligible
candidate), `workflow.batch.rejected`, `certificate.issued|revoked|superseded` (full snapshot +
version), `notification.delivered|failed`.

**Plumbing used by every service** (`packages/service-kit`):
- Transactional outbox and relay with publisher confirms (an event commits with the state
  change or not at all).
- Consumer with an inbox claim in the business transaction (duplicates are no-ops).
- Retry queue with TTL, and a DLQ that records why a message was parked.
- JWT/RBAC.
- Correlation ids carried from the HTTP request into every event and log line.
- Readiness that separates critical from degradable dependencies.

**Broker: RabbitMQ.** It offers a topic exchange for fan-out, per-queue dead-lettering and TTL
retry queues without plugins, and publisher confirms for the outbox. Kafka would add
replay but costs more to operate. For replay we keep our own event log instead (M11).

## What is built and how it is proven

Tests run against **real PostgreSQL 16** through `embedded-postgres` (npm). It starts the official
binaries and applies every migration, so the constraints, triggers, row locks and `SKIP LOCKED`
queries are tested for real, without Docker. Broker-facing code is unit-tested with a fake channel,
**and** the broker integration suite and the full journey were run against the Docker Compose
stack (real Postgres, RabbitMQ and Redis). See [Test results](#test-results).

| Requirement | Status | Proven by |
|---|---|---|
| M1 bad spreadsheet → exact errors, nothing saved | Done | `workflow.db.test.ts`, `domain.test.ts` |
| M2 rule change keeps decided batches on their version | Done | `workflow.db.test.ts` (+ immutability trigger) |
| M3 concurrent approvals advance once | Done | `workflow.db.test.ts` (3 officers at once) |
| M4 75 candidates, flaky WhatsApp/SMS → exactly one message each | Done | `notification.db.test.ts` (providers' own records) |
| M5 worker crash mid-batch → no gaps, no duplicates | Done | `certificate.db.test.ts` (kill at #38, redeliver all 75) |
| M6 approvals down → verification still correct, nothing approved before the outage is lost | Done | `verification.db.test.ts` (broker and Redis down); on Docker: `workflow-service` stopped → verify still 200 VALID; RabbitMQ stopped during an approval → approval 200, certificates issued after the broker returned, no duplicates |
| M7 cancel → employer sees invalid, partners notified even if offline | Done | `webhooks-rebuild.db.test.ts` (signature verified, tampering detected) |
| M8 correction → new valid, old points to new | Done | `certificate.db.test.ts`, `verification.db.test.ts` |
| M9 officer on leave → hand-over or escalation | Done | `delegation.db.test.ts` |
| M10 1,000 numbers per request; over-limit portal slowed, others unaffected | Done | `verification.db.test.ts` |
| M11 verification data rebuilt with identical answers | Done | `webhooks-rebuild.db.test.ts` (+ certificate replay test) |
| N1–N7 never-rules | Done (see tests named after them) | DB constraints and triggers are a second line under the service checks |
| F3 quality team reviews large batches | Done | `quality.db.test.ts` |
| F8 live updates | Partial: the console refreshes every 3 s (polling, not push) | — |
| T7 one command | Done | `docker compose up --build -d`: all images built, 8 containers up, migrations and seed applied, every service `ready` |

Results of the last full run: [Test results](#test-results).

## Setup guide

### A. With Docker (the intended path, one command)
```bash
git clone <repo> && cd skillpass
docker compose up --build        # Postgres, Redis, RabbitMQ, migrations, demo seed, 4 services, web
open http://localhost:8080       # console; sign in as tc.pune@skillpass.local / SkillPass#dev1
node scripts/demo.mjs            # drives the whole journey over HTTP, step by step
```
Watch the rest cope with one service down:
```bash
docker compose stop workflow-service        # approvals down…
curl localhost:4003/api/v1/public/verify/<number>    # …verification still answers (M6)
docker compose stop rabbitmq                # broker down: approvals still succeed, events wait in the outbox
docker compose start rabbitmq               # …and are published on reconnect
```
RabbitMQ UI: http://localhost:15672 (skillpass / skillpass). Look at the `*.dlq` queues there.

After RabbitMQ restarts, services reconnect with exponential backoff (capped at 30 s), so
waiting events can take up to about 30 s to resume.

**Troubleshooting.** If `rabbitmq` exits with `Error when reading /var/lib/rabbitmq/.erlang.cookie:
eacces`, the `skillpass_rabbitmqdata` volume holds a root-owned cookie (seen once after an
interrupted first start; a fresh volume doesn't do this). Repair it without losing data:
`docker run --rm -v skillpass_rabbitmqdata:/v alpine chown 100:101 /v/.erlang.cookie`, then
`docker compose up -d`.

### B. Without Docker (what was actually run on the dev machine)
Requires Node ≥ 20.17. Real Postgres comes from npm. **RabbitMQ is still needed for anything
that crosses services.**
```bash
npm install
cp services/<each>-service/.env.example services/<each>-service/.env   # per service
npm run setup                    # build shared packages + generate Prisma clients
npm run db:local                 # PostgreSQL 16 on :5432 with all 4 databases migrated (keep running)
npm run db:seed                  # demo users, centres, courses, rules v1
npm run build && (cd services/workflow-service && node --env-file=.env dist/main.js)   # same for the others
node scripts/demo.mjs            # runs through state approval; issuance onwards needs RabbitMQ
```

### Tests
```bash
npm test                 # unit tests (no infrastructure)
npm run test:db          # real-PostgreSQL tests for all four services (embedded, no Docker)
npm run test:integration # broker suite: needs `docker compose up -d postgres rabbitmq` (fails loudly otherwise)
npm run typecheck && npm run build
```

Demo users (password `SkillPass#dev1`, all `@skillpass.local`): `tc.pune`, `tc.nagpur`
(centres), `do1.pune`, `do2.pune`, `do.nagpur` (district officers), `quality` (quality team),
`state` and `state2` (two state officers, for maker-checker), `admin`. Sample
spreadsheets are in `demo/`.

### Test results
Results of the last run, on Windows 11, Node 20.17, Docker 29.6.1 and Compose v5.1.4:

| Suite | Result |
|---|---|
| `npm run build`, `npm run typecheck` | pass (all 7 workspaces) |
| `npm test` (unit, no infrastructure) | **143 passed**: contracts 10, service-kit 95, workflow 27, certificate 3, verification 5, notification 3 |
| `npm run test:db` (real PostgreSQL 16, embedded) | **45 passed**: workflow 21, certificate 8, verification 12, notification 4 |
| `npm run test:integration` (Docker Postgres + RabbitMQ) | **5 passed**: outbox delivered once after the publisher returns, inbox dedup, invalid payload → DLQ, 3 failures then success via the retry queue, concurrent relays publish each row once |
| `docker compose up --build -d` | 4 service images + web built; 8 containers running; 7 with healthchecks report healthy (web has none); migrations applied; seed ran; all 4 services `/health/ready` = 200 |
| `node scripts/demo.mjs` against the Docker stack | all 20 steps pass end to end (upload → approvals → issuance → PDF/QR → verify → notify → partner bulk → cancel → verify says REVOKED → audit) in 2 of 3 runs. The first run hit a transient connection reset on a GET (it never reached the service); the script now retries GETs |
| Failure drill on the Docker stack | RabbitMQ stopped: approval still 200, 0 certificates while down, 3/3 issued after restart, no duplicates. workflow-service stopped: verification 200 VALID, readiness `ready` |

## Key decisions

Full reasoning is in [docs/DECISIONS.md](docs/DECISIONS.md). The short version:

1. **Choreography over orchestration** (ADR-001). No service calls another on a business path.
   A slow or dead service delays its consumers and never fails someone else's request.
2. **Transactional outbox + inbox** (ADR-004/005/022). Events commit with the state change.
   Consumers claim `(consumer, eventId)` with `INSERT … ON CONFLICT DO NOTHING` in the same
   transaction as their side effects. Unique constraints are a second line of defence.
3. **Event-carried state + version guard** (ADR-007). Verification never calls certificate.
   An out-of-order or duplicate event can never resurrect a revoked certificate. The read
   model is a pure function of the event log, which makes rebuilds exact (M11).
4. **Constraints in the database** (ADR-011): one ISSUED certificate per candidate and course,
   immutable issued data, append-only audit and decisions, maker-checker, immutable active rules.
5. **Degradable readiness** (ADR-021). Verification needs only its Postgres. Redis and RabbitMQ
   outages degrade it but don't take it out of rotation.
6. **Provider idempotency** for notifications and **signed, retried webhooks** for partners,
   each with its own outbox table, so a slow third party never blocks event consumption.

## AI usage

This codebase was written with an AI coding assistant (Claude) working in the repository, with
me directing scope, reviewing and deciding. How the output was checked:
- **Every behaviour claim has a test**, and the important ones run against a real PostgreSQL
  (embedded), not mocks. The assistant's own tests caught several of its own bugs:
  - a missing correlation context;
  - a ZodError dual-package `instanceof` failure that turned validation errors into 500s;
  - a lost-wakeup bug in the relay's sleep loop;
  - pdfkit failing to load from CommonJS.
- Library behaviour was checked in the installed source rather than assumed. For example,
  amqplib fails pending confirms on channel close; `embedded-postgres` and fontkit are ESM-only.
- Nothing that wasn't executed is claimed as passing. The broker suite and Docker Compose stayed
  marked unverified until they were actually run on Docker. That run found one environment issue,
  a root-owned RabbitMQ cookie in an old volume (see Troubleshooting).
- Commits are per milestone, with what was tested stated in each message.

## Known bugs, limitations and next steps

- Moments M4 (75 candidates) and M5 (crash mid-batch) are proven per service on real Postgres.
  On Docker only smaller batches (4–6 candidates) went through the broker. No 75-candidate load
  run through RabbitMQ was done.
- Services run `prisma migrate deploy` via `npx` at container start, which takes about 50 s
  before HTTP is up. A separate migration job would make starts faster (ADR-013).
- **No eligibility override.** N3 holds trivially (ineligible candidates are never certified),
  but the state office can't override with a reason yet.
- **Live updates are polling** (3 s), not server push. Next: SSE fed by events via Redis pub/sub.
- Escalation notifies the state office through the live "stuck" list and the audit trail, not
  a message. Deadlines are global env settings, not per-course data.
- Mock providers keep their idempotency memory in-process. A notification-service crash
  between a provider accepting a message and the attempt being recorded could send a message
  twice. Real gateways' idempotency keys close this.
- A notification that times out on every WhatsApp attempt may have been delivered, and then
  falls back to SMS (two messages). This is rare and logged.
- An event published before any consumer queue exists is dropped by the broker (no alternate
  exchange). Compose starts all services, which declare their queues.
- Webhook secrets are stored in the database (they're needed for signing). Production would
  keep them in a KMS.
- No login rate limiting or account lockout. JWT HS256 uses a shared secret (RS256/JWKS is the
  upgrade path). No token revocation list (short TTL instead).
- Inbox and verification-log retention jobs aren't built. The certificate outbox is
  deliberately kept forever as the event log.
- OpenAPI: the API is documented in Markdown ([docs/API.md](docs/API.md)), not as an OpenAPI file.

## Repository layout
```
docker-compose.yml        infra + 4 services + web (one command)
packages/contracts        event envelope, payload schemas (zod), queue topology
packages/service-kit      outbox, consumer, inbox, auth, correlation, health, HTTP, logging
services/<name>-service   src/ (domain + routes), prisma/ (schema + migrations), test/ (unit), test/db/ (real Postgres)
apps/web                  React + Vite console, nginx config for the container
scripts/                  postgres.mts (embedded Postgres), demo.mjs (end-to-end demo)
demo/                     sample spreadsheets (valid, and with deliberate errors)
docs/                     API, events, architecture, decisions, roadmap
```
