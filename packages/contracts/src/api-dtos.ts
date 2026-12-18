import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const CreateConnectionRequestSchema = z.object({
  provider: z.enum(["zalo", "facebook", "tiktok"]),
  account_identifier: z.string().min(1).max(255),
  metadata: z.record(z.unknown()).default({}),
  credentials: z.object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    webhook_secret: z.string().min(1).optional(),
    token_expires_at: z.string().datetime().optional(),
  }),
});
export type CreateConnectionRequest = z.infer<typeof CreateConnectionRequestSchema>;

export const ReconnectConnectionRequestSchema = z.object({
  credentials: z.object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    webhook_secret: z.string().min(1).optional(),
    token_expires_at: z.string().datetime().optional(),
  }),
});
export type ReconnectConnectionRequest = z.infer<typeof ReconnectConnectionRequestSchema>;

export const CreateOutboundMessageRequestSchema = z.object({
  connection_id: z.string().uuid(),
  recipient_id: z.string().min(1).max(255),
  message_type: z.enum(["text", "image", "template"]).default("text"),
  content: z.object({
    text: z.string().optional(),
    attachment_url: z.string().url().optional(),
    metadata: z.record(z.unknown()).optional(),
  }),
});
export type CreateOutboundMessageRequest = z.infer<typeof CreateOutboundMessageRequestSchema>;

export const CreateWebhookSubscriptionRequestSchema = z.object({
  target_url: z.string().url(),
  subscribed_events: z
    .array(z.enum(["message.received", "lead.created", "contact.updated"]))
    .min(1),
});
export type CreateWebhookSubscriptionRequest = z.infer<
  typeof CreateWebhookSubscriptionRequestSchema
>;

export const SimulatorDispatchRequestSchema = z.object({
  connection_id: z.string().uuid(),
  event_kind: z
    .enum([
      "user_send_text",
      "user_send_image",
      "follow",
      "unfollow",
      "messenger_text",
      "leadgen",
      "lead_generation",
    ])
    .optional(),
  count: z.number().int().min(1).max(100).default(1),
  signature_mode: z.enum(["valid", "bad_signature", "tampered_body"]).default("valid"),
  invalid_ratio: z.number().min(0).max(1).optional(),
  app_id: z.string().min(1).max(128).optional(),
  overrides: z
    .object({
      sender_id: z.string().max(255).optional(),
      display_name: z.string().max(255).optional(),
      text: z.string().max(4000).optional(),
      image_url: z.string().url().optional(),
      phone_number: z.string().max(50).optional(),
      email: z.string().email().optional(),
      form_id: z.string().max(255).optional(),
      num_retry: z.number().int().min(0).max(10).optional(),
    })
    .optional(),
});
export type SimulatorDispatchRequest = z.infer<typeof SimulatorDispatchRequestSchema>;

export const ZaloOAuthCallbackRequestSchema = z.object({
  code: z.string().min(1),
  oa_id: z.string().min(1).max(255),
  app_id: z.string().min(1).max(128),
  secret_key: z.string().min(1).optional(),
  webhook_secret: z.string().min(1),
  code_verifier: z.string().min(1).optional(),
  oa_name: z.string().max(255).optional(),
});
export type ZaloOAuthCallbackRequest = z.infer<typeof ZaloOAuthCallbackRequestSchema>;

export const CreateApiKeyRequestSchema = z.object({
  name: z.string().min(1).max(255),
  scopes: z.array(z.string().min(1)).min(1).default(["*"]),
  expires_at: z.string().datetime().optional(),
});
export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequestSchema>;

/**
 * Semi-Manual Ingestion (`MANUAL_CAPTURE`, DEC-012 & OQ-13):
 * Mandatory Review & Confirm fields: `captured_by`, `captured_at`, `confirmed_at`.
 */
export const ManualCaptureRequestSchema = z
  .object({
    captured_by: z.string().min(1).max(255),
    captured_at: z.string().datetime(),
    confirmed_at: z.string().datetime(),
    source_channel_hint: z.string().max(100).optional(),
    display_name: z.string().min(1).max(255),
    phone_number: z.string().max(50).optional(),
    phone_verified: z.boolean().default(false),
    email: z.string().email().optional(),
    email_verified: z.boolean().default(false),
    interested_product: z.string().max(255).optional(),
    notes: z.string().max(4000).optional(),
  })
  .refine(
    (data) => Date.parse(data.confirmed_at) >= Date.parse(data.captured_at),
    {
      message: "confirmed_at must be greater than or equal to captured_at (Review & Confirm required).",
      path: ["confirmed_at"],
    },
  );
export type ManualCaptureRequest = z.infer<typeof ManualCaptureRequestSchema>;

/**
 * Consumer Outbound Webhook HMAC-SHA256 Signature (Spec V2.0 Section 8.5):
 * Header: X-Connector-Signature: v1=<hex(HMAC-SHA256(timestamp + "." + raw_body, signing_secret))>
 */
export function signConsumerWebhookPayload(
  timestampUnixSeconds: string | number,
  rawBody: string | Buffer,
  signingSecret: string,
): string {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const digest = createHmac("sha256", signingSecret)
    .update(`${String(timestampUnixSeconds)}.${bodyStr}`, "utf8")
    .digest("hex");
  return `v1=${digest}`;
}

export function verifyConsumerWebhookSignature(
  timestampUnixSeconds: string | number,
  rawBody: string | Buffer,
  signingSecret: string,
  signatureHeader: string,
): boolean {
  const expected = signConsumerWebhookPayload(timestampUnixSeconds, rawBody, signingSecret);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signatureHeader, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}
