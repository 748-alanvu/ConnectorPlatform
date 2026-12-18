import { createHash } from "node:crypto";
import type { CanonicalEventEnvelope } from "@connector-platform/canonical-events";

/**
 * External business providers (OQ-09 & Spec Section 6.1)
 */
export type BusinessProvider = "zalo" | "facebook" | "tiktok";

/**
 * 5 Standard Technical Capability States (Spec V2.0 Section 5)
 */
export type CapabilityState =
  | "supported"
  | "unsupported"
  | "requires_review"
  | "requires_account_type"
  | "unknown";

/**
 * 3 PoC Implementation Modes (Spec V2.0 Section 2.2)
 */
export type ImplementationMode = "REAL_PROVIDER" | "SIMULATED" | "PENDING_PERMISSION";

/**
 * Connection Lifecycle States (Spec V2.0 Section 7.2 & SCN-12)
 */
export type ConnectionStatus =
  | "active"
  | "degraded"
  | "reauthorization_required"
  | "disconnected";

/**
 * Outbound Command States (Spec V2.0 Section 7.2 & Section 9.4)
 */
export type OutboundCommandStatus =
  | "queued"
  | "processing"
  | "succeeded"
  | "failed"
  | "unknown_reconciliation_required";

export interface DecryptedCredentials {
  accessToken: string;
  refreshToken?: string;
  webhookSecret?: string;
  tokenExpiresAt?: Date;
}

export interface ParsedWebhookPayload {
  providerEventId?: string;
  eventType: string;
  accountIdentifier?: string;
  numRetry?: number;
  payload: Record<string, unknown>;
}

export interface ProviderEventRecord {
  id: string;
  tenant_id: string;
  connection_id: string | null;
  provider: BusinessProvider | "manual";
  provider_event_id: string | null;
  idempotency_fingerprint: string;
  raw_payload: Record<string, unknown>;
  headers: Record<string, unknown>;
  signature_status: "valid" | "invalid" | "skipped";
  status: "pending" | "processed" | "failed";
  schema_version: string;
  created_at: Date;
}

export interface OutboundMessagePayload {
  messageType: "text" | "image" | "template";
  text?: string;
  attachmentUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface ProviderSendResult {
  providerMessageId?: string;
  rawResponse: Record<string, unknown>;
  ambiguousTimeout?: boolean;
}

export interface PollResult {
  events: ParsedWebhookPayload[];
  nextCursor: string | null;
}

export interface CapabilityDescriptor {
  capability: string;
  technicalState: CapabilityState;
  implementationMode: ImplementationMode;
  reason?: string;
}

export interface ProviderCapabilityReport {
  provider: BusinessProvider;
  implementationMode: ImplementationMode;
  capabilities: Record<string, CapabilityDescriptor>;
}

/**
 * Core ConnectorAdapter Contract (Spec V2.0 Section 6.1 & OQ-09)
 */
export interface ConnectorAdapter {
  readonly provider: BusinessProvider;

  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string>,
    secret: string,
  ): Promise<boolean>;

  parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string>,
  ): Promise<ParsedWebhookPayload>;

  normalizeEvent(rawEvent: ProviderEventRecord): Promise<CanonicalEventEnvelope>;

  sendMessage(
    credentials: DecryptedCredentials,
    recipientId: string,
    message: OutboundMessagePayload,
  ): Promise<ProviderSendResult>;

  pollSync?(
    credentials: DecryptedCredentials,
    cursor: string | null,
  ): Promise<PollResult>;

  verifyChallenge?(
    query: Record<string, string | undefined>,
    verifyToken: string,
  ): { ok: boolean; challenge?: string };

  getCapabilities(): ProviderCapabilityReport;
}

/**
 * In-memory registry mapping provider names to their ConnectorAdapter implementation.
 */
export class AdapterRegistry {
  private readonly adapters = new Map<BusinessProvider, ConnectorAdapter>();

  register(adapter: ConnectorAdapter): void {
    this.adapters.set(adapter.provider, adapter);
  }

