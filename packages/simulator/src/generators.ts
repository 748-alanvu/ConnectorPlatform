import { randomUUID } from "node:crypto";
import type { BusinessProvider } from "@connector-platform/connector-core";
import { buildSignedProviderWebhook, type SignatureTamperMode } from "./signatures.js";

export type SimulatorEventKind =
  | "user_send_text"
  | "user_send_image"
  | "follow"
  | "unfollow"
  | "messenger_text"
  | "leadgen"
  | "lead_generation";

export interface SimulatedWebhookEvent {
  provider: BusinessProvider;
  eventKind: SimulatorEventKind;
  rawBody: Buffer;
  headers: Record<string, string>;
  signatureValid: boolean;
  signatureMode: SignatureTamperMode;
  payload: Record<string, unknown>;
}

export interface EventGenerationOptions {
  provider: BusinessProvider;
  accountIdentifier: string;
  secret: string;
  eventKind?: SimulatorEventKind;
  signatureMode?: SignatureTamperMode;
  appId?: string;
  sequence?: number;
  overrides?: {
    senderId?: string;
    displayName?: string;
    text?: string;
    imageUrl?: string;
    phoneNumber?: string;
    email?: string;
    formId?: string;
    numRetry?: number;
    eventId?: string;
    timestampMs?: number;
  };
}

export function defaultEventKindForProvider(provider: BusinessProvider): SimulatorEventKind {
  switch (provider) {
    case "zalo":
      return "user_send_text";
    case "facebook":
      return "messenger_text";
    case "tiktok":
      return "lead_generation";
  }
}

export function generateFacebookChallengeQuery(
  verifyToken: string,
  challenge = `challenge_${randomUUID().slice(0, 8)}`,
): Record<string, string> {
  return {
    "hub.mode": "subscribe",
    "hub.verify_token": verifyToken,
    "hub.challenge": challenge,
  };
}

