# Implementation roadmap

**Source of truth:** [`docs/SkillPass Certificate Issuance and Verification Platform.pdf`](SkillPass%20Certificate%20Issuance%20and%20Verification%20Platform.pdf)
(the assignment, 8 pages). Where this roadmap, the ADRs or the M0 design disagree with it, the
PDF wins. The analysis below was done on 2026-11-28 after M0 and M1 were built. Several M0
assumptions turned out to be wrong and are listed under "Gaps".

A milestone is done only when its acceptance checks pass **against real Postgres and RabbitMQ**
(Docker isn't available on the current dev machine, so that's still outstanding for M1).

## Status (2026-11-28, ~13:10 IST)

Done and tested on real PostgreSQL: M2 (workflow core), M3 (certificates, PDF+QR, cancel,
correction), M4 (verification, partner bulk, rate limits, signed webhooks, rebuild), M5
(notifications), M6 (hand-overs, deadlines, escalation, stuck view). F3 quality review is done
too. **On Docker:** compose builds and runs (8 containers), the M1 broker integration suite passes
(5/5), the full demo journey passes through RabbitMQ, and the failure drill (broker down, approvals
down) behaves as designed. M7 is partial: polling console instead of push. M8 docs are written.
**Not built:** eligibility override, SSE push, OpenAPI file. **Not done by code:** public GitHub
repo (D1) and video (D6). See README "Test results".

## Assignment requirements (IDs used below and in tests)

**Evaluation order (PDF p.7):** architecture → engineering of the core (concurrency, duplicates,
retries, failure) → problem understanding (requirements note, decisions on unclear points) →
tests (prove the moments and never-rules, especially failures, and pass) → code quality
(including **meaningful commits** and README) → operability (setup guide, deployment plan) → AI
usage → self-awareness. *Feature count and UI looks aren't scored. Depth beats breadth.*

**Functional (who can do what)**
- **F1 Training centre:** create a batch for a course; add candidates with attendance and marks
  **from its spreadsheet**; see who qualifies **and why**; submit; track status; **fix and
  resend when sent back**.
- **F2 Officers:** see their queue; review; **approve / reject / send back with a reason**. A
  district decision needs **more than one officer**. **Hand the queue to a colleague** while away.
- **F3 Quality team:** a closer look at **large batches** (an extra review stage).
- **F4 State office:** set and change course rules **without code** (versioned); final
  approval; **see what is stuck**; **cancel a certificate**; approve or reject **correction
  requests**; **issues partner API keys**.
- **F5 Candidates (no staff login):** receive the certificate on WhatsApp, with SMS fallback;
  **download it**; **request a correction** to their details.
- **F6 Anyone (never logs in):** verify a certificate, including **by scanning its QR code**.
- **F7 Partner portals:** bulk verification with an API key under a fair-usage limit; receive a
  **signed webhook when a certificate they checked is cancelled or replaced**.
- **F8 Everyone:** sees changes **live without refreshing** (push: SSE or WebSocket).

**Moments that must work (each needs an automated test)**
M1 spreadsheet with bad rows → exact per-row errors, nothing half-saved ·
M2 raising a pass mark leaves decided batches on their rule version; every decision shows the
version · M3 two concurrent district approvals → the batch advances once ·
M4 75-candidate batch → exactly one certificate each, WhatsApp→SMS, with **both providers
unreliable** · M5 certificate worker crashes halfway → no gaps, no duplicates on restart ·
M6 approvals service down 10 min → verification (page + API) still correct, nothing approved
before the outage lost · M7 cancel → employer sees "not valid" within a minute; **every
partner that checked it is notified even if offline for an hour** · M8 correction → new
certificate valid, old shows replaced and points to the new one, history kept · M9 officer on
leave with 10 waiting batches → **nothing passes its deadline untouched: reassigned, or a
senior is alerted automatically** · M10 **1,000 numbers in one request**, an answer for each;
an over-limit portal is slowed and can't slow others · M11 verification data lost → **rebuilt
from the system's own record of what happened, with identical answers**.

