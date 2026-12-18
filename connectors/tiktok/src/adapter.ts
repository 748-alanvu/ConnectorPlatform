import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CanonicalEventEnvelope } from "@connector-platform/canonical-events";
import {
  assertCapabilityAllowed,
  type ConnectorAdapter,
  type DecryptedCredentials,
  type ImplementationMode,
  type OutboundMessagePayload,
  type ParsedWebhookPayload,
  type PollResult,
  type ProviderCapabilityReport,
  type ProviderEventRecord,
  type ProviderSendResult,
} from "@connector-platform/connector-core";
import {
  TIKTOK_ERROR_CODES,
  TIKTOK_LEAD_TASK_DOWNLOAD_URL,
  TIKTOK_OPEN_API_VERSION,
  TikTokApiPermanentError,
  TikTokLeadPayloadSchema,
  TikTokRateLimitError,
  TikTokTokenRevokedError,
  type TikTokLeadPayload,
  type TikTokPollApiResponse,
} from "./types.js";

export type TikTokHttpPostFn = (
  url: string,
  options: {
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
  },
) => Promise<{
  status: number;
  headers: Record<string, string | undefined>;
  json: TikTokPollApiResponse;
}>;

export interface TikTokAdapterOptions {
  implementationMode?: ImplementationMode;
  outboundTimeoutMs?: number;
  advertiserId?: string;
  httpPost?: TikTokHttpPostFn;
  /**
   * Optional deterministic lead batches keyed by cursor for SIMULATED polling tests.
   */
  simulatedPollPages?: Record<string, { leads: TikTokLeadPayload[]; nextCursor: string | null }>;
}

export function getTikTokCapabilities(
  mode: ImplementationMode = "SIMULATED",
): ProviderCapabilityReport {
  return {
    provider: "tiktok",
    implementationMode: mode,
    capabilities: {
      lead_generation_webhook: {
        capability: "lead_generation_webhook",
        technicalState: "requires_account_type",
        implementationMode: "PENDING_PERMISSION",
        reason: "Requires TikTok for Business Developer App webhook grant (lead.generation.read).",
      },
      lead_retrieval_polling: {
        capability: "lead_retrieval_polling",
        technicalState: "supported",
        implementationMode: mode,
      },
      messaging: {
        capability: "messaging",
        technicalState: "unsupported",
        implementationMode: "PENDING_PERMISSION",
        reason: "TikTok Business messaging is unsupported in Connector Platform V2.0.",
      },
    },
  };
}

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

