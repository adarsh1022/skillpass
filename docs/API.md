# REST API boundaries

Status: **contract only**, except `/health/*` (all services) and workflow-service's
`POST /api/v1/auth/login` and `GET /api/v1/auth/me` (M1, unit-tested with mocks, not yet run
against a real database). Each other endpoint gets implemented in the milestone listed in
[ROADMAP.md](ROADMAP.md).

## Conventions (all services)

- Base path `/api/v1`. JSON only. Request bodies are validated with zod, and invalid input returns `400 VALIDATION_FAILED`.
- Error shape: `{ "error": { "code", "message", "details?", "requestId" } }`.
- `X-Request-Id` is accepted (if `[A-Za-z0-9._:-]{1,128}`) or generated. It's echoed back and becomes the `correlationId` of any event the request causes.
- **Staff auth**: `Authorization: Bearer <JWT>` issued by workflow-service and verified locally by every service (ADR-009). Claims: `sub`, `role`, `trainingCenterId?`, `districtCode?`.
- **Partner auth**: `X-API-Key: spk_<prefix>_<secret>` (verification-service only).
- State-machine violations and lost races return `409 CONFLICT`. They never fail silently.
- Lists: `?limit=` (≤100, default 20) and `?cursor=` (opaque).
- Health: `GET /health/live` (process up) and `GET /health/ready` (critical dependencies up: 200 `ready`, 200 `degraded` if only an optional dependency is down, 503 `not_ready`) (ADR-021). No auth.
- `401 UNAUTHORIZED` carries `details.reason` (`TOKEN_MISSING`, `TOKEN_EXPIRED`, `TOKEN_BAD_SIGNATURE`, …) and a `WWW-Authenticate: Bearer` header. `403 FORBIDDEN` means the role isn't allowed.
- A database that's unreachable mid-request returns `503 SERVICE_UNAVAILABLE` with `Retry-After`, not 500.
- Login: `{ email, password }` → `{ accessToken, tokenType: "Bearer", expiresIn, expiresAt, user }`. Wrong password, unknown email and inactive account all return the same `401 INVALID_CREDENTIALS`, and an unknown email still runs scrypt, so timing doesn't reveal which accounts exist.

Roles: `SYSTEM_ADMIN`, `TRAINING_CENTER_ADMIN` (scoped to its center), `DISTRICT_OFFICER`
(scoped to its district), `STATE_OFFICER`, plus partner API keys and anonymous public callers.

There is deliberately **no endpoint that creates a certificate**. Issuance happens only by
consuming `workflow.candidate.certification_approved` (ADR-001).

## workflow-service :4001

| Method & path | Who | Purpose | M |
|---|---|---|---|
| `POST /api/v1/auth/login` | public | Email + password → access token | M1 |
| `GET /api/v1/auth/me` | any staff | Current identity and scope | M1 |
| `POST /api/v1/training-centers` / `GET` | SYSTEM_ADMIN / staff | Manage centers | M2 |
| `POST /api/v1/courses` / `GET` | SYSTEM_ADMIN / staff | Manage courses | M2 |
| `POST /api/v1/courses/:code/rule-sets` | SYSTEM_ADMIN | Create a DRAFT rule set as version n+1 | M2 |
| `POST /api/v1/courses/:code/rule-sets/:version/activate` | SYSTEM_ADMIN | DRAFT → ACTIVE, and the previous ACTIVE → RETIRED, in one transaction | M2 |
| `GET /api/v1/courses/:code/rule-sets` | staff | Version history | M2 |
| `POST /api/v1/batches` | TC_ADMIN | Create a DRAFT batch for the caller's own center | M2 |
| `GET /api/v1/batches?status=` | staff (scoped) | List batches. TC admins see their own center, district officers their district | M2 |
| `GET /api/v1/batches/:id` | staff (scoped) | Batch, candidates, evaluations, approvals | M2 |
| `POST /api/v1/batches/:id/candidates` | TC_ADMIN | Bulk add/replace candidates (DRAFT only) | M2 |
| `POST /api/v1/batches/:id/eligibility-preview` | TC_ADMIN | Evaluate against the current ACTIVE rules without persisting | M2 |
| `POST /api/v1/batches/:id/submit` | TC_ADMIN | Pin the ACTIVE rule set, persist evaluations, DRAFT → SUBMITTED | M2 |
| `POST /api/v1/batches/:id/district-decisions` | DISTRICT_OFFICER (same district) | `{decision, comment}`. Moves to DISTRICT_APPROVED once `requiredDistrictApprovals` distinct officers approve. Any rejection → REJECTED | M2 |
| `POST /api/v1/batches/:id/state-decisions` | STATE_OFFICER | Final approval: STATE_APPROVED plus one outbox event per eligible candidate, or REJECTED | M2 |
| `GET /api/v1/audit?entityType=&entityId=` | SYSTEM_ADMIN, STATE_OFFICER | Immutable audit trail | M2 |

