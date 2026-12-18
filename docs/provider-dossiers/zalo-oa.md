# Provider Verification Dossier — Zalo OA (v3.0 / OAuth v4)

- **Provider:** `zalo` (Zalo Official Account — Business Accounts ONLY)
- **Current PoC Mode:** `SIMULATED` (Ready to switch to `REAL_PROVIDER` via `ZALO_IMPLEMENTATION_MODE=REAL_PROVIDER`)
- **Adapter Package:** `connectors/zalo-oa` (`@connector-platform/connector-zalo-oa`)
- **Last Updated:** 2026-12-18

---

## 1. Official API References & Scope Requirements

| Capability | Technical State | PoC Mode | Endpoint / Event | Scope & Policy Constraints |
| :--- | :--- | :--- | :--- | :--- |
| Inbound Text & Image Message | `supported` | `SIMULATED` / `REAL_PROVIDER` | Webhook: `user_send_text`, `user_send_image` | OA Test or Verified Business OA linked to Zalo App; HTTPS **port 443** only (no custom `host:port`). |
| User Follow / Unfollow | `supported` | `SIMULATED` / `REAL_PROVIDER` | Webhook: `follow`, `unfollow` | Basic OA webhook subscription enabled on Zalo Developers Portal. |
| Outbound CS Message Reply | `supported` | `SIMULATED` / `REAL_PROVIDER` | `POST https://openapi.zalo.me/v3.0/oa/message/cs` | Valid OA `access_token`; user must have interacted within **48-hour** CS window (otherwise error `-230`). |
| OAuth v4 Token Exchange & Refresh | `supported` | `CONFIRMED` | `POST https://oauth.zalo.me/v4/oa/access_token` | `refresh_token` is **single-use** (TTL 3 months). Must rotate atomically under `pg_advisory_xact_lock`. |
| Native Lead Ads | `unsupported` | `PENDING_PERMISSION` | N/A | Blocked by `CapabilityGuard` (`technicalState = unsupported`). |

---

## 2. Cryptographic & Operational Guardrails (`[CONFIRMED]`)

1. **Webhook Signature Verification (MAC SHA256 on raw bytes):**
   - Header: `mac: mac=<hex>` (also tolerates bare `<hex>`).
   - Formula: `sha256(app_id + rawBodyBytes + timestamp + oa_secret_key)`.
   - Comparison: constant-time `crypto.timingSafeEqual`. Tampered payloads immediately return `401 INVALID_SIGNATURE` with zero DB/Queue writes (`SCN-06`).
2. **Webhook SLA & Retry Storm Prevention:**
   - Gateway responds `200 OK` within `<= 2 seconds` (p95 target `< 500ms`) after persisting `provider_events` + enqueueing job.
   - Tracks `num_retry` from Zalo payload (Zalo retry schedule: `30s, 5m, 15m, 30m, 1h`). Duplicate retries are suppressed at Layer-1 (`uq_fingerprint` + `uq_provider_events_provider_event_id`) and Layer-2 (`uq_conversation_provider_msg`) (`SCN-05`).
3. **Single-Use Refresh Token Concurrency Protection:**
   - `rotateZaloRefreshTokenAtomic()` executes inside `withTenantTransaction` + `SELECT pg_advisory_xact_lock(hashtext('conn_token_' || connection_id::text))` with double-checked expiry verification.
   - Verified with 3 concurrent rotation calls on Supabase dev: OAuth endpoint invoked exactly once.
4. **Error Mapping:**
   - `-124`, `-216`, HTTP `401`: Treated as `TOKEN_REVOKED` → `connections.status = 'reauthorization_required'`, subsequent outbound commands rejected with `409 CONNECTION_NOT_ACTIVE` (`SCN-12`).
   - `-230`: `ZALO_48H_WINDOW_EXPIRED` (permanent outbound failure, does not revoke connection).
   - Timeout > 15s / socket abort: `outbound_commands.status = 'unknown_reconciliation_required'`, **zero blind auto-retry** (`SCN-11`).
5. **Media Handling (Appendix D):**
   - Only image URLs from `user_send_image` are persisted in `attachments`; binary media files are never downloaded to the Oracle 1 GB VM disk.

---

## 3. Activation Checklist for `REAL_PROVIDER` (Zalo OA Test)

When PO provides real Zalo OA Test credentials in `.env`:
1. Set `ZALO_IMPLEMENTATION_MODE=REAL_PROVIDER` and `ZALO_APP_SECRET_KEY=<secret>` in `.env`.
2. Register `https://<your-domain>/webhooks/zalo` (standard HTTPS port 443 via Caddy) in Zalo Developer Portal.
3. Exchange OAuth authorization code via `POST /v1/connections/zalo/oauth-callback`.
4. Capture 1 real inbound text message + 1 real outbound CS reply raw log (redacted) to complete live Production Verification Evidence.
