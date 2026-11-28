# API reference (public, staff, partner) and webhooks

Every endpoint below is implemented and covered by tests unless marked *planned*. The event
catalogue that services exchange is in [EVENTS.md](EVENTS.md).

Base URLs (local): workflow `:4001`, certificate `:4002`, verification `:4003`, notification
`:4004`. Behind the web container all of them are under `http://localhost:8080/svc/<service>/…`.

## Conventions
- JSON everywhere except the spreadsheet upload (raw CSV/XLSX body) and the PDF download.
- **Errors:** `{ "error": { "code", "message", "details?", "requestId" } }`
- **`X-Request-Id`:** sent or generated, echoed back, and becomes the `correlationId` of every
  event the request causes. One id traces a batch across all four services.
- **Health:** `GET /health/live` · `GET /health/ready` → `200 ready` | `200 degraded` (an
  optional dependency is down: Redis or RabbitMQ for verification, outbox relays) |
  `503 not_ready`.

| HTTP | `error.code` | When |
|---|---|---|
| 400 | `VALIDATION_FAILED` (details: `[{path, message}]`), `INVALID_JSON`, `BAD_REQUEST` | bad input |
| 401 | `UNAUTHORIZED` (details.reason: `TOKEN_MISSING`, `TOKEN_EXPIRED`, `TOKEN_BAD_SIGNATURE`, `TOKEN_MALFORMED`, `TOKEN_INVALID_CLAIMS`, `TOKEN_UNSUPPORTED_ALG`), `INVALID_CREDENTIALS` | no or bad credentials. Response has `WWW-Authenticate: Bearer` |
| 403 | `FORBIDDEN` | role or step not yours (N1), maker-checker |
| 404 | `NOT_FOUND` | also for out-of-scope resources (doesn't reveal that they exist) |
| 409 | `CONFLICT` | state machine (e.g. batch not awaiting a decision), already decided, pending request exists |
| 413/415 | `PAYLOAD_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` | upload |
| 422 | `SPREADSHEET_INVALID` (details: `[{line, column, value, message}]`) | spreadsheet rows invalid; **nothing saved** |
| 429 | `RATE_LIMITED` | with `Retry-After`, `RateLimit-Limit/Remaining/Reset` |
| 503 | `SERVICE_UNAVAILABLE` | database unreachable mid-request, with `Retry-After: 5` |

## Authentication
- **Staff:** `POST /api/v1/auth/login` (workflow) → `Authorization: Bearer <JWT>` (HS256, 1 h,
  claims `sub, role, trainingCenterId?, districtCode?`). Verified locally by every service.
  Roles: `SYSTEM_ADMIN`, `TRAINING_CENTER_ADMIN` (own centre), `DISTRICT_OFFICER` (own district
  plus districts covered through an active hand-over), `STATE_OFFICER`.
- **Partners:** `X-API-Key: spk_<prefix>_<secret>`, issued by the state office.
- **Candidates and the public:** no login. The certificate's private code (in the QR and in the
  WhatsApp/SMS link) proves possession.

```http
POST /api/v1/auth/login
{"email":"state@skillpass.local","password":"SkillPass#dev1"}
→ 200 {"accessToken":"eyJ…","tokenType":"Bearer","expiresIn":3600,"expiresAt":"…","user":{"id":"…","role":"STATE_OFFICER",…}}
→ 401 {"error":{"code":"INVALID_CREDENTIALS","message":"Invalid email or password",…}}   (same for unknown email / wrong password / inactive)
```
`GET /api/v1/auth/me` (any staff) → current user and token scope.

## workflow-service
| Method & path | Who | Purpose |
|---|---|---|
| `GET /api/v1/courses` | staff | courses with their ACTIVE rule set |
| `POST /api/v1/courses` | STATE_OFFICER, SYSTEM_ADMIN | `{code, name}` |
| `GET /api/v1/courses/:code/rule-sets` | staff | version history (`ACTIVE`/`RETIRED`) |
| `POST /api/v1/courses/:code/rule-sets` | STATE_OFFICER | publish version n+1 and retire the previous, in one transaction |
| `POST /api/v1/batches` | TRAINING_CENTER_ADMIN | create DRAFT for own centre |
| `GET /api/v1/batches?status=` | staff (scoped) | list |
| `GET /api/v1/batches/stuck` | STATE_OFFICER, SYSTEM_ADMIN | overdue stages and escalations (M9) |
| `GET /api/v1/batches/:id` | staff (scoped) | batch, decisions, audit trail |
| `PUT /api/v1/batches/:id/candidates` | TC admin (own, DRAFT/RETURNED) | **raw body** spreadsheet, replaces this round's candidates |
| `GET /api/v1/batches/:id/eligibility` | staff (scoped) | who qualifies and why (live preview, or pinned results after submit) |
| `POST /api/v1/batches/:id/submit` | TC admin | pin ACTIVE rules, evaluate, → SUBMITTED (round n+1) |
| `POST /api/v1/batches/:id/decisions` | DISTRICT_OFFICER (district stage), QUALITY_OFFICER (quality stage, large batches), STATE_OFFICER (state stage) | `{decision: APPROVE\|RETURN\|REJECT, reason?, onBehalfOf?}` |
| `GET /api/v1/queue` | staff | what is waiting for me |
| `POST /api/v1/delegations` | DISTRICT_OFFICER | `{toEmail, endsAt, reason}`: hand the queue to a colleague |
| `GET /api/v1/delegations` · `POST /api/v1/delegations/:id/revoke` | DISTRICT_OFFICER | list and revoke my hand-overs |
| `GET /api/v1/audit?entityType=&entityId=` | STATE_OFFICER, SYSTEM_ADMIN | immutable audit trail |

