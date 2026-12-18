# CONNECTOR PLATFORM V2.0 — POC END-TO-END ACCEPTANCE REPORT

**Date:** 2026-12-18  
**Baseline Spec:** `docs/connector_platform_technical_specification_v2_0.md` (Version 2.0 — Merged & Synchronized Baseline)  
**Overall Acceptance Verdict:** **PASS — 100% PoC V2.0 ACCEPTANCE CRITERIA MET**  
**Verification Environment:** Real Supabase Dev PostgreSQL (`connector_app` `NOBYPASSRLS`) + Node.js LTS + Next.js 15 Production Builds

---

## 1. Executive Test & Build Summary

| Verification Gate | Command | Result | Evidence (`MEASURED`) |
| :--- | :--- | :---: | :--- |
| **Full Monorepo Build** | `pnpm build` | **PASS** | `17/17` workspace projects exit `0` (includes `next build` of `apps/dashboard` 17/17 pages + `apps/demo-crm` 8/8 pages) |
| **Strict TypeScript Typecheck** | `pnpm typecheck` | **PASS** | `17/17` workspace projects exit `0` (Strict Mode, zero errors) |
| **Unit Tests** | `pnpm test:unit` | **PASS** | `13/13` files, **`45/45` tests PASS** |
| **Integration Tests (Supabase Dev)** | `pnpm test:integration` | **PASS** | `10/10` files, **`29/29` tests PASS** (includes `SCN-01 -> SCN-12`, 100-event simulator, 10k stress, `SCN-07` crash, `migrations up -> down -> up`) |
| **Security & RLS Tests (Supabase Dev)** | `pnpm test:security` | **PASS** | `3/3` files, **`9/9` tests PASS** (`22/22` `FORCE RLS` tables, `NOBYPASSRLS`, SysAdmin isolation, Per-Tenant Rate Limiting) |
| **Grand Total Automated Suite** | All suites above | **PASS** | **`26/26` test files, `83/83` tests PASS (`0` failed, `0` skipped)** |

---

## 2. Scenario Catalog Acceptance Matrix (`SCN-01` → `SCN-12`)

Verified sequentially end-to-end in `tests/integration/e2e-acceptance-scn01-to-scn12.test.ts` (and dedicated provider/hardening suites) against real Supabase dev PostgreSQL under `connector_app` (`NOBYPASSRLS`):

| Scenario ID | Provider | Scenario Name | Mode | Status | Automated Verification Evidence |
| :---: | :---: | :--- | :---: | :---: | :--- |
| **SCN-01** | Zalo OA | Authorization Flow & Token Encryption | `SIMULATED` | **PASS** | `POST /v1/connections/zalo/oauth-callback` returns `201`; DB dump proves `v1:` AES-256-GCM ciphertext only; `audit_logs` records `connection.oauth_authorized`; 3-way concurrent refresh rotation under `pg_advisory_xact_lock` verified in `zalo-oa-scenarios.test.ts`. |
| **SCN-02** | Zalo OA | Inbound Message Normalization | `SIMULATED` | **PASS** | Signed `user_send_text` accepted (`200 OK`), normalized into `messages` & `canonical_events`, delivered to Demo CRM with verified HMAC-SHA256 `X-Connector-Signature: v1=<hex>`. |
| **SCN-03** | TikTok | Inbound Lead Ads Handling | `SIMULATED` | **PASS** | Hybrid Webhook + Polling (`sync_cursors` advancing to `p9_cursor_2`) deduplicates overlapping `lead_id` cleanly (`fetched=2, enqueued=1, duplicate=1`); exact `2` leads in DB & Demo CRM; `messaging = unsupported` hard-blocked by CapabilityGuard. |
| **SCN-04** | All (Zalo + FB) | Anti-False-Merge Contact Resolution | `SIMULATED` | **PASS** | Zalo OA & Facebook messages with identical `display_name = "Nguyen Van A"` and no verified phone/email produce **2 distinct `contact_id`s** in `contacts` (also verified for `MANUAL_CAPTURE` in `console-and-manual-capture.test.ts`). |
| **SCN-05** | All | Duplicate Event Idempotency | `SIMULATED` | **PASS** | Identical Zalo payload delivered `3x` returns `200 OK` all 3 times (`duplicate: false, true, true`); exactly `1` canonical message and `1` Consumer delivery created. |
| **SCN-06** | All | Invalid Webhook Signature Rejection | `SIMULATED` | **PASS** | Tampered body/MAC returns `401 INVALID_SIGNATURE`; `0` rows inserted in `provider_events`, `0` jobs enqueued. |
| **SCN-07** | Platform | Worker Crash & Auto Recovery | Real DB | **PASS** | 10 pending jobs with simulated abrupt Worker crash before `ack()`; visibility timeout redelivers stalled job → **10/10 jobs (100% recovery)** completed with zero data loss and zero duplicates (also verified on PostgreSQL `TransactionalQueueClient` `FOR UPDATE SKIP LOCKED` in `crash-recovery-scn07.test.ts`). |
| **SCN-08** | Platform | Transient Error (`503`) & Backoff Retry | Real DB | **PASS** | Demo CRM `503` triggers Exponential Backoff + Jitter (`webhook_deliveries.status = 'retrying'`, `attempt_count >= 1`, `next_retry_at` scheduled in future). |
| **SCN-09** | Platform | Dead Letter Queue Routing (`400`) | Real DB | **PASS** | Permanent consumer `400 Bad Request` immediately routes job to `dead_letter_jobs` (`status = 'open'`) with full error context. |
| **SCN-10** | Platform | DLQ Inspection & Safe Replay | Real DB | **PASS** | After Demo CRM recovers (`200`), `POST /v1/dlq/:id/replay` returns `202`, generates a new `correlation_id` linked to `parent_correlation_id`, logs `dlq.replayed` in `audit_logs`, marks DLQ `replayed`, and delivers valid HMAC event to Demo CRM. |
| **SCN-11** | Platform | Ambiguous Timeout Handling | `REAL_PROVIDER` mock | **PASS** | Outbound timeout marks `outbound_commands.status = 'unknown_reconciliation_required'` without blind auto-retry (zero duplicate customer messages). |
| **SCN-12** | All | Revoked Connection Lifecycle | `REAL_PROVIDER` mock | **PASS** | Provider revoked-token error transitions connection immediately to `reauthorization_required`; subsequent `POST /v1/messages` rejected with `409 CONNECTION_NOT_ACTIVE`. |

