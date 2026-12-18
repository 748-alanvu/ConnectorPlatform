import Fastify, { type FastifyInstance } from "fastify";
import type { AdapterRegistry } from "@connector-platform/connector-core";
import { createErrorEnvelope, type HealthResponse } from "@connector-platform/contracts";
import { checkDatabaseHealth, type Pool } from "@connector-platform/database";
import {
  createLogger,
  generateCorrelationId,
  getProcessMemorySnapshot,
  type StructuredLogger,
} from "@connector-platform/observability";
import type { QueueClient } from "@connector-platform/queue";
import { webhookGatewayPlugin } from "@connector-platform/webhook-gateway";
import {
  InMemoryRateLimiter,
  createWebhookIngressRateLimitHook,
} from "./plugins/rate-limiter.js";
import { v1ApiPlugin } from "./routes/v1.js";

export * from "./middleware/api-key-auth.js";
export * from "./plugins/rate-limiter.js";
export * from "./routes/v1.js";

export const DEFAULT_INBOUND_BODY_LIMIT_BYTES = 1_048_576; // 1 MB (Spec Section 4.2)
export const DEFAULT_INBOUND_TIMEOUT_MS = 10_000; // 10s (Spec Section 4.2)

export interface RateLimitConfig {
  enabled?: boolean;
  maxRequests?: number;
  windowMs?: number;
  webhookMaxRequests?: number;
  maxBuckets?: number;
}

export interface ConnectorServerOptions {
  pool?: Pool;
  queue?: QueueClient;
  adapters?: AdapterRegistry;
  masterEncryptionKey?: string;
  encryptionKeyVersion?: string;
  queueName?: string;
  enforceAppRole?: boolean;
  logger?: StructuredLogger;
  bodyLimitBytes?: number;
  requestTimeoutMs?: number;
  rateLimit?: RateLimitConfig;
}

/**
 * Builds the single-process `connector-server` Fastify instance mounting both
 * REST API Layer (/v1) and Webhook Gateway (/webhooks/:provider) (OQ-04, --max-old-space-size=300).
 */