async function defaultTikTokPost(
  url: string,
  options: { headers: Record<string, string>; body: string; timeoutMs: number },
): Promise<{
  status: number;
  headers: Record<string, string | undefined>;
  json: TikTokPollApiResponse;
}> {
  const res = await fetch(url, {
    method: "POST",
    headers: options.headers,
    body: options.body,
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  const headers: Record<string, string | undefined> = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  const json = (await res.json()) as TikTokPollApiResponse;
  return { status: res.status, headers, json };
}

function flattenTikTokFields(payload: TikTokLeadPayload): Record<string, unknown> {
  const result: Record<string, unknown> = { ...(payload.lead_data ?? {}) };
  for (const field of payload.fields) {
    result[field.field_name] = field.field_value;
  }
  return result;
}

function normalizeSubmittedAt(payload: TikTokLeadPayload): string {
  if (payload.submitted_at) {
    const parsed = Date.parse(payload.submitted_at);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  if (payload.timestamp !== undefined) {
    const num = Number(payload.timestamp);
    if (Number.isFinite(num) && num > 0) {
      const ms = num < 10_000_000_000 ? num * 1000 : num;
      return new Date(ms).toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * TikTok for Business Lead Generation Adapter (Open API v1.3 — Spec Section 5, 6.1, 12 SCN-03, Phase 6).
 * - Hybrid ingestion: Webhook (`X-TikTok-Signature`) + Polling Cursor (`pollSync` via `sync_cursors`)
 * - Uses `lead_id` consistently as `providerEventId` so Webhook & Polling deduplicate 100% cleanly
 * - Hard blocks `sendMessage()` via CapabilityGuard (`messaging = unsupported`)
 */
export class TikTokAdapter implements ConnectorAdapter {
  readonly provider = "tiktok" as const;
  readonly openApiVersion = TIKTOK_OPEN_API_VERSION;

  private readonly implementationMode: ImplementationMode;
  private readonly outboundTimeoutMs: number;
  private readonly advertiserId?: string;
  private readonly httpPost?: TikTokHttpPostFn;
  private readonly simulatedPollPages?: Record<
    string,
    { leads: TikTokLeadPayload[]; nextCursor: string | null }
  >;

  constructor(options: TikTokAdapterOptions = {}) {
    this.implementationMode = options.implementationMode ?? "SIMULATED";
    this.outboundTimeoutMs =
      options.outboundTimeoutMs ?? Number(process.env.OUTBOUND_TIMEOUT_MS ?? 15_000);
    this.advertiserId = options.advertiserId;
    this.httpPost = options.httpPost;
    this.simulatedPollPages = options.simulatedPollPages;
  }

  getCapabilities(): ProviderCapabilityReport {
    return getTikTokCapabilities(this.implementationMode);
  }

  /**
   * Verifies `X-TikTok-Signature: t=<unix_sec>,s=<hex(HMAC-SHA256(t + "." + rawBody, secret))>`
   * on unmodified raw bytes.
   */
  async verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string>,
    secret: string,
  ): Promise<boolean> {
    const sigHeader = headers["x-tiktok-signature"];
    if (!sigHeader || !secret) {
      return false;
    }

    const parts = Object.fromEntries(
      sigHeader.split(",").map((seg) => {
        const idx = seg.indexOf("=");
        return idx > 0 ? [seg.slice(0, idx).trim(), seg.slice(idx + 1).trim()] : ["", ""];
      }),
    );
    const ts = parts.t;
    const providedSig = parts.s;
    if (!ts || !providedSig) {
      return false;
    }

    const expectedSig = createHmac("sha256", secret)
      .update(`${ts}.`, "utf8")
      .update(rawBody)
      .digest("hex");

    return safeEqualUtf8(expectedSig, providedSig);
  }

  async parseWebhook(rawBody: Buffer): Promise<ParsedWebhookPayload> {
    const rawJson = JSON.parse(rawBody.toString("utf8")) as unknown;
    const parsed = TikTokLeadPayloadSchema.parse(rawJson);

    return {
      // Use lead_id as canonical providerEventId so Hybrid Polling + Webhook dedup seamlessly
      providerEventId: parsed.lead_id,
      eventType: parsed.event ?? "lead.created",
      accountIdentifier: parsed.advertiser_id,
      payload: rawJson as Record<string, unknown>,
    };
  }

  async normalizeEvent(rawEvent: ProviderEventRecord): Promise<CanonicalEventEnvelope> {
    assertCapabilityAllowed(this.getCapabilities(), "lead_retrieval_polling", {
      allowSimulated: this.implementationMode === "SIMULATED",
    });

    const parsed = TikTokLeadPayloadSchema.parse(rawEvent.raw_payload);
    const submittedAt = normalizeSubmittedAt(parsed);
    const leadData = flattenTikTokFields(parsed);
    const sourceType =
      rawEvent.signature_status === "skipped" ? "PROVIDER_POLLING" : "PROVIDER_WEBHOOK";

    return {
      event_id: randomUUID(),
      event_type: "lead.created",
      schema_version: "2.0",
      timestamp: submittedAt,
      correlation_id: `corr_tiktok_${rawEvent.id.replace(/-/g, "").slice(0, 12)}`,
      source_type: sourceType,
      data: {
        connection_id: rawEvent.connection_id,
        provider: "tiktok",
        open_api_version: TIKTOK_OPEN_API_VERSION,
        lead_id: parsed.lead_id,
        form_id: parsed.form_id ?? null,
        submitted_at: submittedAt,
        lead_data: leadData,
      },
    };
  }

  /**
   * TikTok messaging is strictly UNSUPPORTED (Spec Section 5) -> ALWAYS blocked by CapabilityGuard.
   */
  async sendMessage(
    _credentials: DecryptedCredentials,
    _recipientId: string,
    _message: OutboundMessagePayload,
  ): Promise<ProviderSendResult> {
    assertCapabilityAllowed(this.getCapabilities(), "messaging", { allowSimulated: true });
    throw new Error("Unreachable: TikTok messaging is unsupported.");
  }

  /**
   * Hybrid Polling Sync via TikTok Business Open API v1.3 Lead Retrieval (`lead.generation.read`).
   */
  async pollSync(
    credentials: DecryptedCredentials,
    cursor: string | null,
  ): Promise<PollResult> {
    assertCapabilityAllowed(this.getCapabilities(), "lead_retrieval_polling", {
      allowSimulated: this.implementationMode === "SIMULATED",
    });

    if (this.implementationMode === "SIMULATED" && !this.httpPost) {
      const key = cursor ?? "__initial__";
      const customPage = this.simulatedPollPages?.[key];
      if (customPage) {
        return {
          events: customPage.leads.map((lead) => ({
            providerEventId: lead.lead_id,
            eventType: "lead.created",
            accountIdentifier: lead.advertiser_id,
            payload: lead as unknown as Record<string, unknown>,
          })),
          nextCursor: customPage.nextCursor,
        };
      }

      if (cursor === "sim_cursor_done") {
        return { events: [], nextCursor: "sim_cursor_done" };
      }

      const advId = this.advertiserId ?? "tiktok_adv_sim_01";
      const leadId = cursor ? `tiktok_poll_lead_2` : `tiktok_poll_lead_1`;
      const leadPayload: TikTokLeadPayload = {
        event: "lead.created",
        advertiser_id: advId,
        lead_id: leadId,
        form_id: "form_tet_khuyen_mai_2026",
        submitted_at: new Date().toISOString(),
        fields: [
          { field_name: "full_name", field_value: cursor ? "Lê Văn E" : "Trần Thị B" },
          {
            field_name: "phone_number",
            field_value: cursor ? "+84977665544" : "+84988776655",
          },
          {
            field_name: "email",
            field_value: cursor ? "levane@example.com" : "tranthib@example.com",
          },
          { field_name: "interested_product", field_value: "Cloud Backup Solution" },
        ],
      };

      return {
        events: [
          {
            providerEventId: leadPayload.lead_id,
            eventType: "lead.created",
            accountIdentifier: advId,
            payload: leadPayload as unknown as Record<string, unknown>,
          },
        ],
        nextCursor: cursor ? "sim_cursor_done" : "sim_cursor_page_2",
      };
    }

    const postFn = this.httpPost ?? defaultTikTokPost;
    const { status, headers, json } = await postFn(TIKTOK_LEAD_TASK_DOWNLOAD_URL, {
      headers: {
        "Content-Type": "application/json",
        "Access-Token": credentials.accessToken,
      },
      body: JSON.stringify({
        advertiser_id: this.advertiserId,
        ...(cursor ? { cursor } : {}),
        page_size: 50,
      }),
      timeoutMs: this.outboundTimeoutMs,
    });

    if (status === 429 || json.code === TIKTOK_ERROR_CODES.RATE_LIMITED) {
      const retryAfter = Number(headers["retry-after"] ?? 60);
      throw new TikTokRateLimitError(
        Number.isFinite(retryAfter) ? retryAfter : 60,
        `TikTok Lead Retrieval API rate limited: ${json.message}`,
      );
    }

    if (status === 401 || json.code === TIKTOK_ERROR_CODES.ACCESS_TOKEN_INVALID) {
      throw new TikTokTokenRevokedError(
        json.code ?? status,
        `TikTok access token invalid or revoked: ${json.message}`,
      );
    }

    if (status >= 400 || json.code !== TIKTOK_ERROR_CODES.SUCCESS) {
      throw new TikTokApiPermanentError(
        "TIKTOK_POLL_ERROR",
        json.code ?? status,
        `TikTok Open API ${TIKTOK_OPEN_API_VERSION} poll failed (${json.code}): ${json.message}`,
      );
    }

    const list = json.data?.list ?? [];
    const nextCursor = json.data?.page_info?.next_cursor ?? cursor;

    return {
      events: list.map((rawLead) => {
        const parsed = TikTokLeadPayloadSchema.parse(rawLead);
        return {
          providerEventId: parsed.lead_id,
          eventType: "lead.created",
          accountIdentifier: parsed.advertiser_id,
          payload: parsed as unknown as Record<string, unknown>,
        };
      }),
      nextCursor,
    };
  }
}