export function generateProviderPayload(options: EventGenerationOptions): {
  eventKind: SimulatorEventKind;
  payload: Record<string, unknown>;
} {
  const eventKind = options.eventKind ?? defaultEventKindForProvider(options.provider);
  const seq = options.sequence ?? 1;
  const uidSuffix = `${seq}_${randomUUID().slice(0, 6)}`;
  const nowMs = options.overrides?.timestampMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const senderId = options.overrides?.senderId ?? `${options.provider}_uid_${uidSuffix}`;
  const displayName = options.overrides?.displayName ?? `Khách hàng Mẫu #${seq}`;

  if (options.provider === "zalo") {
    const appId = options.appId ?? "zalo_app_sim_2026";
    const msgId = options.overrides?.eventId ?? `zalo_msg_${uidSuffix}`;

    if (eventKind === "follow" || eventKind === "unfollow") {
      return {
        eventKind,
        payload: {
          app_id: appId,
          oa_id: options.accountIdentifier,
          event_name: eventKind,
          timestamp: String(nowMs),
          num_retry: options.overrides?.numRetry ?? 0,
          source: "oa_profile",
          follower: {
            id: senderId,
            display_name: displayName,
          },
          user_id_by_app: `app_${senderId}`,
        },
      };
    }

    if (eventKind === "user_send_image") {
      return {
        eventKind,
        payload: {
          app_id: appId,
          oa_id: options.accountIdentifier,
          event_name: "user_send_image",
          timestamp: String(nowMs),
          num_retry: options.overrides?.numRetry ?? 0,
          sender: { id: senderId, display_name: displayName },
          recipient: { id: options.accountIdentifier },
          message: {
            msg_id: msgId,
            attachments: [
              {
                type: "image",
                payload: {
                  url:
                    options.overrides?.imageUrl ??
                    `https://cdn.simulator.internal/zalo/image_${seq}.jpg`,
                },
              },
            ],
          },
        },
      };
    }

    return {
      eventKind: "user_send_text",
      payload: {
        app_id: appId,
        oa_id: options.accountIdentifier,
        event_name: "user_send_text",
        timestamp: String(nowMs),
        num_retry: options.overrides?.numRetry ?? 0,
        sender: { id: senderId, display_name: displayName },
        recipient: { id: options.accountIdentifier },
        message: {
          msg_id: msgId,
          text:
            options.overrides?.text ??
            `Xin chào OA, tôi cần tư vấn gói dịch vụ (#${seq}).`,
        },
      },
    };
  }

  if (options.provider === "facebook") {
    if (eventKind === "leadgen") {
      const leadgenId = options.overrides?.eventId ?? `fb_lead_${uidSuffix}`;
      return {
        eventKind,
        payload: {
          object: "page",
          entry: [
            {
              id: options.accountIdentifier,
              time: nowSec,
              changes: [
                {
                  field: "leadgen",
                  value: {
                    leadgen_id: leadgenId,
                    page_id: options.accountIdentifier,
                    form_id: options.overrides?.formId ?? "fb_form_enterprise_2026",
                    adgroup_id: "fb_adgroup_01",
                    created_time: nowSec,
                    simulated_lead_fields: {
                      full_name: displayName,
                      phone_number: options.overrides?.phoneNumber ?? `+8490100${String(seq).padStart(4, "0")}`,
                      email: options.overrides?.email ?? `lead${seq}@example.com`,
                    },
                  },
                },
              ],
            },
          ],
        },
      };
    }

    const mid = options.overrides?.eventId ?? `m_fb_${uidSuffix}`;
    return {
      eventKind: "messenger_text",
      payload: {
        object: "page",
        entry: [
          {
            id: options.accountIdentifier,
            time: nowMs,
            messaging: [
              {
                sender: { id: senderId, name: displayName },
                recipient: { id: options.accountIdentifier },
                timestamp: nowMs,
                message: {
                  mid,
                  text:
                    options.overrides?.text ??
                    `Tin nhắn Messenger giả lập #${seq} từ Fanpage.`,
                },
              },
            ],
          },
        ],
      },
    };
  }

  // TikTok Business Lead Generation (v1.3)
  const leadId = options.overrides?.eventId ?? `tiktok_lead_${uidSuffix}`;
  return {
    eventKind: "lead_generation",
    payload: {
      event: "lead.created",
      event_id: `tt_evt_${uidSuffix}`,
      timestamp: nowSec,
      advertiser_id: options.accountIdentifier,
      lead_id: leadId,
      form_id: options.overrides?.formId ?? "form_tet_khuyen_mai_2026",
      submitted_at: new Date(nowMs).toISOString(),
      fields: [
        { field_name: "full_name", field_value: displayName },
        {
          field_name: "phone_number",
          field_value:
            options.overrides?.phoneNumber ?? `+8498800${String(seq).padStart(4, "0")}`,
        },
        {
          field_name: "email",
          field_value: options.overrides?.email ?? `tiktok.lead${seq}@example.com`,
        },
        { field_name: "interested_product", field_value: "Cloud Backup Solution" },
      ],
    },
  };
}

export function generateSignedWebhookEvent(options: EventGenerationOptions): SimulatedWebhookEvent {
  const signatureMode = options.signatureMode ?? "valid";
  const { eventKind, payload } = generateProviderPayload(options);
  const signed = buildSignedProviderWebhook({
    provider: options.provider,
    payload,
    secret: options.secret,
    signatureMode,
    appId: options.appId,
  });

  return {
    provider: options.provider,
    eventKind,
    rawBody: signed.rawBody,
    headers: signed.headers,
    signatureValid: signed.signatureValid,
    signatureMode,
    payload,
  };
}

export interface BatchGenerationOptions extends Omit<EventGenerationOptions, "sequence"> {
  count: number;
  /**
   * Fraction of events (0..1) deliberately given invalid/tampered signatures.
   * Alternates between 'bad_signature' and 'tampered_body' deterministically.
   */
  invalidRatio?: number;
}

export function generateSignedWebhookBatch(
  options: BatchGenerationOptions,
): SimulatedWebhookEvent[] {
  const count = Math.max(1, Math.min(1000, Math.floor(options.count)));
  const invalidCount =
    options.invalidRatio !== undefined
      ? Math.round(count * Math.max(0, Math.min(1, options.invalidRatio)))
      : 0;

  const events: SimulatedWebhookEvent[] = [];
  for (let i = 0; i < count; i++) {
    let mode: SignatureTamperMode = options.signatureMode ?? "valid";
    if (options.invalidRatio !== undefined) {
      if (i < invalidCount) {
        mode = i % 2 === 0 ? "bad_signature" : "tampered_body";
      } else {
        mode = "valid";
      }
    }

    events.push(
      generateSignedWebhookEvent({
        ...options,
        sequence: i + 1,
        signatureMode: mode,
      }),
    );
  }
  return events;
}