## certificate-service :4002

| Method & path | Who | Purpose | M |
|---|---|---|---|
| `GET /api/v1/certificates?batchId=&candidateId=&status=` | staff (scoped) | List | M3 |
| `GET /api/v1/certificates/:id` | staff (scoped) | Detail, including the lineage (replaces / replaced by) | M3 |
| `GET /api/v1/certificates/:id/audit` | staff | Audit trail | M3 |
| `POST /api/v1/certificates/:id/change-requests` | TC_ADMIN, DISTRICT_OFFICER, STATE_OFFICER | `{type: CANCELLATION\|CORRECTION\|REPLACEMENT, reason, proposedChanges?}`. At most one PENDING per certificate | M3 |
| `GET /api/v1/change-requests?status=PENDING` | STATE_OFFICER | Review queue | M3 |
| `POST /api/v1/change-requests/:id/approve` | STATE_OFFICER ≠ requester | CANCELLATION → REVOKED. CORRECTION/REPLACEMENT → old SUPERSEDED and a new certificate ISSUED. Events go to the outbox | M3 |
| `POST /api/v1/change-requests/:id/reject` | STATE_OFFICER ≠ requester | Reject with a comment | M3 |
| `GET /api/v1/certificates/:id/print` | staff (scoped) | Printable HTML with the QR code | stretch |

## verification-service :4003

This service reads only its own read model and never calls another service.

| Method & path | Who | Purpose | M |
|---|---|---|---|
| `GET /api/v1/public/verify/:certificateNumber` | public, rate-limited per IP | Status, course, center, issue date, **masked** holder name (`A*** V****`). Points a SUPERSEDED certificate to its replacement | M4 |
| `GET /api/v1/public/verify/:certificateNumber?code=:verificationCode` | public (QR target), rate-limited | Same, plus the **full** holder name when the code matches. A wrong code returns `CODE_MISMATCH` and is logged | M4 |
| `GET /api/v1/partner/verify/:certificateNumber` | partner API key, rate-limited per key | Full record | M4 |
| `POST /api/v1/partner/verify/bulk` | partner API key | `{certificateNumbers: string[≤100]}` → per-item results in input order. Unknown numbers get per-item `NOT_FOUND`, not a request failure | M4 |
| `POST /api/v1/admin/partner-keys` | SYSTEM_ADMIN | Create a key. The plaintext is returned **once** | M4 |
| `DELETE /api/v1/admin/partner-keys/:id` | SYSTEM_ADMIN | Revoke (takes effect immediately; key lookups aren't cached) | M4 |

Rate limiting returns `429 RATE_LIMITED` with `Retry-After` and `RateLimit-*` headers.

## notification-service :4004

There's no send endpoint. Notifications are created only from events.

| Method & path | Who | Purpose | M |
|---|---|---|---|
| `GET /api/v1/notifications?status=&sourceEventId=` | SYSTEM_ADMIN, STATE_OFFICER | List | M5 |
| `GET /api/v1/notifications/:id` | SYSTEM_ADMIN, STATE_OFFICER | Detail with every delivery attempt | M5 |
| `POST /api/v1/notifications/:id/retry` | SYSTEM_ADMIN | FAILED → PENDING (attempt counters kept, so the history isn't lost) | M5 |
