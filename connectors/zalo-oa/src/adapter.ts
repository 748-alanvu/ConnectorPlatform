import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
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
  ZALO_ERROR_CODES,
  ZALO_OPENAPI_CS_MESSAGE_URL,
  ZaloApiPermanentError,
  ZaloTokenRevokedError,
  ZaloWebhookPayloadSchema,
  type ZaloCsMessageApiResponse,
} from "./types.js";

export type ZaloHttpPostFn = (
  url: string,
  options: {
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
  },
) => Promise<{ status: number; json: ZaloCsMessageApiResponse }>;

export interface ZaloOAAdapterOptions {
  implementationMode?: ImplementationMode;
  outboundTimeoutMs?: number;
  httpPost?: ZaloHttpPostFn;
}

export function getZaloCapabilities(
  mode: ImplementationMode = "SIMULATED",
): ProviderCapabilityReport {
  return {
    provider: "zalo",
    implementationMode: mode,
    capabilities: {
      inbound_message: {
        capability: "inbound_message",
        technicalState: "supported",
        implementationMode: mode,
      },
      follow_event: {
        capability: "follow_event",
        technicalState: "supported",
        implementationMode: mode,
      },
      outbound_cs_message: {
        capability: "outbound_cs_message",
        technicalState: "supported",
        implementationMode: mode,
      },
      oauth_token_refresh: {
        capability: "oauth_token_refresh",
        technicalState: "supported",
        implementationMode: mode,
      },
      leads: {
        capability: "leads",
        technicalState: "unsupported",
        implementationMode: "PENDING_PERMISSION",
        reason: "Zalo OA v3.0 does not provide native Lead Ads webhook/API.",
      },
    },
  };
}