```http
PUT /api/v1/batches/3e60…/candidates
Content-Type: text/csv            (or application/vnd.openxmlformats-officedocument.spreadsheetml.sheet)

Enrollment No,Full Name,Phone,Attendance %,Marks,Practical,Date of Birth
E-0001,Asha Verma,9876543210,92,78,Yes,2004-03-15
E-0002,Rahul Patil,12345,88,65,Yes,2003-11-02

→ 422 {"error":{"code":"SPREADSHEET_INVALID","message":"The spreadsheet has 1 problem(s); nothing was saved",
       "details":[{"line":3,"column":"phone","value":"12345","message":"Phone must be a 10-digit mobile or E.164 (+919876543210)"}]}}
→ 200 {"batchId":"3e60…","round":1,"count":6}
```
Required columns (header spelling is lenient): enrollment no, name, phone, attendance (0–100),
marks (0–100), practical (yes/no). Optional: date of birth (YYYY-MM-DD). Max 5,000 rows, 5 MB.

```http
POST /api/v1/batches/:id/decisions   {"decision":"RETURN","reason":"Recheck marks of E-0004"}
→ 200 {"status":"RETURNED","stage":"DISTRICT"}
POST /api/v1/batches/:id/decisions   {"decision":"APPROVE"}
→ 200 {"status":"DISTRICT_APPROVED","stage":"DISTRICT","approvals":2,"required":2}
→ 409 {"error":{"code":"CONFLICT","message":"Already decided in this round (each officer counts once, …)"}}
POST /api/v1/batches/:id/decisions   {"decision":"APPROVE","onBehalfOf":"<absent officer id>"}
→ 403 when no hand-over from that officer is in force now (ended or revoked)
```
A state approval writes one `workflow.candidate.certification_approved` event per eligible
candidate. A rejection writes `workflow.batch.rejected`.

## certificate-service
| Method & path | Who | Purpose |
|---|---|---|
| `GET /api/v1/certificates?batchId=&status=` | staff (TC admins: own centre) | list (no code or phone) |
| `GET /api/v1/certificates/:id` | staff | detail, lineage (`replaces`/`replacedBy`), audit, `privateLink` (QR target) |
| `GET /api/v1/public/certificates/:number/pdf?code=` | **public, with private code** | PDF with QR. Wrong or missing code → 404. Revoked/replaced PDFs are stamped |
| `POST /api/v1/public/certificates/:number/correction-requests` | **candidate, with code** | `{code, holderName, reason}` → pending CORRECTION |
| `POST /api/v1/certificates/:id/cancellation-requests` | TC admin, DISTRICT/STATE officer | `{reason}` → pending CANCELLATION |
| `GET /api/v1/change-requests?status=PENDING` | STATE_OFFICER, SYSTEM_ADMIN | review queue |
| `POST /api/v1/change-requests/:id/approve` · `/reject` | STATE_OFFICER **≠ requester** | cancellation → REVOKED; correction → old SUPERSEDED + new ISSUED |
| `POST /api/v1/admin/event-log/replay` | SYSTEM_ADMIN | re-publish all `certificate.*` events (read-model rebuild, M11) |

