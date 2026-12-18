import { z } from "zod";

export const FACEBOOK_GRAPH_API_VERSION = "v19.0" as const;
export const FACEBOOK_GRAPH_BASE_URL =
  `https://graph.facebook.com/${FACEBOOK_GRAPH_API_VERSION}` as const;

export const FACEBOOK_LEAD_RETENTION_DAYS = 90 as const;

export const FACEBOOK_ERROR_CODES = {
  OAUTH_TOKEN_INVALID_OR_EXPIRED: 190,
  MESSENGER_OUTSIDE_24H_SUBCODE: 2018278,
  OBJECT_NOT_FOUND_OR_EXPIRED: 100,
} as const;

export const FacebookAttachmentSchema = z.object({
  type: z.string(),
  payload: z
    .object({
      url: z.string().url().optional(),
    })
    .optional(),
});

export const FacebookMessagingItemSchema = z
  .object({
    sender: z.object({
      id: z.string().min(1),
      name: z.string().optional(),
    }),
    recipient: z.object({
      id: z.string().min(1),
    }),
    timestamp: z.number(),
    message: z
      .object({
        mid: z.string().min(1),
        text: z.string().optional(),
        attachments: z.array(FacebookAttachmentSchema).optional(),
      })
      .optional(),
    postback: z
      .object({
        mid: z.string().optional(),
        title: z.string().optional(),
        payload: z.string().optional(),
      })
      .optional(),
  })
  .passthrough();

export const FacebookLeadgenChangeValueSchema = z
  .object({
    leadgen_id: z.string().min(1),
    page_id: z.string().min(1).optional(),
    form_id: z.string().min(1).optional(),
    adgroup_id: z.string().optional(),
    created_time: z.number().optional(),
    simulated_lead_fields: z.record(z.unknown()).optional(),
  })
  .passthrough();

export const FacebookChangeItemSchema = z
  .object({
    field: z.string().min(1),
    value: z.record(z.unknown()),
  })
  .passthrough();

export const FacebookWebhookPayloadSchema = z
  .object({
    object: z.literal("page"),
    entry: z
      .array(
        z
          .object({
            id: z.string().min(1),
            time: z.number().optional(),
            messaging: z.array(FacebookMessagingItemSchema).optional(),
            changes: z.array(FacebookChangeItemSchema).optional(),
          })
          .passthrough(),
      )
      .min(1),
  })
  .passthrough();

export type FacebookWebhookPayload = z.infer<typeof FacebookWebhookPayloadSchema>;

export interface FacebookGraphErrorBody {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
  };
}

export interface FacebookGraphLeadResponse extends FacebookGraphErrorBody {
  id?: string;
  created_time?: string;
  form_id?: string;
  field_data?: Array<{
    name: string;
    values: string[];
  }>;
}

export interface FacebookGraphSendResponse extends FacebookGraphErrorBody {
  recipient_id?: string;
  message_id?: string;
  simulated?: boolean;
  implementation_mode?: string;
  graph_api_version?: string;
}

export class FacebookTokenRevokedError extends Error {
  readonly code = "TOKEN_REVOKED";
  readonly statusCode = 401;
  readonly fbErrorCode: number;

  constructor(fbErrorCode: number, message: string) {
    super(message);
    this.name = "FacebookTokenRevokedError";
    this.fbErrorCode = fbErrorCode;
  }
}

export class FacebookApiPermanentError extends Error {
  readonly code: string;
  readonly fbErrorCode: number;

  constructor(code: string, fbErrorCode: number, message: string) {
    super(message);
    this.name = "FacebookApiPermanentError";
    this.code = code;
    this.fbErrorCode = fbErrorCode;
  }
}
