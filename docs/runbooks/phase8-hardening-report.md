# Phase 8 — Reliability, Security & Hardening Verification Report

**Date:** 2026-12-18  
**Platform:** Connector Platform V2.0 (Modular Monolith — Oracle VM 1 OCPU / 1 GB RAM Target)  
**Environment:** Real Supabase Dev PostgreSQL (`connector_app` `NOBYPASSRLS`) + Local Node.js LTS Runtime

---

## 1. Per-Tenant Rate Limiting & Error Hardening (`US-8.1`)

- **Implementation:** `apps/api/src/plugins/rate-limiter.ts` (`InMemoryRateLimiter` — Zero Redis, safe for 1 GB RAM VM).
- **Controls:**
  - Bounded `Map<string, RateBucket>` (`maxBuckets = 10,000`) with automatic `.unref()` periodic expiry sweep AND approximate-LRU overflow eviction to guarantee O(1) bounded memory under high-cardinality IP/tenant bursts.
  - Per-tenant key (`tenant:<tenant_id>`) on all `/v1/*` routes after Bearer API key authentication so Tenant A exhausting its quota (`429 RATE_LIMIT_EXCEEDED` + `Retry-After`) **never** throttles Tenant B.
  - Per-IP webhook ingress limiter on `/webhooks/*` while keeping `/healthz`, `/readyz`, and `/v1/healthz` completely exempt for systemd/Caddy probes.
  - Error handler redacts accidental `Bearer ...` / `cp_live_...` fragments in `4xx` responses and returns generic sanitized envelopes for `5xx` without leaking stack traces or DB internals.
- **Verification:**
  - `tests/unit/rate-limiter.test.ts` (**3/3 PASS**): Per-tenant isolation, `Retry-After` header, window expiry cleanup (`size() === 0`), strict `maxBuckets` cap under 500 unique IPs, `429` on webhook flood with `/healthz` exempt.
  - `tests/security/hardening-rls-and-sysadmin-isolation.test.ts` (**PASS**): Verified over live `/v1/metrics` on Supabase dev that Tenant A hitting `429` still allows Tenant B `200 OK`.

---

## 2. Worker Crash Recovery — `SCN-07` (`US-8.2`)

- **Test:** `tests/integration/crash-recovery-scn07.test.ts` running against real Supabase dev `TransactionalQueueClient` (`queue_jobs` + `SELECT ... FOR UPDATE SKIP LOCKED` + `visible_at` lease).
- **Simulated Failure Modes:**
  1. **Abrupt Pre-Commit Crash (`SIGKILL`):** Worker #1 dequeued `ingest_provider_event` (`readCount = 1`, 1s visibility timeout) and terminated without calling `ack()` or `nack()`. Confirmed concurrent `dequeue()` returned `0` messages during lease, and after lease expiry Worker #2 reclaimed and processed the job to completion with valid Consumer HMAC-SHA256 delivery.
  2. **Post-Commit / Pre-Ack Crash (At-Least-Once Redelivery):** Re-enqueued the identical `ingest_provider_event` payload and reprocessed it via `processNextQueueJob`. Verified DB state under `connector_app` (`NOBYPASSRLS`): **exact counts = `1` `provider_event`, `1` `canonical_event`, `1` `message`, `1` `webhook_delivery`, `1` Consumer HTTP delivery** (zero duplication).
- **Crash Recovery Rate:** **100%** (**PASS**).

---

## 3. 10,000-Request Stress & Memory Leak Verification (`US-8.3`)

- **Test:** `tests/integration/load-10k-memory-check.test.ts` (`10,000` live Fastify HTTP requests: `/healthz`, Zalo webhook ingress across rotating IPs with `maxBuckets = 500`, Facebook GET challenge rejection, `404` error handler).
- **Measured Results (`MEASURED`):**
  - **Total Requests:** `10,000` (completed in `2.65s`)
  - **Latency:** `p50 = 0.134 ms`, **`p95 = 0.574 ms`** (Acceptance Target: `< 500 ms`), `p99 = 2.072 ms`
  - **Memory Checkpoints (`RSS` / `Heap Used`):**

| Checkpoint | RSS (`MEASURED`) | Heap Used (`MEASURED`) |
| :---: | :---: | :---: |
| 2,000 reqs | 96.10 MB | 30.73 MB |
| 4,000 reqs | 108.74 MB | 40.84 MB |
| 6,000 reqs | 125.26 MB | 61.67 MB |
| 8,000 reqs | 143.42 MB (Peak) | 74.98 MB |
| 10,000 reqs | **122.48 MB** (Post-GC) | **39.30 MB** |

- **Conclusion:** V8 GC reclaimed heap/RSS cleanly between 8k and 10k requests (`143.42 MB -> 122.48 MB`), confirming **zero linear memory leak** and peak RSS well within the `300 MB` single-process / `600 MB` Node / `750 MB` VM ceiling.

---

## 4. Multi-Tenant RLS & SysAdmin Isolation Audit (`US-8.4`)

- **Suite:** `pnpm test:security` (`3/3` files, **`9/9` tests PASS** on real Supabase dev using `connector_app` `NOBYPASSRLS NOSUPERUSER`).
- **Verified Security Invariants:**
  - **100% RLS Coverage (`22/22` public tables):** `tenants`, `tenant_api_keys`, `connections`, `connection_credentials`, `provider_events`, `canonical_events`, `contacts`, `channel_identities`, `conversations`, `messages`, `attachments`, `leads`, `webhook_subscriptions`, `webhook_deliveries`, `outbound_commands`, `dead_letter_jobs`, `audit_logs`, `sync_cursors`, `tenant_users`, `user_permission_flags`, `sysadmin_accounts`, `role_templates` all enforce `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`.
  - **Cross-Tenant Zero Leakage:** Tenant A cannot read, update, delete, or insert Tenant B rows across DB queries (`0` rows affected / RLS violation) or `/v1/*` APIs (`404` on cross-tenant DLQ/connection IDs).
  - **Pool Context Hygiene:** Reusing a single pooled DB connection after `withTenantTransaction` (`SET LOCAL app.current_tenant_id`) leaks `0` rows into subsequent unset or cross-tenant transactions.
  - **SysAdmin Isolation (`DEC-012` / `OQ-12`):** Defense-in-depth verified — `connector_app` sees `0` rows on `SELECT * FROM sysadmin_accounts` (RLS) and receives `permission denied` on `UPDATE`/`INSERT` (GRANT layer); `role_templates` enforces `CHECK` constraint forbidding `sysadmin`.

---

## 5. Steady-State Production Process Footprint (`MEASURED`)

Measured on compiled Phase 8 artifacts with production V8 heap caps and graceful `SIGTERM` verification:

| Process | Heap Cap Flag | RSS (`MEASURED`) | Heap Used (`MEASURED`) | `SIGTERM` Exit |
| :--- | :---: | :---: | :---: | :---: |
| `connector-server` | `--max-old-space-size=300` | **57.62 MB** | **12.81 MB** | `0` (Clean) |
| `connector-worker` (`concurrency=1`) | `--max-old-space-size=256` | **44.04 MB** | **9.05 MB** | `0` (Clean) |
| **Combined Oracle VM Node.js Total** | — | **101.66 MB / 600 MB** | **21.86 MB** | **PASS** |