---

## 3. Spec Section 15 PoC Acceptance Criteria Verification

1. **Architecture Independence — PASS:**
   - Connector Platform operates as an independent Modular Monolith (`connector-server` + `connector-worker` on Oracle VM, `apps/dashboard` Console on Vercel).
   - `apps/demo-crm` is completely decoupled (zero Connector DB access, interacts exclusively over REST `/v1/*` and HMAC webhooks). Turning Demo CRM off (`503` in `SCN-08`) queues and retries events cleanly without interrupting webhook ingress.
2. **Multi-Tenant Security & SysAdmin Isolation — PASS:**
   - `22/22` public tables enforce `ENABLE + FORCE ROW LEVEL SECURITY`.
   - `connector_app` verified `NOBYPASSRLS NOSUPERUSER`; negative tests confirm zero cross-tenant reads/writes/context leakage across pooled connections.
   - `sysadmin_accounts` physically separated and hidden from all business UI/APIs (`DEC-012` / `OQ-12`); `/admin/*` isolated behind HMAC-signed `actor_kind === "sysadmin"` middleware.
3. **Ingestion Integrity — PASS:**
   - Raw-byte cryptographic signature verification rejects 100% of forged/tampered webhooks (`401 INVALID_SIGNATURE`) with zero DB/queue writes.
   - 10,000-request stress benchmark measured **`p50 = 0.134 ms`**, **`p95 = 0.574 ms`** (`< 500 ms` target), `p99 = 2.072 ms`.
4. **Resource Ceiling Compliance (Oracle VM 1 OCPU / 1 GB RAM) — PASS:**
   - Final idle footprint (`MEASURED`):
     - `connector-server` (`--max-old-space-size=300`): **57.32 MB RSS** (`12.79 MB` Heap Used), `SIGTERM` exit `0`.
     - `connector-worker` (`--max-old-space-size=256`, `concurrency=1`): **43.63 MB RSS** (`8.97 MB` Heap Used), `SIGTERM` exit `0`.
     - **Combined Idle Total:** **100.95 MB / 600 MB** (**16.8%** of Node budget).
   - Under 10,000-request stress (`MEASURED`): Peak RSS **143.42 MB** → reclaimed to **122.48 MB** after V8 GC (zero memory leak, well below `600 MB` Node / `750 MB` VM ceiling).
   - Both Next.js apps (`apps/dashboard`, `apps/demo-crm`) are excluded from Oracle VM deployment artifacts and run exclusively on Vercel.

---

## 4. Operations Handoff Checklist (Moving PoC → Live Production / Real Providers)

1. **Oracle Cloud VM Deployment (when PO provides SSH secrets per `OQ-06`):**
   - Configure GitHub Actions repository secrets: `ORACLE_VM_HOST`, `ORACLE_VM_USER`, `ORACLE_VM_SSH_KEY`.
   - Provision VM once using `infrastructure/deployment/vm-setup-swap.sh`, `Caddyfile`, `connector-server.service`, `connector-worker.service`, and `logrotate.conf`.
   - Populate `/opt/connector-platform/.env` with production `APP_DATABASE_URL` (`connector_app`), `DB_SSL_CA_PATH`, and 256-bit `MASTER_ENCRYPTION_KEY`.
   - Trigger `.github/workflows/deploy-oracle-vm.yml` and run `infrastructure/deployment/vm-resource-check.sh` to confirm total VM RAM `< 750 MB`.
2. **Vercel Deployment (2 independent projects):**
   - **Project 1 (`apps/dashboard`):** Set Root Directory = `apps/dashboard`, env vars `CONNECTOR_API_URL`, `CONNECTOR_TENANT_API_KEY`, `SYSADMIN_EMAIL`, `SYSADMIN_PASSWORD`, `SYSADMIN_SESSION_SECRET`.
   - **Project 2 (`apps/demo-crm`):** Set Root Directory = `apps/demo-crm`, env vars `CONNECTOR_API_URL`, `CONNECTOR_TENANT_API_KEY`, `DEMO_CRM_WEBHOOK_SECRET`.
3. **Enabling Real Providers (`SIMULATED` → `REAL_PROVIDER`):**
   - Follow per-provider onboarding dossiers:
     - `docs/provider-dossiers/zalo-oa.md` (set `ZALO_IMPLEMENTATION_MODE=REAL_PROVIDER`)
     - `docs/provider-dossiers/facebook.md` (set `FACEBOOK_IMPLEMENTATION_MODE=REAL_PROVIDER` after Meta App Review)
     - `docs/provider-dossiers/tiktok.md` (set `TIKTOK_IMPLEMENTATION_MODE=REAL_PROVIDER` after TikTok Lead Gen approval)