## verification-service
| Method & path | Who | Limit | Purpose |
|---|---|---|---|
| `GET /api/v1/public/verify/:number` | public | 60/min per IP | status, course, centre, **masked** name (`A*** V****`), `replacedBy`, `asOf` |
| `GET /api/v1/public/verify/:number?code=` | public (QR) | same | plus the **full** name when the code matches. A wrong code → `CODE_MISMATCH` with no details |
| `GET /api/v1/partner/verify/:number` | partner key | key quota (items/min) | full record |
| `POST /api/v1/partner/verify/bulk` | partner key | key quota counts **items**; max 2 concurrent requests per key | `{certificateNumbers: string[1..1000]}` → one answer per item, in order |
| `POST /api/v1/admin/partner-keys` | STATE_OFFICER, SYSTEM_ADMIN | | `{partnerName, rateLimitPerMinute?, webhookUrl?}` → `apiKey` and `webhookSecret` **shown once** |
| `GET /api/v1/admin/partner-keys` · `DELETE /api/v1/admin/partner-keys/:id` | STATE_OFFICER, SYSTEM_ADMIN | | list / revoke (immediate) |
| `GET /api/v1/admin/webhook-deliveries?status=` | STATE_OFFICER, SYSTEM_ADMIN | | pending and failed webhooks ("what is stuck") |
| `POST /api/v1/admin/read-model/reset` | SYSTEM_ADMIN | | wipe the read model and its inbox before a replay (M11) |

```http
POST /api/v1/partner/verify/bulk
X-API-Key: spk_3f9a1c2b_…
{"certificateNumbers":["SP-2026-7KQ2-M9XA","SP-2026-FAKE-0000"]}
→ 200 {"count":2,"summary":{"valid":1,"invalid":1},"results":[
        {"certificateNumber":"SP-2026-7KQ2-M9XA","valid":true,"result":"VALID","status":"ISSUED","holderName":"Asha Verma",
         "courseCode":"ELEC-101","courseName":"Electrician Level 1","trainingCenterName":"Pune Skills Centre",
         "issuedAt":"…","revokedAt":null,"replacedBy":null,"replaces":null,"asOf":"…","message":"…"},
        {"certificateNumber":"SP-2026-FAKE-0000","valid":false,"result":"NOT_FOUND","message":"No certificate with this number exists."}]}
→ 429 {"error":{"code":"RATE_LIMITED",…}}  Retry-After: 37   RateLimit-Limit: 5000   RateLimit-Remaining: 0
```
`result` is one of `VALID`, `REVOKED`, `SUPERSEDED`, `NOT_FOUND`, `CODE_MISMATCH`. Default partner
quota: 5,000 items/minute (configurable per key, 1–10,000).

## Partner webhooks
A partner with a `webhookUrl` is notified when **a certificate it has checked** (single or bulk)
is cancelled or replaced. Delivery is at least once: exponential backoff from 5 s up to 15 min
between attempts, for 24 h, then marked FAILED and shown to the state office.

```http
POST <your webhookUrl>
Content-Type: application/json
User-Agent: SkillPass-Webhooks/1
X-SkillPass-Event: certificate.cancelled            (or certificate.replaced)
X-SkillPass-Delivery: 7d1c…                        (unique per delivery; de-duplicate on it)
X-SkillPass-Timestamp: 1764325200                   (unix seconds)
X-SkillPass-Signature: v1=5f2b…                     (hex HMAC-SHA256)

{"type":"certificate.cancelled","eventId":"…","occurredAt":"2026-11-28T12:00:00.000Z",
 "certificate":{"certificateNumber":"SP-2026-7KQ2-M9XA","status":"REVOKED","valid":false,
                "revokedAt":"2026-11-28T12:00:00.000Z","revocationReason":"Fraud","replacedBy":null}}
```
For `certificate.replaced`, `status` is `SUPERSEDED` and `replacedBy` holds the new number.
Payloads carry no personal data. Answer with any 2xx within 5 s. Anything else, or a timeout,
is retried.

**Verifying the signature** (sign `"<timestamp>.<raw body>"` with your `webhookSecret`):
```js
import { createHmac, timingSafeEqual } from 'node:crypto';
function verify(secret, rawBody, headers) {
  const ts = headers['x-skillpass-timestamp'];
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;          // replay window: 5 min
  const expected = 'v1=' + createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  const got = String(headers['x-skillpass-signature']);
  return got.length === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}
```
Compute it over the **raw** request body (before JSON parsing). Then de-duplicate on
`X-SkillPass-Delivery`.

## notification-service
| Method & path | Who | Purpose |
|---|---|---|
| `GET /api/v1/notifications?status=&sourceEventId=` | STATE_OFFICER, SYSTEM_ADMIN | list |
| `GET /api/v1/notifications/:id` | STATE_OFFICER, SYSTEM_ADMIN | detail with every delivery attempt (channel, outcome, late report, duration) |
| `POST /api/v1/notifications/:id/retry` | SYSTEM_ADMIN | *planned* |

There is no endpoint that sends a message or creates a certificate. Both happen only in
response to events.
