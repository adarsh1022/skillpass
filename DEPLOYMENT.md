# Deployment plan

Target load from the brief:
- **200,000 registered users, about 20,000 daily active.**
- **Results-day peak: about 800 batches approved in one hour**, which means about 60,000
  certificates, 60,000 PDFs and 60,000 messages.
- **About 50 partner portals, up to 2 million lookups a day, in bursts.**

This is a plan. Nothing here is deployed.

## 1. Architecture

```
                       ┌──────────── CloudFront (static console + signed PDF URLs) ───────────┐
 Internet ── WAF ── ALB ┤ /svc/workflow      → workflow-service      (ECS Fargate, 2–6 tasks)  │
                        │ /svc/certificate   → certificate-service   (2–4 API + 2–20 workers)  │
                        │ /svc/verification  → verification-service  (3–30 tasks, autoscaled)  │
                        │ /svc/notification  → notification-service  (2–4 API + 2–12 dispatch) │
                        └───────────────────────────────────────────────────────────────────────┘
   RDS PostgreSQL ×4 (one per service, Multi-AZ; verification + 1–2 read replicas)
   RabbitMQ 3-node cluster, quorum queues (Amazon MQ or EC2)  ──  events, retry queues, DLQs
   ElastiCache Redis (rate limits, lookup cache)       S3 (certificate PDFs, versioned, SSE-KMS)
   Secrets Manager + KMS (JWT keys, webhook secrets)   CloudWatch/Grafana + OpenTelemetry traces

   workflow ─outbox→ certification_approved ─→ certificate ─outbox→ certificate.* ─┬→ verification (read model, webhooks)
                                                                                     └→ notification (WhatsApp → SMS)
```

## 2. Hosting and why
- **AWS ap-south-1 (Mumbai)**: candidate data stays in India, and latency is low for users and
  Indian SMS and WhatsApp gateways. A single region with Multi-AZ is enough for this
  availability target. Verification gets a warm standby in ap-south-2 (Hyderabad) (see §5).
- **ECS Fargate** for the four services: stateless containers, per-service autoscaling, and no
  cluster to run. API processes and background workers (relay, consumers, dispatchers) run as
  **separate task families from the same image**, so they scale independently.
- **RDS PostgreSQL, one instance per service**: the code needs no change, only `DATABASE_URL`
  (ADR-003). This removes the dev setup's single failure domain.
- **RabbitMQ cluster with quorum queues** (replicated and durable). Amazon MQ if we don't want
  to operate it ourselves.
- **S3 + CloudFront** for PDFs and the console. **ElastiCache Redis** for rate limits and cache.

## 3. Scaling
| Component | Scales by | Peak need (results day) |
|---|---|---|
| workflow API | horizontal (stateless). Approvals lock one batch row at a time | ~800 approvals/h, trivial |
| outbox relays | one per service instance. `FOR UPDATE SKIP LOCKED` lets several run safely | 60k events/h ≈ 17/s; one relay handles hundreds/s |
| certificate issuance consumers | add consumers (prefetch 10 each). Inbox + unique constraints keep this correct | 17 issues/s; 4–6 consumers |
| PDF rendering | **pre-render worker pool** writing to S3 after issuance (job row in the issue transaction). On-demand rendering stays as the fallback | 60k PDFs/h ≈ 17/s at ~100 ms CPU each → 4–8 vCPU |
| notification dispatchers | add dispatchers (lease + SKIP LOCKED) | 17 msgs/s; the limit is the **provider's rate**, so dispatchers respect a per-provider token bucket |
| verification API | horizontal plus Postgres read replicas plus Redis cache of hot numbers | 2M/day ≈ 23/s average, bursts of 500–1,000 lookups/s (a 1,000-item bulk is one indexed `IN` query) |

**What limits peak throughput:** WhatsApp/SMS provider rate limits, then PDF CPU. Everything
upstream is a queue.

**How the backlog clears:** approvals never wait (outbox). Events queue in RabbitMQ, and
consumers autoscale on queue depth (CloudWatch metric `MessageCount` → ECS target tracking).
Notifications wait in the `notifications` table with `nextAttemptAt`, so the backlog is
durable, ordered and visible. A 60k-message burst at a provider limit of 50 msg/s clears in
about 20 minutes.

