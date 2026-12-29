import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type { ImplementationMode } from "@connector-platform/connector-core";
import { getFacebookCapabilities } from "@connector-platform/connector-facebook";
import { getTikTokCapabilities } from "@connector-platform/connector-tiktok";
import {
  ZaloOAuthClient,
  getZaloCapabilities,
} from "@connector-platform/connector-zalo-oa";
import {
  CreateConnectionRequestSchema,
  CreateOutboundMessageRequestSchema,
  CreateWebhookSubscriptionRequestSchema,
  CursorPaginationQuerySchema,
  ReconnectConnectionRequestSchema,
  ZaloOAuthCallbackRequestSchema,
  createErrorEnvelope,
} from "@connector-platform/contracts";
import { DEFAULT_KEY_VERSION, encryptSecret } from "@connector-platform/credentials";
import {
  acquireConnectionTokenLock,
  createConnectionWithCredentials,
  createOutboundCommandIdempotent,
  createWebhookDelivery,
  createWebhookSubscription,
  getConnectionById,
  getDeadLetterJobById,
  getOutboundCommandById,
  insertAuditLog,
  listConnections,
  listContactsWithIdentities,
  listConversationMessages,
  listDeadLetterJobs,
  listWebhookSubscriptions,
  markDeadLetterJobStatus,
  updateConnectionCredentials,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import { generateCorrelationId } from "@connector-platform/observability";
import { DEFAULT_QUEUE_NAME, type QueueClient } from "@connector-platform/queue";
import { createApiKeyAuthHook } from "../middleware/api-key-auth.js";
import {
  createTenantRateLimitHook,
  type InMemoryRateLimiter,
} from "../plugins/rate-limiter.js";
import { registerConsoleRoutes } from "./console.js";
import { registerInventoryRoutes } from "./inventory.js";
import { registerSimulatorRoutes } from "./simulator.js";

export interface V1RoutesOptions {
  pool: Pool;
  queue: QueueClient;
  masterEncryptionKey: string;
  encryptionKeyVersion?: string;
  queueName?: string;
  enforceAppRole?: boolean;
  tenantRateLimiter?: InMemoryRateLimiter;
}

function getEnvMode(envKey: string, fallback: ImplementationMode): ImplementationMode {
  const val = process.env[envKey];
  if (val === "REAL_PROVIDER" || val === "SIMULATED" || val === "PENDING_PERMISSION") {
    return val;
  }
  return fallback;
}

export const v1ApiPlugin: FastifyPluginAsync<V1RoutesOptions> = async (
  fastify: FastifyInstance,
  options: V1RoutesOptions,
) => {
  const keyVersion = options.encryptionKeyVersion ?? process.env.ENCRYPTION_KEY_VERSION ?? DEFAULT_KEY_VERSION;
  const queueName = options.queueName ?? DEFAULT_QUEUE_NAME;
  const authHook = createApiKeyAuthHook({
    pool: options.pool,
    enforceAppRole: options.enforceAppRole,
  });

  fastify.addHook("preHandler", authHook);
  if (options.tenantRateLimiter) {
    fastify.addHook("preHandler", createTenantRateLimitHook(options.tenantRateLimiter));
  }

  // ---------------------------------------------------------------------------
  // 8.1 Connections API
  // ---------------------------------------------------------------------------
  fastify.post("/v1/connections", async (request, reply) => {
    const correlationId = generateCorrelationId("req");
    const parsed = CreateConnectionRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Invalid connection creation payload.",
          correlationId,
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }

    const { tenantId, apiKeyId } = request.tenantAuth!;
    const connectionId = randomUUID();
    const { provider, account_identifier, metadata, credentials } = parsed.data;

    const encAccess = encryptSecret(
      credentials.access_token,
      options.masterEncryptionKey,
      keyVersion,
      connectionId,
    );
    const encRefresh = credentials.refresh_token
      ? encryptSecret(
          credentials.refresh_token,
          options.masterEncryptionKey,
          keyVersion,
          connectionId,
        ).ciphertext
      : null;
    const encWebhookSecret = credentials.webhook_secret
      ? encryptSecret(
          credentials.webhook_secret,
          options.masterEncryptionKey,
          keyVersion,
          connectionId,
        ).ciphertext
      : null;

    const created = await withTenantTransaction(
      options.pool,
      tenantId,
      async (client) => {
        const conn = await createConnectionWithCredentials(client, {
          id: connectionId,
          tenantId,
          provider,
          accountIdentifier: account_identifier,
          metadata,
          encryptedAccessToken: encAccess.ciphertext,
          encryptedRefreshToken: encRefresh,
          encryptedWebhookSecret: encWebhookSecret,
          tokenExpiresAt: credentials.token_expires_at
            ? new Date(credentials.token_expires_at)
            : null,
          encryptionKeyVersion: keyVersion,
        });

        await insertAuditLog(client, {
          tenantId,
          actorType: "api_key",
          actorId: apiKeyId,
          action: "connection.created",
          resourceType: "connection",
          resourceId: conn.id,
          changes: { provider, account_identifier },
          correlationId,
          ipAddress: request.ip,
        });

        return conn;
      },
      { enforceAppRole: options.enforceAppRole },
    );

    return reply.code(201).send({
      id: created.id,
      tenant_id: created.tenant_id,
      provider: created.provider,
      account_identifier: created.account_identifier,
      status: created.status,
      created_at: created.created_at,
    });
  });

  // Zalo OA OAuth v4 Authorization Code Exchange (SCN-01)
  fastify.post("/v1/connections/zalo/oauth-callback", async (request, reply) => {
    const correlationId = generateCorrelationId("oauth");
    const parsed = ZaloOAuthCallbackRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Invalid Zalo OAuth callback payload.",
          correlationId,
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }

    const { tenantId, apiKeyId } = request.tenantAuth!;
    const body = parsed.data;
    const zaloMode = getEnvMode("ZALO_IMPLEMENTATION_MODE", "SIMULATED");
    const secretKey = body.secret_key ?? process.env.ZALO_APP_SECRET_KEY ?? "sim_zalo_app_secret";

    const oauthClient = new ZaloOAuthClient({ implementationMode: zaloMode });
    const tokens = await oauthClient.exchangeAuthorizationCode({
      code: body.code,
      appId: body.app_id,
      secretKey,
      codeVerifier: body.code_verifier,
    });

    const connectionId = randomUUID();
    const tokenExpiresAt = new Date(Date.now() + tokens.expires_in * 1000);
    const encAccess = encryptSecret(
      tokens.access_token,
      options.masterEncryptionKey,
      keyVersion,
      connectionId,
    );
    const encRefresh = encryptSecret(
      tokens.refresh_token,
      options.masterEncryptionKey,
      keyVersion,
      connectionId,
    );
    const encWebhookSecret = encryptSecret(
      body.webhook_secret,
      options.masterEncryptionKey,
      keyVersion,
      connectionId,
    );

    const created = await withTenantTransaction(
      options.pool,
      tenantId,
      async (client) => {
        const conn = await createConnectionWithCredentials(client, {
          id: connectionId,
          tenantId,
          provider: "zalo",
          accountIdentifier: body.oa_id,
          metadata: {
            app_id: body.app_id,
            ...(body.oa_name ? { oa_name: body.oa_name } : {}),
            implementation_mode: zaloMode,
          },
          encryptedAccessToken: encAccess.ciphertext,
          encryptedRefreshToken: encRefresh.ciphertext,
          encryptedWebhookSecret: encWebhookSecret.ciphertext,
          tokenExpiresAt,
          encryptionKeyVersion: keyVersion,
        });

        await insertAuditLog(client, {
          tenantId,
          actorType: "api_key",
          actorId: apiKeyId,
          action: "connection.oauth_authorized",
          resourceType: "connection",
          resourceId: conn.id,
          changes: {
            provider: "zalo",
            oa_id: body.oa_id,
            implementation_mode: zaloMode,
            simulated: tokens.simulated ?? false,
          },
          correlationId,
          ipAddress: request.ip,
        });

        return conn;
      },
      { enforceAppRole: options.enforceAppRole },
    );

    return reply.code(201).send({
      id: created.id,
      tenant_id: created.tenant_id,
      provider: created.provider,
      account_identifier: created.account_identifier,
      status: created.status,
      implementation_mode: zaloMode,
      token_expires_at: tokenExpiresAt.toISOString(),
      created_at: created.created_at,
    });
  });

  fastify.get("/v1/connections", async (request, reply) => {
    const query = CursorPaginationQuerySchema.parse(request.query);
    const { tenantId } = request.tenantAuth!;

    const rows = await withTenantTransaction(
      options.pool,
      tenantId,
      (client) => listConnections(client, tenantId, { cursor: query.cursor, limit: query.limit }),
      { enforceAppRole: options.enforceAppRole },
    );

    const nextCursor = rows.length === query.limit ? (rows[rows.length - 1]?.id ?? null) : null;
    return reply.code(200).send({
      data: rows.map((r) => ({
        id: r.id,
        provider: r.provider,
        account_identifier: r.account_identifier,
        status: r.status,
        created_at: r.created_at,
      })),
      next_cursor: nextCursor,
    });
  });

  fastify.post<{ Params: { id: string } }>(
    "/v1/connections/:id/reconnect",
    async (request, reply) => {
      const correlationId = generateCorrelationId("req");
      const parsed = ReconnectConnectionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send(
          createErrorEnvelope(
            "VALIDATION_ERROR",
            "Invalid reconnect credentials payload.",
            correlationId,
            parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
          ),
        );
      }

      const { tenantId, apiKeyId } = request.tenantAuth!;
      const connectionId = request.params.id;
      const { credentials } = parsed.data;

      const encAccess = encryptSecret(
        credentials.access_token,
        options.masterEncryptionKey,
        keyVersion,
        connectionId,
      );
      const encRefresh = credentials.refresh_token
        ? encryptSecret(
            credentials.refresh_token,
            options.masterEncryptionKey,
            keyVersion,
            connectionId,
          ).ciphertext
        : null;
      const encWebhookSecret = credentials.webhook_secret
        ? encryptSecret(
            credentials.webhook_secret,
            options.masterEncryptionKey,
            keyVersion,
            connectionId,
          ).ciphertext
        : null;

      const updated = await withTenantTransaction(
        options.pool,
        tenantId,
        async (client) => {
          await acquireConnectionTokenLock(client, connectionId);
          const conn = await updateConnectionCredentials(client, {
            tenantId,
            connectionId,
            encryptedAccessToken: encAccess.ciphertext,
            encryptedRefreshToken: encRefresh,
            encryptedWebhookSecret: encWebhookSecret,
            tokenExpiresAt: credentials.token_expires_at
              ? new Date(credentials.token_expires_at)
              : null,
            encryptionKeyVersion: keyVersion,
          });
          if (conn) {
            await insertAuditLog(client, {
              tenantId,
              actorType: "api_key",
              actorId: apiKeyId,
              action: "connection.reconnected",
              resourceType: "connection",
              resourceId: conn.id,
              correlationId,
              ipAddress: request.ip,
            });
          }
          return conn;
        },
        { enforceAppRole: options.enforceAppRole },
      );

      if (!updated) {
        return reply
          .code(404)
          .send(createErrorEnvelope("CONNECTION_NOT_FOUND", "Connection not found.", correlationId));
      }

      return reply.code(200).send({
        id: updated.id,
        status: updated.status,
        updated_at: updated.updated_at,
      });
    },
  );

  fastify.get("/v1/providers/capabilities", async (_request, reply) => {
    const zalo = getZaloCapabilities(getEnvMode("ZALO_IMPLEMENTATION_MODE", "SIMULATED"));
    const fb = getFacebookCapabilities(getEnvMode("FACEBOOK_IMPLEMENTATION_MODE", "SIMULATED"));
    const tiktok = getTikTokCapabilities(getEnvMode("TIKTOK_IMPLEMENTATION_MODE", "SIMULATED"));

    return reply.code(200).send({
      providers: {
        zalo: {
          messaging: zalo.capabilities.inbound_message?.technicalState ?? "unknown",
          leads: zalo.capabilities.leads?.technicalState ?? "unsupported",
          implementation_mode: zalo.implementationMode,
        },
        facebook: {
          messaging: fb.capabilities.inbound_messenger?.technicalState ?? "requires_review",
          leads: fb.capabilities.lead_ads_ingest?.technicalState ?? "requires_review",
          implementation_mode: fb.implementationMode,
        },
        tiktok: {
          messaging: tiktok.capabilities.messaging?.technicalState ?? "unsupported",
          leads: tiktok.capabilities.lead_retrieval_polling?.technicalState ?? "supported",
          implementation_mode: tiktok.implementationMode,
        },
      },
    });
  });

  // ---------------------------------------------------------------------------
  // 8.2 Canonical Data API
  // ---------------------------------------------------------------------------
  fastify.get("/v1/contacts", async (request, reply) => {
    const query = CursorPaginationQuerySchema.parse(request.query);
    const { tenantId } = request.tenantAuth!;

    const contacts = await withTenantTransaction(
      options.pool,
      tenantId,
      (client) =>
        listContactsWithIdentities(client, tenantId, { cursor: query.cursor, limit: query.limit }),
      { enforceAppRole: options.enforceAppRole },
    );

    const nextCursor =
      contacts.length === query.limit ? (contacts[contacts.length - 1]?.id ?? null) : null;
    return reply.code(200).send({ data: contacts, next_cursor: nextCursor });
  });

  fastify.get<{ Params: { id: string } }>(
    "/v1/conversations/:id/messages",
    async (request, reply) => {
      const query = CursorPaginationQuerySchema.parse(request.query);
      const { tenantId } = request.tenantAuth!;

      const messages = await withTenantTransaction(
        options.pool,
        tenantId,
        (client) =>
          listConversationMessages(client, tenantId, request.params.id, {
            cursor: query.cursor,
            limit: query.limit,
          }),
        { enforceAppRole: options.enforceAppRole },
      );

      const nextCursor =
        messages.length === query.limit ? (messages[messages.length - 1]?.id ?? null) : null;
      return reply.code(200).send({
        data: messages.map((m) => ({
          id: m.id,
          conversation_id: m.conversation_id,
          direction: m.direction,
          sender_type: m.sender_type,
          content_text: m.content_text,
          sent_at: m.sent_at,
          attachments: m.attachments,
        })),
        next_cursor: nextCursor,
      });
    },
  );

  // ---------------------------------------------------------------------------
  // 8.3 Outbound Commands API (Mandatory Idempotency-Key -> 202 Accepted)
  // ---------------------------------------------------------------------------
  fastify.post("/v1/messages", async (request, reply) => {
    const correlationId = generateCorrelationId("cmd");
    const idempotencyKeyHeader = request.headers["idempotency-key"];
    const idempotencyKey =
      typeof idempotencyKeyHeader === "string" ? idempotencyKeyHeader.trim() : "";

    if (!idempotencyKey) {
      return reply
        .code(400)
        .send(
          createErrorEnvelope(
            "MISSING_IDEMPOTENCY_KEY",
            "Header 'Idempotency-Key' is required for POST /v1/messages.",
            correlationId,
          ),
        );
    }

    const parsed = CreateOutboundMessageRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Invalid outbound message payload.",
          correlationId,
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }

    const { tenantId } = request.tenantAuth!;
    const body = parsed.data;

    const txResult = await withTenantTransaction(
      options.pool,
      tenantId,
      async (client) => {
        const connection = await getConnectionById(client, tenantId, body.connection_id);
        if (!connection) {
          return { kind: "not_found" as const };
        }
        if (connection.status !== "active") {
          return { kind: "inactive" as const, status: connection.status };
        }

        const cmdResult = await createOutboundCommandIdempotent(client, {
          tenantId,
          connectionId: body.connection_id,
          idempotencyKey,
          commandType: body.message_type === "template" ? "send_template" : "send_message",
          payload: {
            recipient_id: body.recipient_id,
            message_type: body.message_type,
            content: body.content,
          },
        });

        return { kind: "ok" as const, ...cmdResult };
      },
      { enforceAppRole: options.enforceAppRole },
    );

    if (txResult.kind === "not_found") {
      return reply
        .code(404)
        .send(createErrorEnvelope("CONNECTION_NOT_FOUND", "Connection not found.", correlationId));
    }

    if (txResult.kind === "inactive") {
      return reply.code(409).send(
        createErrorEnvelope(
          "CONNECTION_NOT_ACTIVE",
          `Connection status is '${txResult.status}'. Reauthorization required before sending outbound messages.`,
          correlationId,
        ),
      );
    }

    if (txResult.created) {
      await options.queue.enqueue(queueName, tenantId, {
        job_type: "execute_outbound",
        tenant_id: tenantId,
        command_id: txResult.command.id,
        correlation_id: correlationId,
      });
    }

    return reply.code(202).send({
      command_id: txResult.command.id,
      idempotency_key: txResult.command.idempotency_key,
      status: txResult.command.status,
      created_at: txResult.command.created_at,
    });
  });

  fastify.get<{ Params: { id: string } }>(
    "/v1/outbound-commands/:id",
    async (request, reply) => {
      const correlationId = generateCorrelationId("req");
      const { tenantId } = request.tenantAuth!;

      const command = await withTenantTransaction(
        options.pool,
        tenantId,
        (client) => getOutboundCommandById(client, tenantId, request.params.id),
        { enforceAppRole: options.enforceAppRole },
      );

      if (!command) {
        return reply
          .code(404)
          .send(createErrorEnvelope("COMMAND_NOT_FOUND", "Outbound command not found.", correlationId));
      }

      return reply.code(200).send({
        id: command.id,
        status: command.status,
        provider_response: command.provider_response,
        updated_at: command.updated_at,
      });
    },
  );

  // ---------------------------------------------------------------------------
  // 8.4 Webhook Subscriptions API
  // ---------------------------------------------------------------------------
  fastify.post("/v1/webhook-subscriptions", async (request, reply) => {
    const correlationId = generateCorrelationId("req");
    const parsed = CreateWebhookSubscriptionRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Invalid webhook subscription payload.",
          correlationId,
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }

    const { tenantId, apiKeyId } = request.tenantAuth!;
    const subscriptionId = randomUUID();
    const rawSigningSecret = `whsec_${randomBytes(16).toString("hex")}`;
    const encrypted = encryptSecret(
      rawSigningSecret,
      options.masterEncryptionKey,
      keyVersion,
      subscriptionId,
    );

    const created = await withTenantTransaction(
      options.pool,
      tenantId,
      async (client) => {
        const sub = await createWebhookSubscription(client, {
          id: subscriptionId,
          tenantId,
          targetUrl: parsed.data.target_url,
          encryptedSigningSecret: encrypted.ciphertext,
          encryptionKeyVersion: keyVersion,
          subscribedEvents: parsed.data.subscribed_events,
        });

        await insertAuditLog(client, {
          tenantId,
          actorType: "api_key",
          actorId: apiKeyId,
          action: "webhook_subscription.created",
          resourceType: "webhook_subscription",
          resourceId: sub.id,
          changes: { target_url: sub.target_url, subscribed_events: sub.subscribed_events },
          correlationId,
          ipAddress: request.ip,
        });

        return sub;
      },
      { enforceAppRole: options.enforceAppRole },
    );

    return reply.code(201).send({
      id: created.id,
      target_url: created.target_url,
      signing_secret: rawSigningSecret, // Returned ONCE upon creation
      subscribed_events: created.subscribed_events,
      is_active: created.is_active,
    });
  });

  fastify.get("/v1/webhook-subscriptions", async (request, reply) => {
    const { tenantId } = request.tenantAuth!;
    const rows = await withTenantTransaction(
      options.pool,
      tenantId,
      (client) => listWebhookSubscriptions(client, tenantId),
      { enforceAppRole: options.enforceAppRole },
    );

    return reply.code(200).send({
      data: rows.map((s) => ({
        id: s.id,
        target_url: s.target_url,
        subscribed_events: s.subscribed_events,
        is_active: s.is_active,
        created_at: s.created_at,
      })),
    });
  });

  // ---------------------------------------------------------------------------
  // 9.3 DLQ Inspection & Safe Replay (with parent_correlation_id + audit_logs)
  // ---------------------------------------------------------------------------
  fastify.get<{ Querystring: { status?: string; limit?: string } }>(
    "/v1/dlq",
    async (request, reply) => {
      const { tenantId } = request.tenantAuth!;
      const limit = Math.min(100, Math.max(1, Number(request.query.limit ?? 50)));

      const jobs = await withTenantTransaction(
        options.pool,
        tenantId,
        (client) => listDeadLetterJobs(client, tenantId, { status: request.query.status, limit }),
        { enforceAppRole: options.enforceAppRole },
      );

      return reply.code(200).send({ data: jobs });
    },
  );

  fastify.post<{ Params: { id: string } }>("/v1/dlq/:id/replay", async (request, reply) => {
    const newCorrelationId = generateCorrelationId("rpl");
    const { tenantId, apiKeyId } = request.tenantAuth!;
    const dlqId = request.params.id;

    const replayPlan = await withTenantTransaction(
      options.pool,
      tenantId,
      async (client) => {
        const dlqJob = await getDeadLetterJobById(client, tenantId, dlqId);
        if (!dlqJob) {
          return null;
        }

        const parentCorrelationId = dlqJob.correlation_id ?? dlqJob.id;
        const payload = dlqJob.payload;

        let enqueuePayload: Record<string, unknown>;
        if (
          payload.job_type === "dispatch_delivery" &&
          typeof payload.subscription_id === "string" &&
          typeof payload.canonical_event_id === "string"
        ) {
          const newDelivery = await createWebhookDelivery(client, {
            tenantId,
            subscriptionId: payload.subscription_id,
            canonicalEventId: payload.canonical_event_id,
            maxAttempts: 5,
          });
          enqueuePayload = {
            job_type: "dispatch_delivery",
            tenant_id: tenantId,
            delivery_id: newDelivery.id,
            correlation_id: newCorrelationId,
            parent_correlation_id: parentCorrelationId,
          };
        } else if (
          payload.job_type === "ingest_provider_event" &&
          typeof payload.provider_event_id === "string"
        ) {
          enqueuePayload = {
            job_type: "ingest_provider_event",
            tenant_id: tenantId,
            provider_event_id: payload.provider_event_id,
            correlation_id: newCorrelationId,
          };
        } else {
          return { invalidPayload: true as const };
        }

        await markDeadLetterJobStatus(client, tenantId, dlqJob.id, "replayed");
        await insertAuditLog(client, {
          tenantId,
          actorType: "api_key",
          actorId: apiKeyId,
          action: "dlq.replayed",
          resourceType: "dead_letter_job",
          resourceId: dlqJob.id,
          changes: { previous_status: dlqJob.status, new_status: "replayed" },
          correlationId: newCorrelationId,
          parentCorrelationId,
          ipAddress: request.ip,
        });

        return {
          invalidPayload: false as const,
          dlqId: dlqJob.id,
          parentCorrelationId,
          enqueuePayload,
        };
      },
      { enforceAppRole: options.enforceAppRole },
    );

    if (!replayPlan) {
      return reply
        .code(404)
        .send(createErrorEnvelope("DLQ_JOB_NOT_FOUND", "Dead letter job not found.", newCorrelationId));
    }
    if (replayPlan.invalidPayload) {
      return reply
        .code(422)
        .send(
          createErrorEnvelope(
            "DLQ_UNREPLAYABLE",
            "Dead letter job payload cannot be safely replayed.",
            newCorrelationId,
          ),
        );
    }

    await options.queue.enqueue(queueName, tenantId, replayPlan.enqueuePayload);

    return reply.code(202).send({
      dlq_id: replayPlan.dlqId,
      status: "replayed",
      correlation_id: newCorrelationId,
      parent_correlation_id: replayPlan.parentCorrelationId,
    });
  });

  // ---------------------------------------------------------------------------
  // 11.6 Provider Simulator Webhook Dispatch (Webhook Tester Console API)
  // ---------------------------------------------------------------------------
  registerSimulatorRoutes(fastify, {
    pool: options.pool,
    masterEncryptionKey: options.masterEncryptionKey,
    enforceAppRole: options.enforceAppRole,
  });

  // ---------------------------------------------------------------------------
  // 11.1-11.9 Connector Console & MANUAL_CAPTURE APIs
  // ---------------------------------------------------------------------------
  registerConsoleRoutes(fastify, {
    pool: options.pool,
    queue: options.queue,
    queueName,
    enforceAppRole: options.enforceAppRole,
  });
};

  // ---------------------------------------------------------------------------
  // 12. Binh An Inventory Management APIs (/v1/inventory/*)
  // ---------------------------------------------------------------------------
  registerInventoryRoutes(fastify, {
    pool: options.pool,
    enforceAppRole: options.enforceAppRole,
  });
