# Provider Verification Dossier & Setup Guide — TikTok for Business (Open API v1.3)

- **Provider:** `tiktok` (TikTok for Business — Advertiser Account ONLY; personal TikTok accounts are strictly out-of-scope)
- **Pinned Open API Version:** `v1.3` (`https://business-api.tiktok.com/open_api/v1.3`)
- **Current PoC Mode:** `SIMULATED` (Switch to `REAL_PROVIDER` via `TIKTOK_IMPLEMENTATION_MODE=REAL_PROVIDER` once Business App & Advertiser scopes are granted)
- **Adapter Package:** `connectors/tiktok` (`@connector-platform/connector-tiktok`)
- **Last Updated:** 2026-12-18

---

## 1. Capability Matrix & Scope Requirements

| Capability | Technical State | PoC Mode | Endpoint / Mechanism | Requirements |
| :--- | :--- | :--- | :--- | :--- |
| Lead Retrieval API (Hybrid Polling) | `supported` | `SIMULATED` / `PENDING_PERMISSION` | `POST https://business-api.tiktok.com/open_api/v1.3/page/lead/task/download/` | Advertiser Account ID, Access Token with `lead.generation.read` scope. Cursor persisted in `sync_cursors`. |
| Lead Generation Webhook | `requires_account_type` | `PENDING_PERMISSION` | TikTok Event Callback Service (`POST /webhooks/tiktok`) | TikTok for Business Developer App approved for real-time Lead Callback + `X-TikTok-Signature`. |
| Messaging (Inbound / Outbound) | `unsupported` | `PENDING_PERMISSION` | N/A | **Hard-blocked** by `CapabilityGuard` (`technicalState = unsupported`). `sendMessage()` ALWAYS throws `CAPABILITY_NOT_ALLOWED`. |

---

## 2. TikTok for Business Developer Portal Configuration Guide (Phase 6 DoD)

1. **Create a Business Developer App:**
   - Sign in at TikTok for Business Marketing API Portal (`https://business-api.tiktok.com/portal`).
   - Register a new app under your verified Business Center and request the **`lead.generation.read`** permission scope.
2. **Authorize an Advertiser Account:**
   - Generate the OAuth authorization link for the target `advertiser_id`.
   - Exchange the auth code for a long-lived Advertiser Access Token and store it via `POST /v1/connections` (`provider: "tiktok"`, `account_identifier: "<advertiser_id>"`, encrypted with AES-256-GCM).
3. **Configure Hybrid Ingestion (Webhook + Polling Fallback):**
   - **Polling (Default / Always Available):** `runConnectionPollSync()` pulls leads incrementally using `sync_cursors (connection_id, sync_type='leads')`, handling HTTP `429` / TikTok code `40100` rate limits (`TikTokRateLimitError`) and code `40105` revoked tokens (`reauthorization_required`).
   - **Webhook (When Approved for Account Type):** Register `https://<domain>/webhooks/tiktok` (HTTPS port 443) and store the webhook signing secret in encrypted `connection_credentials.encrypted_webhook_secret`.
4. **Cross-Channel Hybrid Deduplication:**
   - Both Webhook (`parseWebhook`) and Polling (`pollSync`) emit `lead_id` as the canonical `providerEventId`.
   - Layer-1 (`uq_provider_events_provider_event_id (tenant_id, 'tiktok', lead_id)`) and Layer-2 (`uq_connection_provider_lead (connection_id, lead_id)`) guarantee zero duplicate leads even if the exact same lead arrives via both Webhook and Polling.

---

## 3. Cryptographic & Error Guardrails

- **Webhook Signature (`X-TikTok-Signature`):** Format `t=<unix_seconds>,s=<hex(HMAC-SHA256(t + "." + rawBody, secret))>`, verified in constant time over unmodified raw bytes.
- **Error Taxonomy:**
  - Code `40105` / HTTP `401` → `TikTokTokenRevokedError` (`TOKEN_REVOKED`) → connection transitions to `reauthorization_required`.
  - Code `40100` / HTTP `429` → `TikTokRateLimitError` (transient; respects `Retry-After` header).
- **Anti-False-Merge Contact Resolution:** Lead fields (`full_name`, `phone_number`, `email`, `interested_product`) are persisted cleanly in `leads.lead_data` without auto-merging unverified contacts by display name.
