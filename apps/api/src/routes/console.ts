import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { generateTenantApiKey } from "@connector-platform/auth";
import { computeIdempotencyFingerprint } from "@connector-platform/connector-core";
import {
  CreateApiKeyRequestSchema,
  ManualCaptureRequestSchema,
  createErrorEnvelope,
} from "@connector-platform/contracts";
import {
  createContact,
  createTenantApiKeyRecord,
  createWebhookDelivery,
  findActiveSubscriptionsForEvent,
  findVerifiedContact,
  getDeadLetterJobById,
  getEventPairById,
  getTenantMetricsSummary,
  insertAuditLog,
  insertCanonicalEvent,
  insertProviderEventIdempotent,
  listAuditLogs,
  listEventsForExplorer,
  listTenantApiKeys,
  markDeadLetterJobStatus,
  markProviderEventStatus,
  revokeTenantApiKey,
  updateConnectionStatus,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import {
  generateCorrelationId,
  getProcessMemorySnapshot,
} from "@connector-platform/observability";
import { DEFAULT_QUEUE_NAME, type QueueClient } from "@connector-platform/queue";

export interface RegisterConsoleRoutesOptions {
  pool: Pool;
  queue: QueueClient;
  queueName?: string;
  enforceAppRole?: boolean;
}

/**
 * Backend APIs supporting all 9 Connector Console screens & Semi-Manual Ingestion (`MANUAL_CAPTURE`, OQ-13).
 */
export function registerConsoleRoutes(
  fastify: FastifyInstance,
  options: RegisterConsoleRoutesOptions,
): void {
  const queueName = options.queueName ?? DEFAULT_QUEUE_NAME;

  // Screen 1: Dashboard Metrics
  fastify.get("/v1/metrics", async (request, reply) => {
    const { tenantId } = request.tenantAuth!;
    const summary = await withTenantTransaction(
      options.pool,
      tenantId,
      (client) => getTenantMetricsSummary(client, tenantId),
      { enforceAppRole: options.enforceAppRole },
    );

    return reply.code(200).send({
      timestamp: new Date().toISOString(),
      ...summary,
      runtime: {
        service: "connector-server",
        uptime_seconds: Number(process.uptime().toFixed(2)),
        memory: getProcessMemorySnapshot(),
      },
    });
  });

  // Screen 2: Connections Disconnect
  fastify.post<{ Params: { id: string } }>(
    "/v1/connections/:id/disconnect",
    async (request, reply) => {
      const correlationId = generateCorrelationId("req");
      const { tenantId, apiKeyId } = request.tenantAuth!;
      const connectionId = request.params.id;

      await withTenantTransaction(
        options.pool,
        tenantId,
        async (client) => {
          await updateConnectionStatus(client, tenantId, connectionId, "disconnected");
          await insertAuditLog(client, {
            tenantId,
            actorType: "api_key",
            actorId: apiKeyId,
            action: "connection.disconnected",
            resourceType: "connection",
            resourceId: connectionId,
            correlationId,
            ipAddress: request.ip,
          });
        },
        { enforceAppRole: options.enforceAppRole },
      );

      return reply.code(200).send({
        id: connectionId,
        status: "disconnected",
      });
    },
  );

  // Screen 4: Event Explorer (Raw vs Canonical Side-by-Side)
  fastify.get<{ Querystring: { provider?: string; correlation_id?: string; limit?: string } }>(
    "/v1/events",
    async (request, reply) => {
      const { tenantId } = request.tenantAuth!;
      const limit = Math.min(100, Math.max(1, Number(request.query.limit ?? 50)));

      const rows = await withTenantTransaction(
        options.pool,
        tenantId,
        (client) =>
          listEventsForExplorer(client, tenantId, {
            provider: request.query.provider,
            correlationId: request.query.correlation_id,
            limit,
          }),
        { enforceAppRole: options.enforceAppRole },
      );

      return reply.code(200).send({ data: rows });
    },
  );

  fastify.get<{ Params: { id: string } }>("/v1/events/:id", async (request, reply) => {
    const correlationId = generateCorrelationId("req");
    const { tenantId } = request.tenantAuth!;
    const row = await withTenantTransaction(
      options.pool,
      tenantId,
      (client) => getEventPairById(client, tenantId, request.params.id),
      { enforceAppRole: options.enforceAppRole },
    );

    if (!row) {
      return reply
        .code(404)
        .send(createErrorEnvelope("EVENT_NOT_FOUND", "Event not found.", correlationId));
    }

    return reply.code(200).send(row);
  });

  // Screen 7: Audit Logs
  fastify.get<{ Querystring: { correlation_id?: string; action?: string; limit?: string } }>(
    "/v1/audit-logs",
    async (request, reply) => {
      const { tenantId } = request.tenantAuth!;
      const limit = Math.min(100, Math.max(1, Number(request.query.limit ?? 50)));

      const rows = await withTenantTransaction(
        options.pool,
        tenantId,
        (client) =>
          listAuditLogs(client, tenantId, {
            correlationId: request.query.correlation_id,
            action: request.query.action,
            limit,
          }),
        { enforceAppRole: options.enforceAppRole },
      );

      return reply.code(200).send({ data: rows });
    },
  );

  // Screen 8: DLQ Discard
  fastify.post<{ Params: { id: string } }>("/v1/dlq/:id/discard", async (request, reply) => {
    const correlationId = generateCorrelationId("dlq");
    const { tenantId, apiKeyId } = request.tenantAuth!;
    const dlqId = request.params.id;

    const found = await withTenantTransaction(
      options.pool,
      tenantId,
      async (client) => {
        const job = await getDeadLetterJobById(client, tenantId, dlqId);
        if (!job) return false;
        await markDeadLetterJobStatus(client, tenantId, dlqId, "discarded");
        await insertAuditLog(client, {
          tenantId,
          actorType: "api_key",
          actorId: apiKeyId,
          action: "dlq.discarded",
          resourceType: "dead_letter_job",
          resourceId: dlqId,
          changes: { previous_status: job.status, new_status: "discarded" },
          correlationId,
          parentCorrelationId: job.correlation_id,
          ipAddress: request.ip,
        });
        return true;
      },
      { enforceAppRole: options.enforceAppRole },
    );

    if (!found) {
      return reply
        .code(404)
        .send(createErrorEnvelope("DLQ_JOB_NOT_FOUND", "Dead letter job not found.", correlationId));
    }

    return reply.code(200).send({ dlq_id: dlqId, status: "discarded" });
  });

  // Screen 9: Developer Settings — Tenant API Key Management (Masked)
  fastify.get("/v1/api-keys", async (request, reply) => {
    const { tenantId } = request.tenantAuth!;
    const rows = await withTenantTransaction(
      options.pool,
      tenantId,
      (client) => listTenantApiKeys(client, tenantId),
      { enforceAppRole: options.enforceAppRole },
    );

    return reply.code(200).send({
      data: rows.map((k) => ({
        id: k.id,
        name: k.name,
        masked_key: `${k.key_prefix}••••••••`,
        scopes: k.scopes,
        status: k.status,
        last_used_at: k.last_used_at,
        expires_at: k.expires_at,
        revoked_at: k.revoked_at,
        created_at: k.created_at,
      })),
    });
  });

  fastify.post("/v1/api-keys", async (request, reply) => {
    const correlationId = generateCorrelationId("key");
    const parsed = CreateApiKeyRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Invalid API key creation payload.",
          correlationId,
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }

    const { tenantId, apiKeyId } = request.tenantAuth!;
    const generated = generateTenantApiKey();

    const created = await withTenantTransaction(
      options.pool,
      tenantId,
      async (client) => {
        const record = await createTenantApiKeyRecord(client, {
          tenantId,
          name: parsed.data.name,
          keyPrefix: generated.keyPrefix,
          keyHash: generated.keyHash,
          scopes: parsed.data.scopes,
          expiresAt: parsed.data.expires_at ? new Date(parsed.data.expires_at) : null,
        });

        await insertAuditLog(client, {
          tenantId,
          actorType: "api_key",
          actorId: apiKeyId,
          action: "api_key.created",
          resourceType: "tenant_api_key",
          resourceId: record.id,
          changes: { name: record.name, scopes: record.scopes },
          correlationId,
          ipAddress: request.ip,
        });

        return record;
      },
      { enforceAppRole: options.enforceAppRole },
    );

    return reply.code(201).send({
      id: created.id,
      name: created.name,
      api_key: generated.rawKey, // Returned ONCE upon creation
      masked_key: `${created.key_prefix}••••••••`,
      scopes: created.scopes,
      status: created.status,
      created_at: created.created_at,
    });
  });

  fastify.post<{ Params: { id: string } }>("/v1/api-keys/:id/revoke", async (request, reply) => {
    const correlationId = generateCorrelationId("key");
    const { tenantId, apiKeyId } = request.tenantAuth!;

    const revoked = await withTenantTransaction(
      options.pool,
      tenantId,
      async (client) => {
        const record = await revokeTenantApiKey(client, tenantId, request.params.id);
        if (record) {
          await insertAuditLog(client, {
            tenantId,
            actorType: "api_key",
            actorId: apiKeyId,
            action: "api_key.revoked",
            resourceType: "tenant_api_key",
            resourceId: record.id,
            correlationId,
            ipAddress: request.ip,
          });
        }
        return record;
      },
      { enforceAppRole: options.enforceAppRole },
    );

    if (!revoked) {
      return reply
        .code(404)
        .send(createErrorEnvelope("API_KEY_NOT_FOUND", "API key not found.", correlationId));
    }

    return reply.code(200).send({
      id: revoked.id,
      status: revoked.status,
      revoked_at: revoked.revoked_at,
    });
  });

  // Semi-Manual Ingestion (`MANUAL_CAPTURE`, DEC-012 & OQ-13)
  fastify.post("/v1/events/manual-capture", async (request, reply) => {
    const correlationId = generateCorrelationId("man");
    const parsed = ManualCaptureRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Invalid MANUAL_CAPTURE payload. Review & Confirm fields (captured_by, captured_at, confirmed_at) are mandatory.",
          correlationId,
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }

    const { tenantId, apiKeyId } = request.tenantAuth!;
    const data = parsed.data;
    const captureId = randomUUID();
    const rawPayload: Record<string, unknown> = {
      source_type: "MANUAL_CAPTURE",
      capture_id: captureId,
      captured_by: data.captured_by,
      captured_at: data.captured_at,
      confirmed_at: data.confirmed_at,
      source_channel_hint: data.source_channel_hint ?? "personal_offline",
      display_name: data.display_name,
      phone_number: data.phone_number ?? null,
      phone_verified: data.phone_verified,
      email: data.email ?? null,
      email_verified: data.email_verified,
      interested_product: data.interested_product ?? null,
      notes: data.notes ?? null,
    };

    const fingerprint = computeIdempotencyFingerprint(
      "manual",
      Buffer.from(JSON.stringify(rawPayload), "utf8"),
    );

    const txResult = await withTenantTransaction(
      options.pool,
      tenantId,
      async (client) => {
        // 1. Persist immutable provider_events with provider='manual', signature_status='skipped'
        const peRes = await insertProviderEventIdempotent(client, {
          tenantId,
          connectionId: null,
          provider: "manual",
          providerEventId: captureId,
          idempotencyFingerprint: fingerprint,
          rawPayload,
          headers: { "x-source-type": "MANUAL_CAPTURE" },
          signatureStatus: "skipped",
          schemaVersion: "2.0",
        });

        // 2. Anti-False-Merge Contact Resolution: ONLY match existing contact if phone/email is explicitly verified!
        const verifiedPhone = data.phone_verified ? data.phone_number : null;
        const verifiedEmail = data.email_verified ? data.email : null;
        const existingContact = await findVerifiedContact(client, tenantId, {
          phone: verifiedPhone,
          email: verifiedEmail,
        });

        const contact =
          existingContact ??
          (await createContact(client, {
            tenantId,
            displayName: data.display_name,
            primaryPhone: verifiedPhone ?? null,
            primaryEmail: verifiedEmail ?? null,
            verifiedAttributes: {
              source_type: "MANUAL_CAPTURE",
              captured_by: data.captured_by,
              confirmed_at: data.confirmed_at,
              ...(verifiedPhone ? { phone_verified: true } : {}),
              ...(verifiedEmail ? { email_verified: true } : {}),
            },
          }));

        // 3. Emit Canonical Event (schema_version: "2.0", source_type: "MANUAL_CAPTURE")
        const canonicalPayload = {
          event_id: randomUUID(),
          event_type: "lead.created",
          schema_version: "2.0",
          timestamp: data.confirmed_at,
          correlation_id: correlationId,
          source_type: "MANUAL_CAPTURE",
          manual_capture: {
            source_type: "MANUAL_CAPTURE",
            captured_by: data.captured_by,
            captured_at: data.captured_at,
            confirmed_at: data.confirmed_at,
            ...(data.source_channel_hint ? { source_channel_hint: data.source_channel_hint } : {}),
          },
          data: {
            provider: "manual",
            lead_id: captureId,
            contact_id: contact.id,
            submitted_at: data.captured_at,
            lead_data: {
              full_name: data.display_name,
              phone_number: data.phone_number ?? null,
              email: data.email ?? null,
              interested_product: data.interested_product ?? null,
              notes: data.notes ?? null,
            },
          },
        };

        const canonicalEvent = await insertCanonicalEvent(client, {
          id: canonicalPayload.event_id,
          tenantId,
          eventType: "lead.created",
          correlationId,
          providerEventId: peRes.eventId,
          payload: canonicalPayload,
          schemaVersion: "2.0",
        });

        if (peRes.eventId) {
          await markProviderEventStatus(client, tenantId, peRes.eventId, "processed");
        }

        // 4. Transactional Outbox deliveries
        const subs = await findActiveSubscriptionsForEvent(client, tenantId, "lead.created");
        const deliveryIds: string[] = [];
        for (const sub of subs) {
          const delivery = await createWebhookDelivery(client, {
            tenantId,
            subscriptionId: sub.id,
            canonicalEventId: canonicalEvent.id,
          });
          deliveryIds.push(delivery.id);
        }

        // 5. Audit log
        await insertAuditLog(client, {
          tenantId,
          actorType: "api_key",
          actorId: apiKeyId,
          action: "event.manual_captured",
          resourceType: "canonical_event",
          resourceId: canonicalEvent.id,
          changes: {
            source_type: "MANUAL_CAPTURE",
            captured_by: data.captured_by,
            confirmed_at: data.confirmed_at,
            contact_id: contact.id,
            merged_contact: existingContact !== null,
          },
          correlationId,
          ipAddress: request.ip,
        });

        return {
          providerEventId: peRes.eventId,
          canonicalEventId: canonicalEvent.id,
          contactId: contact.id,
          mergedContact: existingContact !== null,
          deliveryIds,
        };
      },
      { enforceAppRole: options.enforceAppRole },
    );

    for (const deliveryId of txResult.deliveryIds) {
      await options.queue.enqueue(queueName, tenantId, {
        job_type: "dispatch_delivery",
        tenant_id: tenantId,
        delivery_id: deliveryId,
        correlation_id: correlationId,
      });
    }

    return reply.code(201).send({
      source_type: "MANUAL_CAPTURE",
      correlation_id: correlationId,
      provider_event_id: txResult.providerEventId,
      canonical_event_id: txResult.canonicalEventId,
      contact_id: txResult.contactId,
      merged_contact: txResult.mergedContact,
      captured_by: data.captured_by,
      captured_at: data.captured_at,
      confirmed_at: data.confirmed_at,
    });
  });
}
