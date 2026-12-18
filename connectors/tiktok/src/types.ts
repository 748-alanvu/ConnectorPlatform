import { z } from "zod";

export const TIKTOK_OPEN_API_VERSION = "v1.3" as const;
export const TIKTOK_LEAD_TASK_DOWNLOAD_URL =
  `https://business-api.tiktok.com/open_api/${TIKTOK_OPEN_API_VERSION}/page/lead/task/download/` as const;

export const TIKTOK_ERROR_CODES = {
  SUCCESS: 0,
  RATE_LIMITED: 40100,
  ACCESS_TOKEN_INVALID: 40105,
} as const;

export const TikTokLeadFieldSchema = z.object({
  field_name: z.string().min(1),
  field_value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
});

export const TikTokLeadPayloadSchema = z
  .object({
    event: z.string().optional(),
    event_id: z.string().optional(),
    timestamp: z.union([z.number(), z.string()]).optional(),
    advertiser_id: z.string().min(1),
    lead_id: z.string().min(1),
    form_id: z.string().min(1).optional(),
    submitted_at: z.string().optional(),
    fields: z.array(TikTokLeadFieldSchema).default([]),
    lead_data: z.record(z.unknown()).optional(),
  })
  .passthrough();

export type TikTokLeadPayload = z.infer<typeof TikTokLeadPayloadSchema>;

export interface TikTokPollApiResponse {
  code: number;
  message: string;
  data?: {
    list?: TikTokLeadPayload[];
    page_info?: {
      next_cursor?: string | null;
      has_more?: boolean;
    };
  };
}

export class TikTokTokenRevokedError extends Error {
  readonly code = "TOKEN_REVOKED";
  readonly statusCode = 401;
  readonly tiktokCode: number;

  constructor(tiktokCode: number, message: string) {
    super(message);
    this.name = "TikTokTokenRevokedError";
    this.tiktokCode = tiktokCode;
  }
}

export class TikTokRateLimitError extends Error {
  readonly code = "TIKTOK_RATE_LIMITED";
  readonly statusCode = 429;
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number, message: string) {
    super(message);
    this.name = "TikTokRateLimitError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class TikTokApiPermanentError extends Error {
  readonly code: string;
  readonly tiktokCode: number;

  constructor(code: string, tiktokCode: number, message: string) {
    super(message);
    this.name = "TikTokApiPermanentError";
    this.code = code;
    this.tiktokCode = tiktokCode;
  }
}
