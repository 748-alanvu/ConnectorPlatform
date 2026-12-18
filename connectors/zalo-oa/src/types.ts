import { z } from "zod";

export const ZALO_OPENAPI_CS_MESSAGE_URL = "https://openapi.zalo.me/v3.0/oa/message/cs" as const;
export const ZALO_OAUTH_V4_TOKEN_URL = "https://oauth.zalo.me/v4/oa/access_token" as const;

// Known Zalo OA API error codes (Spec Section 5 & Appendix E)
export const ZALO_ERROR_CODES = {
  SUCCESS: 0,
  INVALID_ACCESS_TOKEN: -124,
  EXPIRED_OR_INVALID_TOKEN: -216,
  OUTSIDE_48H_CS_WINDOW: -230,
  USER_BLOCKED_OA: -213,
} as const;

export const ZaloWebhookAttachmentSchema = z.object({
  type: z.string(),
  payload: z
    .object({
      url: z.string().url().optional(),
      thumbnail: z.string().url().optional(),
      size: z.union([z.number(), z.string()]).optional(),
    })
    .optional(),
});

export const ZaloWebhookPayloadSchema = z
  .object({
    app_id: z.string().min(1),
    oa_id: z.string().min(1).optional(),
    event_name: z.enum(["user_send_text", "user_send_image", "follow", "unfollow"]),
    timestamp: z.union([z.string(), z.number()]).transform((v) => String(v)),
    num_retry: z.number().int().nonnegative().optional(),
    sender: z
      .object({
        id: z.string().min(1),
        display_name: z.string().optional(),
      })
      .optional(),
    recipient: z
      .object({
        id: z.string().min(1),
      })
      .optional(),
    follower: z
      .object({
        id: z.string().min(1),
        display_name: z.string().optional(),
      })
      .optional(),
    message: z
      .object({
        msg_id: z.string().min(1),
        text: z.string().optional(),
        attachments: z.array(ZaloWebhookAttachmentSchema).optional(),
      })
      .optional(),
  })
  .passthrough();

export type ZaloWebhookPayload = z.infer<typeof ZaloWebhookPayloadSchema>;

export interface ZaloOAuthTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  simulated?: boolean;
}

export interface ZaloCsMessageApiResponse {
  error: number;
  message: string;
  data?: {
    message_id?: string;
    user_id?: string;
  };
  simulated?: boolean;
  implementation_mode?: string;
}

export class ZaloTokenRevokedError extends Error {
  readonly code = "TOKEN_REVOKED";
  readonly statusCode = 401;
  readonly zaloErrorCode: number;

  constructor(zaloErrorCode: number, message: string) {
    super(message);
    this.name = "ZaloTokenRevokedError";
    this.zaloErrorCode = zaloErrorCode;
  }
}

export class ZaloApiPermanentError extends Error {
  readonly code: string;
  readonly zaloErrorCode: number;

  constructor(code: string, zaloErrorCode: number, message: string) {
    super(message);
    this.name = "ZaloApiPermanentError";
    this.code = code;
    this.zaloErrorCode = zaloErrorCode;
  }
}
