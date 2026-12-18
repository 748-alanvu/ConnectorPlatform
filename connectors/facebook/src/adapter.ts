import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CanonicalEventEnvelope } from "@connector-platform/canonical-events";
import {
  assertCapabilityAllowed,
  type ConnectorAdapter,
  type DecryptedCredentials,
  type ImplementationMode,
  type OutboundMessagePayload,
  type ParsedWebhookPayload,
  type ProviderCapabilityReport,
  type ProviderEventRecord,
  type ProviderSendResult,
} from "@connector-platform/connector-core";
import {
  FACEBOOK_ERROR_CODES,
  FACEBOOK_GRAPH_API_VERSION,
  FACEBOOK_GRAPH_BASE_URL,
  FacebookApiPermanentError,
  FacebookLeadgenChangeValueSchema,
  FacebookTokenRevokedError,
  FacebookWebhookPayloadSchema,
  type FacebookGraphLeadResponse,
  type FacebookGraphSendResponse,
} from "./types.js";

export type FacebookHttpGetFn = (
  url: string,
  options: { headers: Record<string, string>; timeoutMs: number },
) => Promise<{ status: number; json: FacebookGraphLeadResponse }>;

export type FacebookHttpPostFn = (
  url: string,
  options: { headers: Record<string, string>; body: string; timeoutMs: number },
) => Promise<{ status: number; json: FacebookGraphSendResponse }>;

export interface FacebookAdapterOptions {
  implementationMode?: ImplementationMode;
  outboundTimeoutMs?: number;
  /**
   * Optional Page Access Token provider used by Lead Ads fetch (`GET /{leadgen_id}`).
   */
  pageAccessToken?: string;
  httpGet?: FacebookHttpGetFn;
  httpPost?: FacebookHttpPostFn;
}

