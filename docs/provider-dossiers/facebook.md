# Provider Verification Dossier — Facebook Fanpage (Meta Graph API v19.0)

- **Provider:** `facebook` (Facebook Fanpage — Business Page ONLY; personal Facebook accounts are strictly out-of-scope)
- **Pinned Graph API Version:** `v19.0` (`https://graph.facebook.com/v19.0`)
- **Current PoC Mode:** `SIMULATED` (Can be locked to `PENDING_PERMISSION` via `FACEBOOK_IMPLEMENTATION_MODE=PENDING_PERMISSION`)
- **Adapter Package:** `connectors/facebook` (`@connector-platform/connector-facebook`)
- **Last Updated:** 2026-12-18

---

## 1. Official API References & Scope Requirements

| Capability | Technical State | PoC Mode | Endpoint / Event | Scope & App Review Constraints |
| :--- | :--- | :--- | :--- | :--- |
| Webhook Challenge Verification | `supported` | `CONFIRMED` | `GET /webhooks/facebook` (`hub.mode=subscribe`, `hub.verify_token`, `hub.challenge`) | Must echo plain-text `hub.challenge` with HTTP `200 OK`; wrong verify token returns `403`. |
| Inbound Messenger (`messages`, `messaging_postbacks`) | `requires_review` | `SIMULATED` / `PENDING_PERMISSION` | Graph Webhook (`X-Hub-Signature-256`) | Page Access Token + `pages_messaging`. In Development Mode, Meta delivers events ONLY from App Testers/Developers. |
| Outbound Messenger Reply | `requires_review` | `SIMULATED` / `PENDING_PERMISSION` | `POST https://graph.facebook.com/v19.0/me/messages` | `pages_messaging` + strict **24-hour** reply policy window (`error_subcode: 2018278`). |
| Lead Ads Ingest (`leadgen`) | `requires_review` | `SIMULATED` / `PENDING_PERMISSION` | Webhook `leadgen` → `GET https://graph.facebook.com/v19.0/{leadgen_id}` | `leads_retrieval` + `pages_manage_metadata` + Meta Business Verification. Meta retains lead payloads for **max 90 days**. |

---

## 2. Cryptographic & Operational Guardrails (`[CONFIRMED]`)

1. **Webhook Signature Verification (`X-Hub-Signature-256`):**
   - Computed over exact unmodified `rawBody` bytes: `sha256=<hex(HMAC-SHA256(rawBody, appSecret))>`.
   - Constant-time `crypto.timingSafeEqual`; invalid or tampered payloads are rejected with `401 INVALID_SIGNATURE` and never written to `provider_events` or queued.
2. **Lead Ads 90-Day Retention Handling:**
   - Because Meta `leadgen` webhooks contain only `leadgen_id`, `FacebookAdapter.fetchLeadDetails()` queries `GET https://graph.facebook.com/v19.0/{leadgen_id}?fields=id,created_time,form_id,field_data` immediately upon worker ingestion.
   - HTTP `404` / Meta code `100` is mapped explicitly to `FB_LEAD_NOT_FOUND_OR_EXPIRED_90D`.
3. **Capability Guard Enforcement:**
   - All Facebook capabilities carry `technicalState = "requires_review"`.
   - In `PENDING_PERMISSION`, `CapabilityGuard` blocks all ingestion normalization and outbound calls with `CAPABILITY_NOT_ALLOWED`.
   - In `REAL_PROVIDER`, `CapabilityGuard` continues to block until Meta App Review evidence upgrades `technicalState` to `supported`.
   - In `SIMULATED`, operations execute transparently with explicit `simulated: true` flags.
4. **Error Mapping:**
   - Meta code `190` / HTTP `401`: `FacebookTokenRevokedError` (`TOKEN_REVOKED`) → transitions connection to `reauthorization_required` (`SCN-12`).
   - Meta subcode `2018278`: `FB_24H_WINDOW_EXPIRED` (permanent error, does not revoke connection).
5. **Anti-False-Merge Contact Resolution (`ADR-004`, `SCN-04`):**
   - Verified cross-provider with Zalo OA: identical `display_name = "Nguyễn Văn A"` without verified phone/email strictly creates independent `contact_id` records.

---

## 3. Activation Checklist for Production (`REAL_PROVIDER`)

1. Complete Meta Business Verification and App Review for `pages_messaging`, `leads_retrieval`, and `pages_manage_metadata`.
2. Configure `WEBHOOK_VERIFY_TOKEN`, Page Access Token, and App Secret via encrypted connection credentials.
3. Verify HTTPS port 443 callback `https://<domain>/webhooks/facebook` passes `GET` Challenge Verification.
4. Capture redacted live raw logs of Messenger + Lead Ads to update `technicalState` from `requires_review` to `supported`.
