import { z } from "zod";

export const CANONICAL_SCHEMA_VERSION = "2.0" as const;

/**
 * Ingestion providers: Business channels + 'manual' for MANUAL_CAPTURE (Spec Section 9.1 & OQ-13)
 */
export const IngestionProviderSchema = z.enum(["zalo", "facebook", "tiktok", "manual"]);
export type IngestionProvider = z.infer<typeof IngestionProviderSchema>;

export const EventSourceTypeSchema = z.enum([
  "PROVIDER_WEBHOOK",
  "PROVIDER_POLLING",
  "MANUAL_CAPTURE",
]);
export type EventSourceType = z.infer<typeof EventSourceTypeSchema>;

/**
 * Provenance metadata required for Semi-Manual Ingestion (Spec Section 1, 2.3, 9.1 & OQ-13)
 */
export const ManualCaptureProvenanceSchema = z.object({
  source_type: z.literal("MANUAL_CAPTURE"),
  captured_by: z.string().min(1),
  captured_at: z.string().datetime(),
  confirmed_at: z.string().datetime(),
  source_channel_hint: z.string().optional(),
});
export type ManualCaptureProvenance = z.infer<typeof ManualCaptureProvenanceSchema>;

export const CanonicalAttachmentSchema = z.object({
  type: z.enum(["image", "file", "audio", "video"]),
  url: z.string().url(),
  mime_type: z.string().optional(),
  size_bytes: z.number().int().nonnegative().optional(),
});
export type CanonicalAttachment = z.infer<typeof CanonicalAttachmentSchema>;

export const CanonicalEventTypeSchema = z.enum([
  "message.received",
  "lead.created",
  "contact.updated",
]);
export type CanonicalEventType = z.infer<typeof CanonicalEventTypeSchema>;

export const CanonicalEventEnvelopeSchema = z.object({
  event_id: z.string().uuid(),
  event_type: CanonicalEventTypeSchema,
  schema_version: z.literal(CANONICAL_SCHEMA_VERSION),
  timestamp: z.string().datetime(),
  correlation_id: z.string().min(1),
  parent_correlation_id: z.string().min(1).optional(),
  source_type: EventSourceTypeSchema.default("PROVIDER_WEBHOOK"),
  manual_capture: ManualCaptureProvenanceSchema.optional(),
  data: z.record(z.unknown()),
});

export type CanonicalEventEnvelope = z.infer<typeof CanonicalEventEnvelopeSchema>;
