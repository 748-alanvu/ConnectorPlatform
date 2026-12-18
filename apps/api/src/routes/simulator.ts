import type { FastifyInstance } from "fastify";
import type { BusinessProvider } from "@connector-platform/connector-core";
import {
  SimulatorDispatchRequestSchema,
  createErrorEnvelope,
} from "@connector-platform/contracts";
import { decryptSecret } from "@connector-platform/credentials";
import {
  getConnectionById,
  getConnectionCredentials,
  insertAuditLog,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import { generateCorrelationId } from "@connector-platform/observability";
import {
  dispatchSimulatedBatch,
  generateSignedWebhookBatch,
  type SimulatedWebhookEvent,
} from "@connector-platform/simulator";

export interface RegisterSimulatorRouteOptions {
  pool: Pool;
  masterEncryptionKey: string;
  enforceAppRole?: boolean;
}

/**
 * Registers `POST /v1/simulator/webhook-dispatch` (Spec Section 11 Screen 6 — Webhook Tester).
 * Decrypts tenant connection's `webhook_secret` inside tenant RLS transaction, signs synthetic
 * provider payloads (valid or tampered), and dispatches directly through the in-process
 * Webhook Gateway (`/webhooks/:provider`) without ever exposing plaintext secrets.
 */
export function registerSimulatorRoutes(
  fastify: FastifyInstance,
  options: RegisterSimulatorRouteOptions,
): void {
  fastify.post("/v1/simulator/webhook-dispatch", async (request, reply) => {
    const correlationId = generateCorrelationId("sim");
    const parsed = SimulatorDispatchRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Invalid simulator dispatch payload.",
          correlationId,
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }

    const { tenantId, apiKeyId } = request.tenantAuth!;
    const input = parsed.data;

    const loaded = await withTenantTransaction(
      options.pool,
      tenantId,
      async (client) => {
        const connection = await getConnectionById(client, tenantId, input.connection_id);
        if (!connection) {
          return { kind: "not_found" as const };
        }
        const creds = await getConnectionCredentials(client, tenantId, connection.id);
        if (!creds?.encrypted_webhook_secret) {
          return { kind: "missing_secret" as const };
        }

        const webhookSecret = decryptSecret(
          creds.encrypted_webhook_secret,
          options.masterEncryptionKey,
          creds.encryption_key_version,
          connection.id,
        );

        return {
          kind: "ok" as const,
          connection,
          webhookSecret,
        };
      },
      { enforceAppRole: options.enforceAppRole },
    );

    if (loaded.kind === "not_found") {
      return reply
        .code(404)
        .send(createErrorEnvelope("CONNECTION_NOT_FOUND", "Connection not found.", correlationId));
    }

    if (loaded.kind === "missing_secret") {
      return reply.code(422).send(
        createErrorEnvelope(
          "MISSING_WEBHOOK_SECRET",
          "Connection does not have a configured webhook_secret.",
          correlationId,
        ),
      );
    }

    const provider = loaded.connection.provider as BusinessProvider;
    const events = generateSignedWebhookBatch({
      provider,
      accountIdentifier: loaded.connection.account_identifier,
      secret: loaded.webhookSecret,
      eventKind: input.event_kind,
      count: input.count,
      signatureMode: input.signature_mode,
      invalidRatio: input.invalid_ratio,
      appId: input.app_id ?? (loaded.connection.metadata.app_id as string | undefined),
      overrides: input.overrides
        ? {
            senderId: input.overrides.sender_id,
            displayName: input.overrides.display_name,
            text: input.overrides.text,
            imageUrl: input.overrides.image_url,
            phoneNumber: input.overrides.phone_number,
            email: input.overrides.email,
            formId: input.overrides.form_id,
            numRetry: input.overrides.num_retry,
          }
        : undefined,
    });

    // Dispatch in-process directly to Webhook Gateway (zero loopback overhead on 1 GB VM)
    const summary = await dispatchSimulatedBatch(events, async (ev: SimulatedWebhookEvent) => {
      const res = await fastify.inject({
        method: "POST",
        url: `/webhooks/${ev.provider}`,
        headers: ev.headers,
        payload: ev.rawBody,
      });
      let body: Record<string, unknown> | string = res.body;
      try {
        body = res.json() as Record<string, unknown>;
      } catch {
        // leave as string
      }
      return { statusCode: res.statusCode, body };
    });

    await withTenantTransaction(
      options.pool,
      tenantId,
      (client) =>
        insertAuditLog(client, {
          tenantId,
          actorType: "api_key",
          actorId: apiKeyId,
          action: "simulator.webhook_dispatched",
          resourceType: "connection",
          resourceId: loaded.connection.id,
          changes: {
            provider,
            total: summary.total,
            accepted: summary.accepted,
            rejected: summary.rejected,
            duplicates: summary.duplicates,
          },
          correlationId,
          ipAddress: request.ip,
        }),
      { enforceAppRole: options.enforceAppRole },
    );

    return reply.code(200).send({
      correlation_id: correlationId,
      connection_id: loaded.connection.id,
      provider,
      total: summary.total,
      accepted: summary.accepted,
      rejected: summary.rejected,
      duplicates: summary.duplicates,
      errors: summary.errors,
      latency_ms_p95: summary.latency_ms_p95,
      results: summary.results,
    });
  });
}