  get(provider: string): ConnectorAdapter | undefined {
    return this.adapters.get(provider as BusinessProvider);
  }

  list(): ConnectorAdapter[] {
    return Array.from(this.adapters.values());
  }
}

/**
 * Layer-1 Ingestion Deduplication Fingerprint: SHA-256(provider + raw_body) (Spec Section 9.2)
 */
export function computeIdempotencyFingerprint(provider: string, rawBody: Buffer): string {
  return createHash("sha256").update(provider, "utf8").update(rawBody).digest("hex");
}

export class CapabilityGuardError extends Error {
  readonly code = "CAPABILITY_NOT_ALLOWED";
  readonly provider: BusinessProvider;
  readonly capability: string;
  readonly technicalState: CapabilityState;
  readonly implementationMode: ImplementationMode;

  constructor(descriptor: CapabilityDescriptor, provider: BusinessProvider) {
    super(
      `Provider '${provider}' capability '${descriptor.capability}' is blocked ` +
        `(state=${descriptor.technicalState}, mode=${descriptor.implementationMode}).`,
    );
    this.name = "CapabilityGuardError";
    this.provider = provider;
    this.capability = descriptor.capability;
    this.technicalState = descriptor.technicalState;
    this.implementationMode = descriptor.implementationMode;
  }
}

/**
 * Enforces Provider Capability Guard (Master Prompt Section 4 & Spec Section 5):
 * Never fakes real-provider success for unsupported or PENDING_PERMISSION capabilities.
 */
export function assertCapabilityAllowed(
  report: ProviderCapabilityReport,
  capabilityName: string,
  options: { allowSimulated?: boolean } = {},
): CapabilityDescriptor {
  const descriptor = report.capabilities[capabilityName];
  if (!descriptor) {
    throw new CapabilityGuardError(
      {
        capability: capabilityName,
        technicalState: "unknown",
        implementationMode: "PENDING_PERMISSION",
      },
      report.provider,
    );
  }

  if (descriptor.technicalState === "unsupported" || descriptor.technicalState === "unknown") {
    throw new CapabilityGuardError(descriptor, report.provider);
  }

  if (descriptor.implementationMode === "PENDING_PERMISSION") {
    throw new CapabilityGuardError(descriptor, report.provider);
  }

  if (descriptor.implementationMode === "SIMULATED" && !options.allowSimulated) {
    throw new CapabilityGuardError(descriptor, report.provider);
  }

  if (
    descriptor.implementationMode === "REAL_PROVIDER" &&
    descriptor.technicalState !== "supported"
  ) {
    throw new CapabilityGuardError(descriptor, report.provider);
  }

  return descriptor;
}

/**
 * Retry Error Taxonomy (Spec V2.0 Section 9.3)
 */
export type ErrorClassification = "transient" | "permanent";

export function classifyHttpStatus(statusCode: number): ErrorClassification {
  if (statusCode === 408 || statusCode === 429 || statusCode >= 500) {
    return "transient";
  }
  return "permanent";
}

/**
 * Standard Exponential Backoff Schedule (Spec Section 9.3):
 * Attempt 1: 5s, Attempt 2: 15s, Attempt 3: 45s, Attempt 4: 120s (2m), Attempt 5: 600s (10m)
 * plus random jitter (0..1000ms).
 */
export const RETRY_BACKOFF_SCHEDULE_SECONDS = [5, 15, 45, 120, 600] as const;
export const MAX_RETRY_ATTEMPTS = 5;

export function computeRetryDelayMs(attempt: number, jitterMs?: number): number {
  const index = Math.max(0, Math.min(attempt - 1, RETRY_BACKOFF_SCHEDULE_SECONDS.length - 1));
  const baseSeconds = RETRY_BACKOFF_SCHEDULE_SECONDS[index] ?? 600;
  const jitter = jitterMs ?? Math.floor(Math.random() * 1000);
  return baseSeconds * 1000 + jitter;
}
