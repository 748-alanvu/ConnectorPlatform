import {
  CanonicalEventEnvelopeSchema,
  type CanonicalEventEnvelope,
} from "@connector-platform/canonical-events";
import type { AdapterRegistry, ProviderEventRecord } from "@connector-platform/connector-core";
import {
  createWebhookDelivery,
  findActiveSubscriptionsForEvent,
  getProviderEventById,
  insertAttachments,
  insertCanonicalEvent,
  insertDeadLetterJob,
  insertLeadIdempotent,
  insertMessageIdempotent,
  markProviderEventStatus,
  upsertConversation,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import { createLogger, type StructuredLogger } from "@connector-platform/observability";
import { DEFAULT_QUEUE_NAME, type QueueClient } from "@connector-platform/queue";
import { resolveContactAntiFalseMerge } from "./contact-resolver.js";

export interface EventProcessorDependencies {
  pool: Pool;
  queue: QueueClient;
  adapters: AdapterRegistry;
  queueName?: string;
  enforceAppRole?: boolean;
  logger?: StructuredLogger;
}

export interface ProcessProviderEventResult {
  status: "processed" | "duplicate" | "dead_lettered" | "not_found";
  canonicalEventId?: string;
  enqueuedDeliveries: number;
}

/**
 * Processes an ingested `provider_events` record inside an explicit tenant transaction:
 * Normalize -> Validate Zod -> Anti-False-Merge Contact -> Layer-2 Dedup Upsert ->
 * Canonical Event + Outbox `webhook_deliveries` -> Enqueue Dispatch Jobs.
 */
export async function processProviderEventJob(
  deps: EventProcessorDependencies,
  job: {
    tenantId: string;
    providerEventId: string;
    correlationId: string;
    retryCount: number;
  },
): Promise<ProcessProviderEventResult> {
  const logger = deps.logger ?? createLogger({ service: "connector-worker" });
  const queueName = deps.queueName ?? DEFAULT_QUEUE_NAME;

  const txOutcome = await withTenantTransaction(
    deps.pool,
    job.tenantId,
    async (client) => {
      const rawRow = await getProviderEventById(client, job.tenantId, job.providerEventId);
      if (!rawRow) {
        return { status: "not_found" as const, deliveryIds: [] as string[] };
      }

      if (rawRow.status === "processed") {
        return { status: "duplicate" as const, deliveryIds: [] as string[] };
      }

      const adapter = deps.adapters.get(rawRow.provider);
      if (!adapter) {
        await markProviderEventStatus(client, job.tenantId, rawRow.id, "failed");
        await insertDeadLetterJob(client, {
          tenantId: job.tenantId,
          queueName,
          payload: {
            job_type: "ingest_provider_event",
            provider_event_id: rawRow.id,
            provider: rawRow.provider,
          },
          errorReason: `No ConnectorAdapter registered for provider '${rawRow.provider}'.`,
          retryCount: job.retryCount,
          correlationId: job.correlationId,
        });
        return { status: "dead_lettered" as const, deliveryIds: [] as string[] };
      }

      let envelope: CanonicalEventEnvelope;
      try {
        const normalized = await adapter.normalizeEvent(rawRow as unknown as ProviderEventRecord);
        envelope = CanonicalEventEnvelopeSchema.parse({
          ...normalized,
          correlation_id: normalized.correlation_id || job.correlationId,
        });
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        await markProviderEventStatus(client, job.tenantId, rawRow.id, "failed");
        await insertDeadLetterJob(client, {
          tenantId: job.tenantId,
          queueName,
          payload: {
            job_type: "ingest_provider_event",
            provider_event_id: rawRow.id,
            provider: rawRow.provider,
          },
          errorReason: `Normalization/Schema validation failed: ${err.message}`,
          stackTrace: err.stack ?? null,
          retryCount: job.retryCount,
          correlationId: job.correlationId,
        });
        return { status: "dead_lettered" as const, deliveryIds: [] as string[] };
      }

      // Layer-2 Canonical Persistence + Anti-False-Merge Contact Resolution
      let isDuplicateCanonical = false;
      const data = envelope.data;

      if (envelope.event_type === "message.received" && rawRow.connection_id) {
        const channelIdentityData = (data.channel_identity ?? {}) as Record<string, unknown>;
        const messageData = (data.message ?? {}) as Record<string, unknown>;
        const providerUserId = String(channelIdentityData.provider_user_id ?? "unknown_user");
        const displayName =
          typeof channelIdentityData.display_name === "string"
            ? channelIdentityData.display_name
            : null;
        const verifiedPhone =
          typeof channelIdentityData.verified_phone === "string"
            ? channelIdentityData.verified_phone
            : null;
        const verifiedEmail =
          typeof channelIdentityData.verified_email === "string"
            ? channelIdentityData.verified_email
            : null;

        const resolvedContact = await resolveContactAntiFalseMerge(client, {
          tenantId: job.tenantId,
          connectionId: rawRow.connection_id,
          providerUserId,
          displayName,
          verifiedPhone,
          verifiedEmail,
        });

        const providerConvId = String(data.provider_conversation_id ?? providerUserId);
        const sentAt = new Date(envelope.timestamp);
        const conversation = await upsertConversation(client, {
          tenantId: job.tenantId,
          connectionId: rawRow.connection_id,
          channelIdentityId: resolvedContact.channelIdentity.id,
          providerConversationId: providerConvId,
          lastMessageAt: sentAt,
        });

        const msgResult = await insertMessageIdempotent(client, {
          tenantId: job.tenantId,
          conversationId: conversation.id,
          senderType:
            messageData.sender_type === "business" || messageData.sender_type === "system"
              ? messageData.sender_type
              : "contact",
          providerMessageId:
            typeof messageData.provider_message_id === "string"
              ? messageData.provider_message_id
              : null,
          direction: messageData.direction === "outbound" ? "outbound" : "inbound",
          contentText: typeof messageData.text === "string" ? messageData.text : null,
          payload: messageData,
          sentAt,
        });

        if (!msgResult.inserted || !msgResult.message) {
          isDuplicateCanonical = true;
        } else {
          // Attach canonical IDs back into outbound envelope payload
          data.conversation_id = conversation.id;
          data.contact_id = resolvedContact.contactId;

          const attachments = Array.isArray(messageData.attachments)
            ? (messageData.attachments as Array<{
                type: string;
                url: string;
                mime_type?: string;
                size_bytes?: number;
              }>)
            : [];
          if (attachments.length > 0) {
            await insertAttachments(client, job.tenantId, msgResult.message.id, attachments);
          }
        }
      } else if (envelope.event_type === "lead.created" && rawRow.connection_id) {
        const leadData = (data.lead_data ?? {}) as Record<string, unknown>;
        const providerLeadId = String(data.lead_id ?? envelope.event_id);
        const submittedAt = new Date(
          typeof data.submitted_at === "string" ? data.submitted_at : envelope.timestamp,
        );

        let channelIdentityId: string | null = null;
        if (typeof data.provider_user_id === "string") {
          const resolvedContact = await resolveContactAntiFalseMerge(client, {
            tenantId: job.tenantId,
            connectionId: rawRow.connection_id,
            providerUserId: data.provider_user_id,
            displayName: typeof leadData.full_name === "string" ? leadData.full_name : null,
            verifiedPhone:
              leadData.phone_verified === true && typeof leadData.phone_number === "string"
                ? leadData.phone_number
                : null,
            verifiedEmail:
              leadData.email_verified === true && typeof leadData.email === "string"
                ? leadData.email
                : null,
          });
          channelIdentityId = resolvedContact.channelIdentity.id;
        }

        const leadResult = await insertLeadIdempotent(client, {
          tenantId: job.tenantId,
          connectionId: rawRow.connection_id,
          channelIdentityId,
          formId: typeof data.form_id === "string" ? data.form_id : null,
          providerLeadId,
          leadData,
          submittedAt,
        });

        if (!leadResult.inserted) {
          isDuplicateCanonical = true;
        }
      } else if (envelope.event_type === "contact.updated" && rawRow.connection_id) {
        const channelIdentityData = (data.channel_identity ?? {}) as Record<string, unknown>;
        if (typeof channelIdentityData.provider_user_id === "string") {
          const resolvedContact = await resolveContactAntiFalseMerge(client, {
            tenantId: job.tenantId,
            connectionId: rawRow.connection_id,
            providerUserId: channelIdentityData.provider_user_id,
            displayName:
              typeof channelIdentityData.display_name === "string"
                ? channelIdentityData.display_name
                : null,
            profileData: {
              ...(typeof data.followed === "boolean" ? { followed: data.followed } : {}),
            },
          });
          data.contact_id = resolvedContact.contactId;
        }
      }

      if (isDuplicateCanonical) {
        await markProviderEventStatus(client, job.tenantId, rawRow.id, "processed");
        return { status: "duplicate" as const, deliveryIds: [] as string[] };
      }

      const canonicalEvent = await insertCanonicalEvent(client, {
        id: envelope.event_id,
        tenantId: job.tenantId,
        eventType: envelope.event_type,
        correlationId: envelope.correlation_id,
        parentCorrelationId: envelope.parent_correlation_id ?? null,
        providerEventId: rawRow.id,
        payload: envelope as unknown as Record<string, unknown>,
        schemaVersion: envelope.schema_version,
      });

      await markProviderEventStatus(client, job.tenantId, rawRow.id, "processed");

      // Transactional Outbox: enqueue deliveries for all matching active subscriptions
      const subscriptions = await findActiveSubscriptionsForEvent(
        client,
        job.tenantId,
        envelope.event_type,
      );
      const deliveryIds: string[] = [];
      for (const sub of subscriptions) {
        const delivery = await createWebhookDelivery(client, {
          tenantId: job.tenantId,
          subscriptionId: sub.id,
          canonicalEventId: canonicalEvent.id,
          maxAttempts: 5,
        });
        deliveryIds.push(delivery.id);
      }

      return {
        status: "processed" as const,
        canonicalEventId: canonicalEvent.id,
        deliveryIds,
        correlationId: envelope.correlation_id,
      };
    },
    { enforceAppRole: deps.enforceAppRole },
  );

  if (txOutcome.status !== "processed") {
    logger.info("Provider event job completed without outbox dispatch", {
      tenant_id: job.tenantId,
      correlation_id: job.correlationId,
      status: txOutcome.status,
    });
    return {
      status: txOutcome.status,
      enqueuedDeliveries: 0,
    };
  }

  for (const deliveryId of txOutcome.deliveryIds) {
    await deps.queue.enqueue(queueName, job.tenantId, {
      job_type: "dispatch_delivery",
      tenant_id: job.tenantId,
      delivery_id: deliveryId,
      correlation_id: txOutcome.correlationId,
    });
  }

  return {
    status: "processed",
    canonicalEventId: txOutcome.canonicalEventId,
    enqueuedDeliveries: txOutcome.deliveryIds.length,
  };
}