## 4. Failure handling
| Failure | What happens | Recovery |
|---|---|---|
| **Service crash** | ECS restarts it. Uncommitted work rolls back, unacked messages are redelivered, inbox prevents double effects, expired leases are picked up | Automatic. Alert if restarts > 3 in 10 min |
| **Broker outage** | Approvals, cancellations and corrections still commit, with events waiting in each outbox. Verification keeps answering from its read model (readiness `degraded`). Consumers reconnect with backoff | On reconnect the relays drain the outboxes (publisher confirms). Alert on outbox age > 2 min |
| **Redis restart** | Rate limiting falls back to per-instance memory and the cache is bypassed. Verification stays up and limited | Automatic. Limits are briefly N× looser across N instances |
| **WhatsApp outage** | Definitive failures switch to SMS at once. Timeouts are retried on WhatsApp first (same idempotency key, so no double send), then SMS | Automatic. Alert on fallback ratio > 20% |
| **SMS outage** | Messages retry with exponential backoff, then go FAILED + `notification.failed`, listed for the state office | `POST /notifications/:id/retry` (planned) or a bulk retry after the outage |
| **Partner webhook down for a day** | Exponential backoff (5 s → 15 min cap) for 24 h, then FAILED and listed in `/admin/webhook-deliveries`. Other partners are unaffected (rows are independent) | Re-queue FAILED deliveries when the partner is back. The partner can also re-check with the bulk API |
| **Slow database** | Readiness check timeouts (2 s) take the instance out of rotation. Prisma pool timeouts return `503 + Retry-After`, not 500. Consumers retry via the TTL retry queue, then the DLQ | Scale the instance or add a read replica for verification. Alert on p95 query time |
| **Approvals service down** | Verification unaffected (no runtime dependency). Partners are unaffected | — |

## 5. Partner API protection
- Keys `spk_<prefix>_<secret>` issued by the state office. Only `sha256` is stored, compared in
  constant time, and revocation takes effect immediately (no key cache).
- **Per-key quota counted in items** (a 1,000-number bulk costs 1,000) with a Redis fixed
  window, plus **at most 2 concurrent requests per key** (bulkhead). Over-limit requests get
  `429` + `Retry-After` + `RateLimit-*` headers, and one portal can't starve others (M10).
- WAF: per-IP rate rules on public verify, body-size limits, geo and bot rules. Public verify
  is per-IP limited and shows only a masked name without the QR code.
- Abuse monitoring: `verification_logs` (hashed IPs) feeds alerts on NOT_FOUND ratio spikes
  (enumeration attempts) and on keys near quota.
- Webhooks are HMAC-SHA256 signed with timestamp and delivery id, with secrets in Secrets
  Manager/KMS. Outbound webhook URLs go through an egress proxy that blocks private address
  ranges (SSRF).

## 6. Certificate file storage and access control
- PDFs in S3 under `certificates/<number>/v<version>.pdf`. The bucket is versioned, encrypted
  with SSE-KMS and blocks public access. A replaced or cancelled certificate gets a new version
  stamped REPLACED/CANCELLED. Old objects are kept, never edited.
- Access only through the service: candidates present number + 128-bit code and receive a
  **CloudFront signed URL valid for 5 minutes**. Staff downloads are checked by role and scope.
  Object keys are never guessable from the number alone.
- Lifecycle: move to S3 Glacier Instant Retrieval after 1 year. The certificate itself is
  re-renderable from the database at any time (generation is deterministic).

## 7. Monitoring and alerting
- **Tracing:** every log line and event carries `correlationId` (the HTTP `X-Request-Id`) and
  `causationId`. Add OpenTelemetry spans across HTTP → outbox → consumer for one waterfall per
  batch.
- **Logs:** pino JSON to CloudWatch Logs, with Logs Insights queries saved per correlation id.
  PII (phones, tokens, codes) redacted at source.
- **Metrics:** outbox lag (oldest unpublished row), queue depth per queue, DLQ depth (alert > 0),
  consumer error rate, notification fallback/failed ratio, webhook FAILED count, verification
  p95 latency and 429 rate, overdue batches (`/batches/stuck`), readiness per service.
- **Alerts** (PagerDuty): DLQ > 0 · outbox lag > 2 min · verification p95 > 300 ms or 5xx > 1% ·
  readiness not_ready > 2 min · notification FAILED > 50/h · webhook FAILED > 0 ·
  escalated batches > 10.

## 8. Rough monthly cost (USD, on-demand, ap-south-1)
| Item | Sizing | ~$/month |
|---|---|---|
| ECS Fargate | ~14 tasks baseline at 0.5 vCPU/1 GB, autoscaling to ~40 on results day | 350 |
| RDS PostgreSQL ×4 | db.t4g.medium Multi-AZ for workflow, certificate, verification (+1 replica); db.t4g.small notification | 700 |
| RabbitMQ | Amazon MQ mq.m5.large cluster (or 3× t4g.medium EC2 self-managed for ~$120) | 600 |
| ElastiCache Redis | cache.t4g.small, replica | 60 |
| S3 + CloudFront | ~150k PDFs/month (~100 KB each), downloads | 25 |
| ALB + WAF | | 60 |
| Logs, metrics, traces | CloudWatch + Grafana Cloud | 150 |
| Secrets Manager, KMS, misc | | 30 |
| **Infrastructure total** | | **≈ 2,000** |
| Messaging (pass-through) | ~12k certificates/month normally (WhatsApp utility ≈ $0.004–0.01, SMS ≈ $0.002–0.003 each); results day 60k | 100–300 |

**Trade-offs:**
- Amazon MQ costs about 5× a self-run cluster but removes broker operations. Choose it until
  there's an ops team.
- Multi-AZ RDS doubles database cost and is required for "verification never goes down".
- Fargate costs more per vCPU than EC2 but autoscales for the results-day spike without capacity
  planning.
- Reserved instances or Savings Plans would cut about 30% once the load is known.