**Must never happen**
N1 acting at a step that isn't yours or as someone else, **including through an ended
hand-over** · N2 two valid certificates for the same candidate+course, or two sharing a number
· N3 a certificate for someone failing the rules **without a recorded override and reason** ·
N4 a cancelled or replaced certificate shown as genuine anywhere (including caches and
partners) · N5 an event lost or acted on twice because of a restart · N6 a stranger getting
someone else's certificate or personal data, including via the API · N7 a decision not
traceable to who, when and under which rule.

**Technical (all mandatory):** T1 separate services owning their data (explain boundaries) ·
T2 event-driven; slow work never blocks the user; consumers cope with duplicate, late and
out-of-order events · T3 resilient: verification keeps working when everything else struggles
· T4 **rebuildable** from a record of what happened · T5 rules in data, versioned · T6 scale
out; correct when any instance restarts · T7 containers, **one command** to start locally ·
T8 automated tests for the moments and never-rules · T9 secure: RBAC, API keys, **webhooks
verifiable by the partner (signatures)**, tamper and bad-input resistant · T10 observable:
trace any batch, certificate, message or event end to end.
**Stack:** React+Vite · Node/Express/TypeScript · PostgreSQL + Prisma (proper migrations) ·
Redis · a broker of our choice, explained in the README (RabbitMQ). Provider stand-ins must
**fail, time out, report delivery late and go offline**. Every tool must be justified.

**Deliverables (D):** D1 public GitHub repo (Dockerfiles, Compose, tests) · D2 README with the
**requirements note at the top**, architecture diagram, boundaries and events, key decisions ·
D3 setup guide: fresh clone → running system **with demo data** and passing tests, and how to
stop a service and watch the rest cope · D4 **DEPLOYMENT.md** (200k users, 20k DAU; peak
800 batches/h = 60k PDFs + 60k messages; 50 portals, 2M lookups/day in bursts): diagram,
hosting, scaling and backlog clearing, failure handling (service crash, broker outage, Redis
restart, WhatsApp outage, SMS outage, partner webhook down for a day, slow DB), partner API
protection, certificate file storage and access control, monitoring and alerting, monthly cost
· D5 **OpenAPI** (or equivalent): every public and partner endpoint with auth, examples, error
codes, rate limits, **webhook payloads and signature verification**, event catalogue ·
D6 video of 2 minutes or less (architecture, one certificate from approval to verification, a
failure) · README sections on **AI usage** and **known bugs, limitations and next steps**.

## Gaps: M0/M1 assumptions the PDF contradicts or doesn't cover

