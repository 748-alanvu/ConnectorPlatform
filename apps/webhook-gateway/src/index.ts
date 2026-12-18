import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  type AdapterRegistry,
  computeIdempotencyFingerprint,
} from "@connector-platform/connector-core";
import { createErrorEnvelope } from "@connector-platform/contracts";
import { decryptSecret } from "@connector-platform/credentials";
import {
  getConnectionCredentials,
  insertProviderEventIdempotent,
  resolveWebhookConnectionLookup,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import {
  createLogger,
  generateCorrelationId,
  type StructuredLogger,
} from "@connector-platform/observability";
import { DEFAULT_QUEUE_NAME, type QueueClient } from "@connector-platform/queue";

declare module "fastify" {
  interface FastifyRequest {
    rawBodyBuffer?: Buffer;
  }
}

export interface WebhookGatewayPluginOptions {
  maxBodyBytes?: number;
  pool?: Pool;
  queue?: QueueClient;
  queueName?: string;
  adapters?: AdapterRegistry;
  masterEncryptionKey?: string;
  enforceAppRole?: boolean;
  logger?: StructuredLogger;
}

function normalizeHeaders(headers: FastifyRequest["headers"]): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      normalized[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      normalized[key.toLowerCase()] = value.join(", ");
    }
  }
  return normalized;
}

/**
 * Webhook Gateway Fastify Plugin (mounted inside single `connector-server` process per OQ-04).
 * Enforces raw-byte signature verification, immutable `provider_events` storage,
 * Layer-1 SHA-256 deduplication, and queue enqueue BEFORE returning HTTP 200 OK.
 */