export function buildConnectorServer(options: ConnectorServerOptions = {}): FastifyInstance {
  const logger = options.logger ?? createLogger({ service: "connector-server" });
  const bodyLimit =
    options.bodyLimitBytes ??
    Number(process.env.INBOUND_BODY_LIMIT_BYTES ?? DEFAULT_INBOUND_BODY_LIMIT_BYTES);
  const requestTimeout =
    options.requestTimeoutMs ??
    Number(process.env.INBOUND_TIMEOUT_MS ?? DEFAULT_INBOUND_TIMEOUT_MS);

  const app = Fastify({
    logger: false,
    bodyLimit,
    requestTimeout,
    trustProxy: true,
  });

  // Security & Resource Hardening: Bounded in-memory Rate Limiters (Zero Redis, Phase 8)
  const rateLimitEnabled = options.rateLimit?.enabled ?? process.env.RATE_LIMIT_ENABLED !== "false";
  const rateLimitWindowMs =
    options.rateLimit?.windowMs ?? Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000);
  const tenantRateLimitMax =
    options.rateLimit?.maxRequests ?? Number(process.env.RATE_LIMIT_MAX_REQUESTS ?? 300);
  const webhookRateLimitMax =
    options.rateLimit?.webhookMaxRequests ??
    Number(process.env.WEBHOOK_RATE_LIMIT_MAX_REQUESTS ?? 2_000);
  const maxBuckets = options.rateLimit?.maxBuckets ?? 10_000;

  const tenantRateLimiter = rateLimitEnabled
    ? new InMemoryRateLimiter({
        maxRequests: tenantRateLimitMax,
        windowMs: rateLimitWindowMs,
        maxBuckets,
      })
    : undefined;

  const webhookRateLimiter = rateLimitEnabled
    ? new InMemoryRateLimiter({
        maxRequests: webhookRateLimitMax,
        windowMs: rateLimitWindowMs,
        maxBuckets,
      })
    : undefined;

  if (webhookRateLimiter) {
    app.addHook("onRequest", createWebhookIngressRateLimitHook(webhookRateLimiter));
  }

  app.addHook("onClose", async () => {
    tenantRateLimiter?.dispose();
    webhookRateLimiter?.dispose();
  });

  app.setErrorHandler((error: unknown, _request, reply) => {
    const correlationId = generateCorrelationId("req");
    const errObj =
      typeof error === "object" && error !== null
        ? (error as { statusCode?: unknown; message?: unknown })
        : {};
    const statusCode = typeof errObj.statusCode === "number" ? errObj.statusCode : 500;
    const rawMessage =
      typeof errObj.message === "string"
        ? errObj.message
        : error instanceof Error
          ? error.message
          : "Request failed.";

    // Hardening: redact any bearer token / secret fragments from 4xx client error strings
    const sanitizedClientMessage = rawMessage
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
      .replace(/cp_live_[A-Za-z0-9_-]+/g, "[REDACTED_API_KEY]");

    const code =
      statusCode === 413
        ? "PAYLOAD_TOO_LARGE"
        : statusCode === 429
          ? "RATE_LIMIT_EXCEEDED"
          : statusCode === 400
            ? "BAD_REQUEST"
            : statusCode === 404
              ? "NOT_FOUND"
              : "INTERNAL_SERVER_ERROR";

    if (statusCode >= 500) {
      logger.error("Unhandled server error", {
        correlation_id: correlationId,
        error,
      });
    }

    return reply
      .code(statusCode)
      .send(
        createErrorEnvelope(
          code,
          statusCode >= 500 ? "An unexpected internal error occurred." : sanitizedClientMessage,
          correlationId,
        ),
      );
  });

  const buildHealthPayload = (
    status: HealthResponse["status"],
    databaseCheck?: "ok" | "error" | "not_configured",
  ): HealthResponse => ({
    status,
    service: "connector-server",
    version: "2.0",
    timestamp: new Date().toISOString(),
    uptime_seconds: Number(process.uptime().toFixed(2)),
    memory: getProcessMemorySnapshot(),
    ...(databaseCheck ? { checks: { database: databaseCheck } } : {}),
  });

  // Liveness endpoints: /healthz (root) + /v1/healthz alias (OQ-10)
  const livenessHandler = async () => buildHealthPayload("ok");
  app.get("/healthz", livenessHandler);
  app.get("/v1/healthz", livenessHandler);

  // Readiness endpoint: verifies Supabase PostgreSQL connectivity (Spec Section 4.2)
  app.get("/readyz", async (_request, reply) => {
    if (!options.pool) {
      return reply.code(200).send(buildHealthPayload("degraded", "not_configured"));
    }
    const dbOk = await checkDatabaseHealth(options.pool);
    if (!dbOk) {
      return reply.code(503).send(buildHealthPayload("unhealthy", "error"));
    }
    return reply.code(200).send(buildHealthPayload("ok", "ok"));
  });

  // Mount Webhook Gateway inside the same Fastify process (OQ-04)
  app.register(webhookGatewayPlugin, {
    maxBodyBytes: bodyLimit,
    pool: options.pool,
    queue: options.queue,
    queueName: options.queueName,
    adapters: options.adapters,
    masterEncryptionKey: options.masterEncryptionKey,
    enforceAppRole: options.enforceAppRole,
    logger: logger.child({ service: "webhook-gateway" }),
  });

  // Mount REST API /v1 when DB + Queue + Encryption key are configured
  const masterKey = options.masterEncryptionKey ?? process.env.MASTER_ENCRYPTION_KEY;
  if (options.pool && options.queue && masterKey) {
    app.register(v1ApiPlugin, {
      pool: options.pool,
      queue: options.queue,
      masterEncryptionKey: masterKey,
      encryptionKeyVersion: options.encryptionKeyVersion,
      queueName: options.queueName,
      enforceAppRole: options.enforceAppRole,
      tenantRateLimiter,
    });
  }

  return app;
}