| # | Our design said | Assignment requires | Change |
|---|---|---|---|
| G1 | Rejection is terminal; resubmit = new batch | F1/F2: officers can **send back**; centre fixes and **resends** | New `RETURNED` state; edits allowed; resubmission round. Evaluations and approvals keyed by `(batch, round)` (today `EligibilityEvaluation.candidateId` is unique and approvals are unique per `(batch, stage, officer)`) |
| G2 | No quality stage | F3: quality team reviews **large** batches | Role `QUALITY_OFFICER`; `QUALITY_REVIEW` stage when `candidateCount ≥ threshold` (configurable, in data) |
| G3 | No delegation | F2/N1/M9: hand-over of a queue; an **ended** hand-over grants nothing | `Delegation(from, to, startsAt, endsAt, revokedAt)` checked **at action time** against DB time. Decision recorded as `actedBy` + `onBehalfOf` |
| G4 | No deadlines | M9: nothing sits past its deadline; reassign or alert a senior automatically | Per-stage SLA in data; a deadline sweeper (`FOR UPDATE SKIP LOCKED`, multi-instance safe) reassigns to the delegate or escalates (event + notification). "Stuck" view for the state office (F4) |
| G5 | Rules managed by SYSTEM_ADMIN | F4: **state office** sets rules and issues partner keys | Change RBAC on rule-set and partner-key endpoints to STATE_OFFICER |
| G6 | No eligibility override | N3: override only with a recorded reason | Override endpoint (state office), stored with actor, reason and rule version. Override flag carried in the approval event |
| G7 | Candidates added via JSON/CSV textarea (M6) | F1/M1: upload **the spreadsheet**; per-row errors; all-or-nothing | `POST /batches/:id/candidates/upload` (CSV; XLSX if a parser dependency is approved). Validate every row, return all row errors, write in one transaction or not at all |
| G8 | Printable HTML is a stretch goal | F5: candidates **download** the certificate; D4: 60k **PDFs** at peak; M5: generation worker crash-safe | PDF + QR generation as a durable, idempotent job in certificate-service. Private download link by 128-bit token. Can no longer be cut |
| G9 | Change requests by staff only | F5: **candidates** request corrections | Candidate-initiated correction request, authenticated by the private certificate link **plus a one-time code sent to the registered phone** (mock provider). Maker-checker by the state office |
| G10 | Bulk verify ≤ 100 | M10: **1,000** per request, an answer for each | Limit 1,000; per-key quota counts items, not requests; per-key concurrency cap (bulkhead) so one portal can't starve others |
| G11 | No partner notifications | F7/M7/T9: **signed webhooks** on cancel or replace to every partner that checked the certificate; survives a partner offline 1 h (deployment plan: 1 day) | verification-service records (partner, certificate) on every partner check; on `revoked`/`superseded` it writes webhook deliveries (outbox pattern) and dispatches them with HMAC-SHA256 signature + timestamp + event id, exponential backoff for ≥ 24 h, then dead-letter. Mock partner receiver that goes offline |
| G12 | Read-model rebuild is a "follow-up" | M11/T4: **mandatory**, identical answers | certificate-service's `outbox_events` becomes the durable, never-pruned **event log** (retention job must not touch it). Replay command republishes the certificate stream to a verification replay queue. Version-guarded projection makes it idempotent. Test: snapshot answers → wipe → rebuild → compare |
| G13 | No live updates | F8 | SSE endpoints in workflow and certificate services, fanned out across instances via Redis pub/sub. The UI subscribes instead of polling |
| G14 | Provider mocks fail deterministically only | Stand-ins must also **time out, report delivery late, go offline** | Mock WhatsApp/SMS with timeout (ambiguous outcome), delayed delivery receipt callback, offline windows. Idempotency key per send so a retry after a timeout can't double-deliver (M4 "exactly one") |
| G15 | verification readiness: RabbitMQ critical | T3/M6: verification keeps working when everything else struggles | Make RabbitMQ a degradable dependency for verification (ADR-021 mechanism). The existing test asserting 503 on broker loss must change, a deliberate behaviour change |
| G16 | "Start with `docker compose --profile apps up`", seed separate | T7/D3: **one command**, demo data included | Compose runs migrations + seed + all services + web by default |
| G17 | Not a git repository | Evaluation: **meaningful commits**; D1 public repo | `git init` and commit per milestone (needs the user's go-ahead) |
| G18 | API.md only | D5: **OpenAPI** with webhook signature docs and examples | `docs/openapi.yaml` + webhook verification guide |
| G19 | No DEPLOYMENT.md, no requirements note, no AI-usage section | D2/D4 | Write them; the requirements note goes at the top of the README |
| G20 | Integration tests never run (no Docker) | Tests must **pass** | Highest delivery risk: needs a machine with Docker before the deadline |

M1 work that **stays valid**: outbox relay with confirms, consumer retry/DLQ, inbox, JWT/RBAC,
correlation, readiness. Required M1 follow-ups from this analysis: add `QUALITY_OFFICER` to
`ROLES` and the Prisma enum (G2); never prune certificate-service's outbox (G12); verification
readiness (G15).

## Revised milestones (priority = evaluation order: correctness of the core first)

| # | Milestone | Covers | Depends on |
|---|---|---|---|
| M0 | Scaffold, contracts, schemas, migrations, docs | — | done |
| M1 | Platform plumbing (outbox, consumer, inbox, retry/DLQ, auth, correlation, health) | T2 T6 T10 N5 | built; infra run pending (G20) |
| M2 | workflow: rules (versioned, state office), CSV upload, evaluator + override, batch state machine incl. RETURNED/resubmit, quality stage, multi-officer quorum, delegation, audit, approval events | F1–F4, M1 M2 M3, N1 N3 N7 | M1 |
| M3 | certificate: idempotent issuance consumer, durable PDF+QR job, cancel, candidate correction (OTP) + approval, supersede lineage, private download, event log | F4 F5, M5 M8, N2 | M1, M2 events |
| M4 | verification: projection (version guard), public/QR verify, partner keys (state office), bulk 1,000, per-key limits + bulkhead, partner-check index, signed webhooks with long retry, **rebuild by replay** | F6 F7, M6 M7 M10 M11, N4 N6 | M1, M3 events |
| M5 | notification: WhatsApp→SMS dispatcher, timeouts/late DLR/offline mocks, idempotent sends; escalation messages | F5, M4 | M1, M3 events |
| M6 | Deadlines + escalation sweeper, "stuck" view | M9 | M2, M5 |
| M7 | Live updates (SSE + Redis pub/sub), plain React screens, one-command compose with seed | F8, T7, D3 | M2–M5 |
| M8 | Docs: README requirements note, architecture, decisions, AI usage, limitations; SETUP; DEPLOYMENT.md; OpenAPI + webhook guide; demo script; video | D2–D6 | all |

**Recommended order if time runs short** (depth over breadth): M2 core (state machine, quorum
race, versioned rules, override, audit) → M3 issuance (+ crash-safe generation) → M4
verification + cancel webhooks + rebuild → M5 → M8 docs (they carry three of the eight
criteria) → M6 → M7. Even the minimal versions of M6/M7 must exist, because they're
requirements, not extras.

## M1 · Platform plumbing: implemented, unit-tested. Infra acceptance still pending

**Status (2026-11-28).** Items 1–4 are implemented in `packages/service-kit` and wired into the
services. The infra-free parts are covered by unit tests with mocks: outbox relay, consumer
retry/DLQ, inbox, JWT/RBAC, correlation and readiness. **Not yet run against real Postgres or
RabbitMQ**: Docker wasn't available. The integration suite
(`services/certificate-service/test/integration/platform.integration.ts`) is written and
typechecks, and `npm run test:integration` currently **fails by design** with "infrastructure
unreachable". M1 counts as done only once that suite passes on `npm run infra:up && npm run db:migrate`.

Differences from the plan below (see ADR-020…022): JWT uses `node:crypto`, not `jsonwebtoken`.
DLQ routing republishes with reason headers (with a `nack` fallback). The inbox uses
`ON CONFLICT DO NOTHING`, not "catch P2002". Consumers are **not attached yet**: they attach in
M3–M5 with their handlers. The broker-outage acceptance check is simulated in the integration
suite by toggling publisher readiness. Stopping a real RabbitMQ is still a manual check.

Original plan:

In `packages/service-kit`:
1. **`OutboxRelay`**: every `OUTBOX_POLL_INTERVAL_MS`, in a transaction:
   `SELECT … FROM outbox_events WHERE "publishedAt" IS NULL ORDER BY "createdAt" LIMIT n FOR UPDATE SKIP LOCKED`,
   publish each to `skillpass.events` with `persistent`, `messageId=eventId`,
   `waitForConfirms()`, then set `publishedAt`. On failure, increment `attempts`, record
   `lastError` and back off. Only runs while `AmqpClient.isReady()`. Plus a helper
   `enqueueEvent(tx, envelope)` that uses `createEvent()` from contracts.
2. **`startConsumer(channel, queueDef, handler)`**: `prefetch`, `parseEvent()` (permanent
   failure → `nack(false,false)` → DLQ), handler errors → republish to `.retry` with
   retry-count+1 or DLQ when exhausted, then ack. Plus a helper
   `claimEvent(tx, consumer, event)` that inserts into `processed_events` and returns `false` on
   duplicate (P2002). Consumers re-attach on reconnect via `onConnected`.
3. **Auth**: `signAccessToken` / `requireAuth` / `requireRole(...roles)` (jsonwebtoken, HS256),
   `JWT_SECRET` added to every service's env schema. workflow-service gets `POST /auth/login`
   (scrypt) and a seed script with one user per role, two district officers in one district,
   and a second district.
4. **Integration harness**: `npm run test:integration` against `docker compose` infra. It
   **fails** if infra is unreachable rather than silently skipping. Each run uses a unique
   queue suffix and fresh rows.

Acceptance:
- Commit an outbox row while RabbitMQ is stopped, start RabbitMQ, and the event is delivered exactly once to the queue.
- Deliver the same envelope twice and the handler's side effect happens once.
- Invalid payload → in DLQ immediately. A handler that throws 3 times then succeeds → processed after ~3 × retry delay.
- A token with the wrong role → 403. Missing or expired → 401.

## M2 · workflow-service (F1–F4, M1 M2 M3 M9 partial, N1 N3 N7)
- Schema migration `0003`: `QUALITY_OFFICER` role; batch states `DRAFT → SUBMITTED →
  [QUALITY_REVIEW if large] → DISTRICT_APPROVED → STATE_APPROVED`, plus `RETURNED` (back to the
  centre, editable, resubmittable) and `REJECTED` (terminal); `submissionRound` on batch,
  evaluations and approvals; `Delegation`; per-stage `dueAt`; `EligibilityOverride`.
- Rule sets (STATE_OFFICER): create a DRAFT version, activate (retire old + activate new in
  one transaction). Rules in data, never edited after activation.
- **CSV upload** (M1): parse and validate every row (types, ranges, E.164 phone, duplicate
  enrolment numbers within the file and the batch), return **all** row errors with line
  numbers, persist all-or-nothing in one transaction.
- Eligibility evaluator: a pure function with table-driven boundary tests. Preview shows
  per-rule pass/fail ("who qualifies and why"). Submit pins the ACTIVE rule set (M2).
- Decisions (approve / reject / **return with reason**) per stage. District quorum: lock the
  batch row, unique `(batch, round, stage, officer)`, transition exactly once at quorum (M3).
  A delegate acts `onBehalfOf` the absent officer, but one human never counts twice and an
  ended or revoked delegation grants nothing (N1).
- State approval: STATE_APPROVED + one `certification_approved` outbox row per eligible or
  **overridden** candidate (override needs state office + reason, N3), in one transaction.
  Audit row for every transition with actor, on-behalf-of, rule version and correlationId (N7).
- Tests: evaluator boundaries; upload with bad rows leaves nothing behind; concurrent
  approvals advance once; wrong district / wrong stage / ended delegation → 403; decided batch
  keeps its rule version after a rule change.

## M3 · certificate-service (F4 F5, M5 M8, N2 N4)
- Issuance consumer (`idempotentHandler`): number + 128-bit code, ISSUED v1, audit,
  `certificate.issued`. Business duplicate (same candidate+course) → ack, no second certificate
  (partial unique index, N2).
- **Durable PDF+QR job** per certificate (job row in the same transaction; worker leases with
  `SKIP LOCKED`; output keyed by certificate id + version, so a crash mid-batch resumes with no
  gaps or duplicates, M5). Private download by token (N6).
- Cancel (state office) → REVOKED + `certificate.revoked`. Candidate correction request
  (private link + phone OTP) → state office approves or rejects → old SUPERSEDED pointing to
  the new one, new ISSUED, both events in one transaction (M8).
- `outbox_events` kept forever as the certificate **event log** and replay source (M11).
- Tests: same event twice → one certificate; crash between issue and PDF → resumes;
  correction lineage; cancel visible as not valid.

## M4 · verification-service (F6 F7, M6 M7 M10 M11, N4 N6, T3)
- Projection consumer: version-guarded upsert; cache invalidation on revoke/supersede.
- Public verify (masked name), QR verify (full name only with the code, constant-time compare).
- Partner API keys (state office; hashed; revocable). Bulk ≤ **1,000** with a per-item answer.
  Per-key item quota (Redis, in-memory fallback) + per-key concurrency cap → `429` +
  `Retry-After` for that key only.
- Partner-check index + **signed webhooks** (HMAC-SHA256 over `timestamp.body`, headers with
  event id and timestamp, replay window documented) on revoke/supersede. Delivery rows written
  in the projection transaction; dispatcher with exponential backoff ≥ 24 h, then dead-letter
  and visible to the state office. Mock partner receiver that can go offline.
- **Rebuild**: wipe the read model → replay the certificate event log → identical answers.
- Readiness: Postgres critical; RabbitMQ and Redis degradable (G15).
- Tests: out-of-order events never resurrect; verify works with workflow and certificate
  services stopped; 1,000-item bulk; over-limit key throttled while another key is unaffected;
  webhook to an offline partner delivered after it returns, with a verifiable signature;
  rebuild equality.

## M5 · notification-service (F5, M4)
- Consumer creates one notification per (event, template) (`dedupKey`). Dispatcher leases due
  rows; WhatsApp with backoff, then SMS fallback; FAILED + `notification.failed`.
- Provider stand-ins: fail, **time out (ambiguous)**, **late delivery receipts** (callback
  endpoint), offline windows. Each send carries an idempotency key, so a retry after a timeout
  can't produce a second delivery.
- Tests: 75-candidate batch with flaky providers → exactly one delivered message per candidate;
  WhatsApp down → SMS; late receipt after a retry → still one delivery; two dispatchers never
  send the same attempt.

## M6 · Deadlines and escalation (M9, F4 "see what is stuck")
- Stage deadlines in data. Sweeper (multi-instance safe): past due → reassign to the active
  delegate, otherwise escalate to a senior (audit + event + notification). "Stuck" endpoint:
  overdue batches, DLQ depth, failed notifications and webhooks, outbox backlog.
- Tests: an officer on leave with 10 batches → all reassigned or escalated, none silently
  overdue; an expired delegation is not used.

## M7 · Live updates, UI, one-command start (F8, T7, D3)
- SSE streams (batch status, certificate status) fed by events, fanned out via Redis pub/sub.
- Plain React screens: centre (upload, preview, submit, status), officer queue + delegation,
  state office (rules, final approval, stuck, cancel, corrections, partner keys), public and QR
  verify, candidate download and correction.
- `docker compose up` brings up infra, migrations, seed and every service and the web app.

## M8 · Submission documents (D2–D6)
README (requirements note first, architecture diagram, boundaries and events, decisions, AI
usage, known bugs and next steps), SETUP.md (including "stop a service and watch"),
DEPLOYMENT.md (all eight required topics, sized for the stated load), `docs/openapi.yaml` +
webhook verification guide + event catalogue, demo script, 2-minute video.

## Cut list (only nice-to-haves; every F/M/N/T/D item above is required)
1. Hash-chained audit rows (tamper evidence)
2. DLQ replay endpoint (use the RabbitMQ UI "move messages" instead)
3. XLSX upload (keep CSV) if no parser dependency is approved
4. UI polish (the brief: "a plain, functional interface is enough")

Never cut: outbox, idempotent consumers, DB constraints, RBAC + delegation checks, crash-safe
generation, signed webhooks, rebuild, and the tests for every moment and never-rule.

## Known follow-ups (not in hackathon scope)
Inbox retention job (the certificate outbox/event log is **never** pruned) · RS256/JWKS ·
separate migration and runtime DB roles · multi-stage Docker images · metrics endpoint
(Prometheus).