export const webhookGatewayPlugin: FastifyPluginAsync<WebhookGatewayPluginOptions> = async (
  fastify: FastifyInstance,
  options: WebhookGatewayPluginOptions,
) => {
  const logger = options.logger ?? createLogger({ service: "webhook-gateway" });
  const queueName = options.queueName ?? DEFAULT_QUEUE_NAME;
  const bodyLimit = options.maxBodyBytes ?? 1_048_576;

  // Preserve exact unmodified raw bytes before JSON parsing (Spec Section 9.1)
  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "buffer", bodyLimit },
    (req, body, done) => {
      const rawBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
      req.rawBodyBuffer = rawBuffer;
      if (rawBuffer.length === 0) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(rawBuffer.toString("utf8")));
      } catch (err) {
        const parseErr = err instanceof Error ? err : new Error("Invalid JSON body");
        (parseErr as Error & { statusCode?: number }).statusCode = 400;
        done(parseErr, undefined);
      }
    },
  );

  fastify.get("/webhooks/health", async () => ({
    status: "ok",
    module: "webhook-gateway",
  }));

  // GET /webhooks/:provider — Provider Challenge Verification hook (e.g. Facebook Phase 5)
  fastify.get<{
    Params: { provider: string };
    Querystring: Record<string, string | undefined>;
  }>("/webhooks/:provider", async (request, reply) => {
    const correlationId = generateCorrelationId("whk");
    const adapter = options.adapters?.get(request.params.provider);
    if (!adapter || !adapter.verifyChallenge) {
      return reply
        .code(404)
        .send(
          createErrorEnvelope(
            "PROVIDER_NOT_FOUND",
            `Challenge verification not available for provider '${request.params.provider}'.`,
            correlationId,
          ),
        );
    }

    const verifyToken = process.env.WEBHOOK_VERIFY_TOKEN ?? "";
    const result = adapter.verifyChallenge(request.query, verifyToken);
    if (!result.ok || result.challenge === undefined) {
      return reply
        .code(403)
        .send(
          createErrorEnvelope("INVALID_CHALLENGE", "Webhook challenge verification failed.", correlationId),
        );
    }
    return reply.code(200).type("text/plain").send(result.challenge);
  });

  // POST /webhooks/:provider — Inbound Raw Webhook Ingestion
  fastify.post<{ Params: { provider: string } }>("/webhooks/:provider", async (request, reply) => {
    const correlationId = generateCorrelationId("whk");
    const provider = request.params.provider;

    if (!options.pool || !options.queue || !options.adapters) {
      return reply
        .code(503)
        .send(
          createErrorEnvelope(
            "GATEWAY_NOT_READY",
            "Webhook gateway dependencies are not configured.",
            correlationId,
          ),
        );
    }

    const adapter = options.adapters.get(provider);
    if (!adapter) {
      return reply
        .code(404)
        .send(
          createErrorEnvelope("UNKNOWN_PROVIDER", `Unsupported provider '${provider}'.`, correlationId),
        );
    }

    const rawBody = request.rawBodyBuffer ?? Buffer.from(JSON.stringify(request.body ?? {}), "utf8");
    const headers = normalizeHeaders(request.headers);

    let parsed;
    try {
      parsed = await adapter.parseWebhook(rawBody, headers);
    } catch {
      return reply
        .code(400)
        .send(createErrorEnvelope("INVALID_PAYLOAD", "Unable to parse provider webhook payload.", correlationId));
    }

    if (!parsed.accountIdentifier) {
      return reply
        .code(400)
        .send(
          createErrorEnvelope(
            "MISSING_ACCOUNT_IDENTIFIER",
            "Webhook payload did not contain an identifiable account_identifier.",
            correlationId,
          ),
        );
    }

    try {
      const resolved = await resolveWebhookConnectionLookup(
        options.pool,
        provider,
        parsed.accountIdentifier,
        { enforceAppRole: options.enforceAppRole },
      );

      if (!resolved) {
        return reply
          .code(404)
          .send(
            createErrorEnvelope(
              "CONNECTION_NOT_FOUND",
              `No connection registered for ${provider}:${parsed.accountIdentifier}.`,
              correlationId,
            ),
          );
      }

      const masterKey = options.masterEncryptionKey ?? process.env.MASTER_ENCRYPTION_KEY;
      if (!masterKey) {
        logger.error("MASTER_ENCRYPTION_KEY missing during webhook verification", {
          correlation_id: correlationId,
        });
        return reply
          .code(503)
          .send(
            createErrorEnvelope("SERVICE_MISCONFIGURED", "Encryption key unavailable.", correlationId),
          );
      }

      const txResult = await withTenantTransaction(
        options.pool,
        resolved.tenant_id,
        async (client) => {
          const creds = await getConnectionCredentials(
            client,
            resolved.tenant_id,
            resolved.connection_id,
          );
          if (!creds?.encrypted_webhook_secret) {
            return { ok: false as const, reason: "MISSING_WEBHOOK_SECRET" as const };
          }

          const webhookSecret = decryptSecret(
            creds.encrypted_webhook_secret,
            masterKey,
            creds.encryption_key_version,
            resolved.connection_id,
          );

          const signatureValid = await adapter.verifyWebhook(rawBody, headers, webhookSecret);
          if (!signatureValid) {
            return { ok: false as const, reason: "INVALID_SIGNATURE" as const };
          }

          const fingerprint = computeIdempotencyFingerprint(provider, rawBody);
          const inserted = await insertProviderEventIdempotent(client, {
            tenantId: resolved.tenant_id,
            connectionId: resolved.connection_id,
            provider,
            providerEventId: parsed.providerEventId ?? null,
            idempotencyFingerprint: fingerprint,
            rawPayload: parsed.payload,
            headers,
            signatureStatus: "valid",
            schemaVersion: "2.0",
          });

          return {
            ok: true as const,
            duplicate: !inserted.inserted,
            eventId: inserted.eventId,
          };
        },
        { enforceAppRole: options.enforceAppRole },
      );

      if (!txResult.ok) {
        logger.warn("Inbound webhook rejected due to cryptographic verification failure", {
          correlation_id: correlationId,
          tenant_id: resolved.tenant_id,
          provider,
          reason: txResult.reason,
        });
        return reply
          .code(401)
          .send(
            createErrorEnvelope(
              "INVALID_SIGNATURE",
              "The webhook cryptographic signature did not match the computed digest.",
              correlationId,
            ),
          );
      }

      if (txResult.duplicate || !txResult.eventId) {
        logger.info("Duplicate webhook suppressed at Layer-1 ingestion", {
          correlation_id: correlationId,
          tenant_id: resolved.tenant_id,
          provider,
        });
        return reply.code(200).send({
          accepted: true,
          duplicate: true,
          correlation_id: correlationId,
        });
      }

      await options.queue.enqueue(queueName, resolved.tenant_id, {
        job_type: "ingest_provider_event",
        tenant_id: resolved.tenant_id,
        provider_event_id: txResult.eventId,
        correlation_id: correlationId,
      });

      return reply.code(200).send({
        accepted: true,
        duplicate: false,
        event_id: txResult.eventId,
        correlation_id: correlationId,
      });
    } catch (error) {
      logger.error("Webhook ingestion storage/queue error", {
        correlation_id: correlationId,
        provider,
        error,
      });
      return reply
        .code(503)
        .send(
          createErrorEnvelope(
            "INGESTION_UNAVAILABLE",
            "Temporary storage or queue failure; please retry.",
            correlationId,
          ),
        );
    }
  });
};
