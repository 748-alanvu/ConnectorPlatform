import { z } from "zod";

export const SCHEMA_VERSION = "2.0" as const;

export const ErrorDetailSchema = z.object({
  field: z.string().optional(),
  issue: z.string(),
});

/**
 * Standard Error Envelope (Spec V2.0 Section 8.6)
 */
export const StandardErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    correlation_id: z.string(),
    details: z.array(ErrorDetailSchema).default([]),
  }),
});

export type StandardErrorEnvelope = z.infer<typeof StandardErrorEnvelopeSchema>;

export function createErrorEnvelope(
  code: string,
  message: string,
  correlationId: string,
  details: Array<{ field?: string; issue: string }> = [],
): StandardErrorEnvelope {
  return {
    error: {
      code,
      message,
      correlation_id: correlationId,
      details,
    },
  };
}

export const CursorPaginationQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export type CursorPaginationQuery = z.infer<typeof CursorPaginationQuerySchema>;

export const HealthResponseSchema = z.object({
  status: z.enum(["ok", "degraded", "unhealthy"]),
  service: z.string(),
  version: z.literal("2.0"),
  timestamp: z.string().datetime(),
  uptime_seconds: z.number(),
  memory: z.object({
    rss_mb: z.number(),
    heap_used_mb: z.number(),
    heap_total_mb: z.number(),
    external_mb: z.number(),
  }),
  checks: z
    .object({
      database: z.enum(["ok", "error", "not_configured"]).optional(),
    })
    .optional(),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/**
 * OpenAPI 3.1 Foundation Document Skeleton (Expanded in Phase 2+)
 */
export const OPENAPI_V2_SKELETON = {
  openapi: "3.1.0",
  info: {
    title: "Connector Platform API",
    version: "2.0.0",
    description:
      "Independent Integration Middleware API for Zalo OA, Facebook Fanpage, and TikTok for Business.",
  },
  servers: [{ url: "https://api.connector.domain.internal/v1" }],
  paths: {
    "/healthz": {
      get: {
        summary: "Liveness health check",
        responses: { "200": { description: "Service is alive" } },
      },
    },
    "/readyz": {
      get: {
        summary: "Readiness health check (verifies Supabase PostgreSQL connectivity)",
        responses: {
          "200": { description: "Service is ready" },
          "503": { description: "Database unavailable" },
        },
      },
    },
  },
} as const;

export * from "./api-dtos.js";