export function getFacebookCapabilities(
  mode: ImplementationMode = "SIMULATED",
): ProviderCapabilityReport {
  return {
    provider: "facebook",
    implementationMode: mode,
    capabilities: {
      inbound_messenger: {
        capability: "inbound_messenger",
        technicalState: "requires_review",
        implementationMode: mode,
      },
      outbound_messenger: {
        capability: "outbound_messenger",
        technicalState: "requires_review",
        implementationMode: mode,
      },
      lead_ads_ingest: {
        capability: "lead_ads_ingest",
        technicalState: "requires_review",
        implementationMode: mode,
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

async function defaultFacebookGet(
  url: string,
  options: { headers: Record<string, string>; timeoutMs: number },
): Promise<{ status: number; json: FacebookGraphLeadResponse }> {
  const res = await fetch(url, {
    method: "GET",
    headers: options.headers,
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  const json = (await res.json()) as FacebookGraphLeadResponse;
  return { status: res.status, json };
}

async function defaultFacebookPost(
  url: string,
  options: { headers: Record<string, string>; body: string; timeoutMs: number },
): Promise<{ status: number; json: FacebookGraphSendResponse }> {
  const res = await fetch(url, {
    method: "POST",
    headers: options.headers,
    body: options.body,
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  const json = (await res.json()) as FacebookGraphSendResponse;
  return { status: res.status, json };
}

function normalizeEpochToIso(epoch: number | undefined): string {
  if (!epoch || !Number.isFinite(epoch)) {
    return new Date().toISOString();
  }
  const ms = epoch < 10_000_000_000 ? epoch * 1000 : epoch;
  return new Date(ms).toISOString();
}

function flattenLeadFieldData(
  fieldData: Array<{ name: string; values: string[] }> | undefined,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of fieldData ?? []) {
    result[field.name] =
      field.values.length <= 1 ? (field.values[0] ?? null) : field.values;
  }
  return result;
}

/**
 * Facebook Fanpage Adapter (Meta Graph API v19.0 — Spec Section 5, 9.1, Phase 5).
 * - GET Challenge Verification (`hub.mode=subscribe`, `hub.verify_token` -> plain `hub.challenge`)
 * - POST `X-Hub-Signature-256` HMAC-SHA256 verification on exact raw bytes
 * - Messenger (`messages` / `messaging_postbacks`) & Lead Ads (`leadgen` -> `GET /v19.0/{leadgen_id}`)
 * - Enforces Capability Guard (`requires_review` + `SIMULATED` / `PENDING_PERMISSION`)
 */
export class FacebookAdapter implements ConnectorAdapter {
  readonly provider = "facebook" as const;
  readonly graphApiVersion = FACEBOOK_GRAPH_API_VERSION;

  private readonly implementationMode: ImplementationMode;
  private readonly outboundTimeoutMs: number;
  private readonly pageAccessToken?: string;
  private readonly httpGet?: FacebookHttpGetFn;
  private readonly httpPost?: FacebookHttpPostFn;

  constructor(options: FacebookAdapterOptions = {}) {
    this.implementationMode = options.implementationMode ?? "SIMULATED";
    this.outboundTimeoutMs =
      options.outboundTimeoutMs ?? Number(process.env.OUTBOUND_TIMEOUT_MS ?? 15_000);
    this.pageAccessToken = options.pageAccessToken;
    this.httpGet = options.httpGet;
    this.httpPost = options.httpPost;
  }

  getCapabilities(): ProviderCapabilityReport {
    return getFacebookCapabilities(this.implementationMode);
  }

  /**
   * Meta Webhook Challenge Verification (`GET /webhooks/facebook`, Spec Section 9.1)
   */
  verifyChallenge(
    query: Record<string, string | undefined>,
    verifyToken: string,
  ): { ok: boolean; challenge?: string } {
    const mode = query["hub.mode"];
    const token = query["hub.verify_token"];
    const challenge = query["hub.challenge"];

    if (mode !== "subscribe" || !verifyToken || !token || !challenge) {
      return { ok: false };
    }
    if (!safeEqualUtf8(token, verifyToken)) {
      return { ok: false };
    }
    return { ok: true, challenge };
  }

  /**
   * Verifies `X-Hub-Signature-256: sha256=<hex>` over unmodified raw bytes.
   */
  async verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string>,
    appSecret: string,
  ): Promise<boolean> {
    const sigHeader = headers["x-hub-signature-256"];
    if (!sigHeader || !appSecret) {
      return false;
    }
    const expected = `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
    return safeEqualUtf8(expected, sigHeader);
  }

  async parseWebhook(rawBody: Buffer): Promise<ParsedWebhookPayload> {
    const rawJson = JSON.parse(rawBody.toString("utf8")) as unknown;
    const parsed = FacebookWebhookPayloadSchema.parse(rawJson);
    const firstEntry = parsed.entry[0]!;

    const firstMsg = firstEntry.messaging?.[0];
    if (firstMsg) {
      const eventType = firstMsg.postback ? "messaging_postbacks" : "messages";
      const providerEventId =
        firstMsg.message?.mid ??
        firstMsg.postback?.mid ??
        `fb_pb_${firstMsg.sender.id}_${firstMsg.timestamp}`;
      return {
        providerEventId,
        eventType,
        accountIdentifier: firstEntry.id,
        payload: rawJson as Record<string, unknown>,
      };
    }

    const firstChange = firstEntry.changes?.[0];
    if (firstChange && firstChange.field === "leadgen") {
      const leadVal = FacebookLeadgenChangeValueSchema.parse(firstChange.value);
      return {
        providerEventId: leadVal.leadgen_id,
        eventType: "leadgen",
        accountIdentifier: leadVal.page_id ?? firstEntry.id,
        payload: rawJson as Record<string, unknown>,
      };
    }

    throw new Error("Unsupported Facebook webhook entry: missing messaging or leadgen change.");
  }

  /**
   * Fetches Lead Ads form details from Meta Graph API v19.0 before the 90-day Meta retention window expires.
   */
  async fetchLeadDetails(
    leadgenId: string,
    pageAccessToken: string,
  ): Promise<{
    formId: string | null;
    submittedAt: string;
    leadData: Record<string, unknown>;
  }> {
    const url = `${FACEBOOK_GRAPH_BASE_URL}/${encodeURIComponent(leadgenId)}?fields=id,created_time,form_id,field_data`;
    const getFn = this.httpGet ?? defaultFacebookGet;
    const { status, json } = await getFn(url, {
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      timeoutMs: this.outboundTimeoutMs,
    });

    if (
      status === 401 ||
      json.error?.code === FACEBOOK_ERROR_CODES.OAUTH_TOKEN_INVALID_OR_EXPIRED
    ) {
      throw new FacebookTokenRevokedError(
        json.error?.code ?? status,
        `Facebook Page Access Token expired or revoked: ${json.error?.message ?? "Unauthorized"}`,
      );
    }

    if (status >= 400 || json.error) {
      const code = json.error?.code ?? status;
      const errCode =
        code === FACEBOOK_ERROR_CODES.OBJECT_NOT_FOUND_OR_EXPIRED || status === 404
          ? "FB_LEAD_NOT_FOUND_OR_EXPIRED_90D"
          : "FB_GRAPH_LEAD_FETCH_ERROR";
      throw new FacebookApiPermanentError(
        errCode,
        code,
        `Meta Graph ${FACEBOOK_GRAPH_API_VERSION} lead fetch failed (${code}): ${json.error?.message ?? "Error"}`,
      );
    }

    return {
      formId: json.form_id ?? null,
      submittedAt: json.created_time
        ? new Date(json.created_time).toISOString()
        : new Date().toISOString(),
      leadData: flattenLeadFieldData(json.field_data),
    };
  }

  async normalizeEvent(rawEvent: ProviderEventRecord): Promise<CanonicalEventEnvelope> {
    const parsed = FacebookWebhookPayloadSchema.parse(rawEvent.raw_payload);
    const firstEntry = parsed.entry[0]!;
    const correlationId = `corr_fb_${rawEvent.id.replace(/-/g, "").slice(0, 12)}`;

    // 1. Messenger inbound message / postback
    const firstMsg = firstEntry.messaging?.[0];
    if (firstMsg) {
      assertCapabilityAllowed(this.getCapabilities(), "inbound_messenger", {
        allowSimulated: this.implementationMode === "SIMULATED",
      });

      const attachments = (firstMsg.message?.attachments ?? [])
        .filter((att) => Boolean(att.payload?.url))
        .map((att) => ({
          type:
            att.type === "image" || att.type === "audio" || att.type === "video"
              ? att.type
              : ("file" as const),
          url: att.payload!.url!,
        }));

      const text =
        firstMsg.message?.text ??
        firstMsg.postback?.title ??
        firstMsg.postback?.payload ??
        "";

      return {
        event_id: randomUUID(),
        event_type: "message.received",
        schema_version: "2.0",
        timestamp: normalizeEpochToIso(firstMsg.timestamp),
        correlation_id: correlationId,
        source_type: "PROVIDER_WEBHOOK",
        data: {
          connection_id: rawEvent.connection_id,
          provider: "facebook",
          graph_api_version: FACEBOOK_GRAPH_API_VERSION,
          provider_conversation_id: firstMsg.sender.id,
          channel_identity: {
            provider_user_id: firstMsg.sender.id,
            display_name: firstMsg.sender.name ?? null,
          },
          message: {
            provider_message_id:
              firstMsg.message?.mid ??
              firstMsg.postback?.mid ??
              `fb_pb_${firstMsg.sender.id}_${firstMsg.timestamp}`,
            direction: "inbound",
            sender_type: "contact",
            text,
            attachments,
          },
        },
      };
    }

    // 2. Lead Ads (`leadgen`)
    const firstChange = firstEntry.changes?.[0];
    if (firstChange && firstChange.field === "leadgen") {
      assertCapabilityAllowed(this.getCapabilities(), "lead_ads_ingest", {
        allowSimulated: this.implementationMode === "SIMULATED",
      });

      const leadVal = FacebookLeadgenChangeValueSchema.parse(firstChange.value);
      let formId = leadVal.form_id ?? null;
      let submittedAt = normalizeEpochToIso(leadVal.created_time ?? firstEntry.time);
      let leadData: Record<string, unknown>;

      if (this.httpGet && this.pageAccessToken) {
        const fetched = await this.fetchLeadDetails(leadVal.leadgen_id, this.pageAccessToken);
        formId = fetched.formId ?? formId;
        submittedAt = fetched.submittedAt;
        leadData = fetched.leadData;
      } else if (this.implementationMode === "SIMULATED") {
        leadData = {
          ...(leadVal.simulated_lead_fields ?? {}),
          simulated: true,
        };
      } else if (this.pageAccessToken) {
        const fetched = await this.fetchLeadDetails(leadVal.leadgen_id, this.pageAccessToken);
        formId = fetched.formId ?? formId;
        submittedAt = fetched.submittedAt;
        leadData = fetched.leadData;
      } else {
        throw new FacebookApiPermanentError(
          "FB_LEAD_TOKEN_REQUIRED",
          401,
          "Page Access Token is required to retrieve Lead Ads details from Meta Graph API.",
        );
      }

      return {
        event_id: randomUUID(),
        event_type: "lead.created",
        schema_version: "2.0",
        timestamp: submittedAt,
        correlation_id: correlationId,
        source_type: "PROVIDER_WEBHOOK",
        data: {
          connection_id: rawEvent.connection_id,
          provider: "facebook",
          graph_api_version: FACEBOOK_GRAPH_API_VERSION,
          lead_id: leadVal.leadgen_id,
          form_id: formId,
          submitted_at: submittedAt,
          lead_data: leadData,
        },
      };
    }

    throw new Error("Unsupported Facebook payload for normalization.");
  }

  async sendMessage(
    credentials: DecryptedCredentials,
    recipientId: string,
    message: OutboundMessagePayload,
  ): Promise<ProviderSendResult> {
    assertCapabilityAllowed(this.getCapabilities(), "outbound_messenger", {
      allowSimulated: this.implementationMode === "SIMULATED",
    });

    if (this.implementationMode === "SIMULATED" && !this.httpPost) {
      const simMid = `sim_fb_mid_${randomUUID().slice(0, 10)}`;
      return {
        providerMessageId: simMid,
        rawResponse: {
          recipient_id: recipientId,
          message_id: simMid,
          simulated: true,
          implementation_mode: "SIMULATED",
          graph_api_version: FACEBOOK_GRAPH_API_VERSION,
        },
      };
    }

    const requestBody =
      message.messageType === "image" && message.attachmentUrl
        ? {
            recipient: { id: recipientId },
            messaging_type: "RESPONSE",
            message: {
              attachment: {
                type: "image",
                payload: { url: message.attachmentUrl, is_reusable: false },
              },
            },
          }
        : {
            recipient: { id: recipientId },
            messaging_type: "RESPONSE",
            message: { text: message.text ?? "" },
          };

    const postFn = this.httpPost ?? defaultFacebookPost;
    const { status, json } = await postFn(`${FACEBOOK_GRAPH_BASE_URL}/me/messages`, {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${credentials.accessToken}`,
      },
      body: JSON.stringify(requestBody),
      timeoutMs: this.outboundTimeoutMs,
    });

    if (
      status === 401 ||
      json.error?.code === FACEBOOK_ERROR_CODES.OAUTH_TOKEN_INVALID_OR_EXPIRED
    ) {
      throw new FacebookTokenRevokedError(
        json.error?.code ?? status,
        `Facebook Page Access Token invalid or revoked: ${json.error?.message ?? "Unauthorized"}`,
      );
    }

    if (json.error?.error_subcode === FACEBOOK_ERROR_CODES.MESSENGER_OUTSIDE_24H_SUBCODE) {
      throw new FacebookApiPermanentError(
        "FB_24H_WINDOW_EXPIRED",
        json.error.code ?? 10,
        `Cannot send Messenger reply outside 24-hour policy window: ${json.error.message ?? ""}`,
      );
    }

    if (status >= 400 || json.error) {
      throw new FacebookApiPermanentError(
        "FB_GRAPH_SEND_ERROR",
        json.error?.code ?? status,
        `Facebook Graph ${FACEBOOK_GRAPH_API_VERSION} send failed: ${json.error?.message ?? "Error"}`,
      );
    }

    return {
      providerMessageId: json.message_id,
      rawResponse: json as unknown as Record<string, unknown>,
    };
  }
}