async function defaultZaloHttpPost(
  url: string,
  options: { headers: Record<string, string>; body: string; timeoutMs: number },
): Promise<{ status: number; json: ZaloCsMessageApiResponse }> {
  const res = await fetch(url, {
    method: "POST",
    headers: options.headers,
    body: options.body,
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  const json = (await res.json()) as ZaloCsMessageApiResponse;
  return { status: res.status, json };
}

function normalizeTimestampIso(rawTimestamp: string): string {
  const num = Number(rawTimestamp);
  if (Number.isFinite(num) && num > 0) {
    // Zalo sends millisecond epoch (13 digits); support 10-digit seconds defensively
    const ms = num < 10_000_000_000 ? num * 1000 : num;
    return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

/**
 * Zalo OA v3.0 / v4 Adapter (Spec V2.0 Section 5, 6.1, 9.1, Phase 4).
 * - Cryptographic MAC SHA256 verification on exact raw bytes
 * - Normalizes user_send_text, user_send_image (URL-only per Appendix D), follow, unfollow
 * - Outbound CS reply v3.0 behind Provider Capability Guard (REAL_PROVIDER | SIMULATED)
 */
export class ZaloOAAdapter implements ConnectorAdapter {
  readonly provider = "zalo" as const;
  private readonly implementationMode: ImplementationMode;
  private readonly outboundTimeoutMs: number;
  private readonly httpPost?: ZaloHttpPostFn;

  constructor(options: ZaloOAAdapterOptions = {}) {
    this.implementationMode = options.implementationMode ?? "SIMULATED";
    this.outboundTimeoutMs =
      options.outboundTimeoutMs ?? Number(process.env.OUTBOUND_TIMEOUT_MS ?? 15_000);
    this.httpPost = options.httpPost;
  }

  getCapabilities(): ProviderCapabilityReport {
    return getZaloCapabilities(this.implementationMode);
  }

  async verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string>,
    secret: string,
  ): Promise<boolean> {
    const macHeader = headers["mac"] ?? headers["x-zalo-mac"];
    if (!macHeader || !secret) {
      return false;
    }

    let parsed: { app_id?: unknown; timestamp?: unknown };
    try {
      parsed = JSON.parse(rawBody.toString("utf8")) as { app_id?: unknown; timestamp?: unknown };
    } catch {
      return false;
    }

    if (typeof parsed.app_id !== "string" || parsed.timestamp === undefined) {
      return false;
    }

    const expectedHex = createHash("sha256")
      .update(parsed.app_id, "utf8")
      .update(rawBody)
      .update(String(parsed.timestamp), "utf8")
      .update(secret, "utf8")
      .digest("hex");

    const expected = Buffer.from(`mac=${expectedHex}`, "utf8");
    const providedNormalized = macHeader.startsWith("mac=") ? macHeader : `mac=${macHeader}`;
    const provided = Buffer.from(providedNormalized, "utf8");

    if (expected.length !== provided.length) {
      return false;
    }
    return timingSafeEqual(expected, provided);
  }

  async parseWebhook(rawBody: Buffer): Promise<ParsedWebhookPayload> {
    const rawJson = JSON.parse(rawBody.toString("utf8")) as unknown;
    const parsed = ZaloWebhookPayloadSchema.parse(rawJson);

    const accountIdentifier = parsed.oa_id ?? parsed.recipient?.id;
    const actorId = parsed.sender?.id ?? parsed.follower?.id ?? "unknown";
    const providerEventId =
      parsed.message?.msg_id ?? `${parsed.event_name}_${actorId}_${parsed.timestamp}`;

    return {
      providerEventId,
      eventType: parsed.event_name,
      accountIdentifier,
      numRetry: parsed.num_retry,
      payload: rawJson as Record<string, unknown>,
    };
  }

  async normalizeEvent(rawEvent: ProviderEventRecord): Promise<CanonicalEventEnvelope> {
    const parsed = ZaloWebhookPayloadSchema.parse(rawEvent.raw_payload);
    const timestampIso = normalizeTimestampIso(parsed.timestamp);
    const correlationId = `corr_zalo_${rawEvent.id.replace(/-/g, "").slice(0, 12)}`;

    if (parsed.event_name === "follow" || parsed.event_name === "unfollow") {
      const followerId = parsed.follower?.id ?? parsed.sender?.id ?? "unknown_follower";
      return {
        event_id: randomUUID(),
        event_type: "contact.updated",
        schema_version: "2.0",
        timestamp: timestampIso,
        correlation_id: correlationId,
        source_type: "PROVIDER_WEBHOOK",
        data: {
          connection_id: rawEvent.connection_id,
          provider: "zalo",
          action: parsed.event_name,
          followed: parsed.event_name === "follow",
          num_retry: parsed.num_retry ?? 0,
          channel_identity: {
            provider_user_id: followerId,
            display_name: parsed.follower?.display_name ?? null,
          },
        },
      };
    }

    const senderId = parsed.sender?.id ?? "unknown_sender";
    const msg = parsed.message;
    const attachments = (msg?.attachments ?? [])
      .filter((att) => Boolean(att.payload?.url))
      .map((att) => ({
        type:
          att.type === "image" || att.type === "audio" || att.type === "video"
            ? att.type
            : ("file" as const),
        url: att.payload!.url!,
        ...(att.payload?.size !== undefined && Number.isFinite(Number(att.payload.size))
          ? { size_bytes: Number(att.payload.size) }
          : {}),
      }));

    return {
      event_id: randomUUID(),
      event_type: "message.received",
      schema_version: "2.0",
      timestamp: timestampIso,
      correlation_id: correlationId,
      source_type: "PROVIDER_WEBHOOK",
      data: {
        connection_id: rawEvent.connection_id,
        provider: "zalo",
        provider_conversation_id: senderId,
        num_retry: parsed.num_retry ?? 0,
        channel_identity: {
          provider_user_id: senderId,
          display_name: parsed.sender?.display_name ?? null,
        },
        message: {
          provider_message_id: msg?.msg_id ?? `zalo_${parsed.timestamp}`,
          direction: "inbound",
          sender_type: "contact",
          text: msg?.text ?? "",
          attachments,
        },
      },
    };
  }

  async sendMessage(
    credentials: DecryptedCredentials,
    recipientId: string,
    message: OutboundMessagePayload,
  ): Promise<ProviderSendResult> {
    assertCapabilityAllowed(this.getCapabilities(), "outbound_cs_message", {
      allowSimulated: this.implementationMode === "SIMULATED",
    });

    // Transparent simulated branch when running without real Zalo OA Test credentials
    if (this.implementationMode === "SIMULATED" && !this.httpPost) {
      const simMsgId = `sim_zalo_msg_${randomUUID().slice(0, 10)}`;
      return {
        providerMessageId: simMsgId,
        rawResponse: {
          error: 0,
          message: "Simulated CS message accepted (no real Zalo API call performed)",
          simulated: true,
          implementation_mode: "SIMULATED",
          recipient_id: recipientId,
          data: { message_id: simMsgId, user_id: recipientId },
        },
      };
    }

    const requestBody =
      message.messageType === "image" && message.attachmentUrl
        ? {
            recipient: { user_id: recipientId },
            message: {
              text: message.text ?? "",
              attachment: {
                type: "template",
                payload: {
                  template_type: "media",
                  elements: [{ media_type: "image", url: message.attachmentUrl }],
                },
              },
            },
          }
        : {
            recipient: { user_id: recipientId },
            message: { text: message.text ?? "" },
          };

    const postFn = this.httpPost ?? defaultZaloHttpPost;
    const { status, json } = await postFn(ZALO_OPENAPI_CS_MESSAGE_URL, {
      headers: {
        "Content-Type": "application/json",
        access_token: credentials.accessToken,
      },
      body: JSON.stringify(requestBody),
      timeoutMs: this.outboundTimeoutMs,
    });

    if (
      status === 401 ||
      json.error === ZALO_ERROR_CODES.EXPIRED_OR_INVALID_TOKEN ||
      json.error === ZALO_ERROR_CODES.INVALID_ACCESS_TOKEN
    ) {
      throw new ZaloTokenRevokedError(
        json.error ?? status,
        `Zalo OA token invalid or revoked (error=${json.error}): ${json.message}`,
      );
    }

    if (json.error === ZALO_ERROR_CODES.OUTSIDE_48H_CS_WINDOW) {
      throw new ZaloApiPermanentError(
        "ZALO_48H_WINDOW_EXPIRED",
        json.error,
        `Cannot send Zalo CS message outside 48h interaction window: ${json.message}`,
      );
    }

    if (json.error !== ZALO_ERROR_CODES.SUCCESS) {
      throw new ZaloApiPermanentError(
        "ZALO_API_ERROR",
        json.error,
        `Zalo OA CS API rejected message (error=${json.error}): ${json.message}`,
      );
    }

    return {
      providerMessageId: json.data?.message_id,
      rawResponse: json as unknown as Record<string, unknown>,
    };
  }
}
