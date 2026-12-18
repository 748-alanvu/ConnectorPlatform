import {
  computeIdempotencyFingerprint,
  type AdapterRegistry,
} from "@connector-platform/connector-core";
import { decryptSecret } from "@connector-platform/credentials";
import {
  getConnectionById,
  getConnectionCredentials,
  getSyncCursor,
  insertProviderEventIdempotent,
  updateConnectionStatus,
  upsertSyncCursor,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import {
  createLogger,
  generateCorrelationId,
  type StructuredLogger,
} from "@connector-platform/observability";
import { DEFAULT_QUEUE_NAME, type QueueClient } from "@connector-platform/queue";

export interface PollSyncRunnerDependencies {
  pool: Pool;
  queue: QueueClient;
  adapters: AdapterRegistry;
  masterEncryptionKey: string;
  queueName?: string;
  enforceAppRole?: boolean;
  logger?: StructuredLogger;
}

export interface PollSyncOutcome {
  status: "synced" | "skipped_inactive" | "unsupported" | "token_revoked";
  fetchedCount: number;
  enqueuedCount: number;
  duplicateCount: number;
  nextCursor: string | null;
}

function isTokenRevoked(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const errObj = error as { code?: unknown; statusCode?: unknown };
  return errObj.code === "TOKEN_REVOKED" || errObj.statusCode === 401;
}

/**
 * Hybrid Polling Sync Runner (Spec Section 6.1, 7.2 `sync_cursors`, Phase 6 TikTok):
 * Reads current cursor from `sync_cursors`, invokes `adapter.pollSync()`, deduplicates
 * every event against `provider_events` (including leads already received via Webhook!),
 * updates `sync_cursors`, and enqueues only new events for canonical processing.
 */
export async function runConnectionPollSync(
  deps: PollSyncRunnerDependencies,
  input: {
    tenantId: string;
    connectionId: string;
    syncType?: "leads" | "messages";
  },
): Promise<PollSyncOutcome> {
  const logger = deps.logger ?? createLogger({ service: "polling-runner" });
  const queueName = deps.queueName ?? DEFAULT_QUEUE_NAME;
  const syncType = input.syncType ?? "leads";
  const correlationId = generateCorrelationId("poll");

  const loaded = await withTenantTransaction(
    deps.pool,
    input.tenantId,
    async (client) => {
      const connection = await getConnectionById(client, input.tenantId, input.connectionId);
      if (!connection || connection.status !== "active") {
        return null;
      }
      const creds = await getConnectionCredentials(client, input.tenantId, connection.id);
      if (!creds) {
        return null;
      }
      const cursorRow = await getSyncCursor(client, input.tenantId, connection.id, syncType);
      return {
        connection,
        creds,
        cursor: cursorRow?.cursor_value ?? null,
      };
    },
    { enforceAppRole: deps.enforceAppRole },
  );

  if (!loaded) {
    return {
      status: "skipped_inactive",
      fetchedCount: 0,
      enqueuedCount: 0,
      duplicateCount: 0,
      nextCursor: null,
    };
  }

  const adapter = deps.adapters.get(loaded.connection.provider);
  if (!adapter || !adapter.pollSync) {
    return {
      status: "unsupported",
      fetchedCount: 0,
      enqueuedCount: 0,
      duplicateCount: 0,
      nextCursor: loaded.cursor,
    };
  }

  const accessToken = decryptSecret(
    loaded.creds.encrypted_access_token,
    deps.masterEncryptionKey,
    loaded.creds.encryption_key_version,
    loaded.connection.id,
  );
  const refreshToken = loaded.creds.encrypted_refresh_token
    ? decryptSecret(
        loaded.creds.encrypted_refresh_token,
        deps.masterEncryptionKey,
        loaded.creds.encryption_key_version,
        loaded.connection.id,
      )
    : undefined;

  let pollResult;
  try {
    pollResult = await adapter.pollSync(
      {
        accessToken,
        refreshToken,
        tokenExpiresAt: loaded.creds.token_expires_at ?? undefined,
      },
      loaded.cursor,
    );
  } catch (error) {
    if (isTokenRevoked(error)) {
      logger.warn("Polling sync token revoked; transitioning connection to reauthorization_required", {
        tenant_id: input.tenantId,
        connection_id: input.connectionId,
        correlation_id: correlationId,
      });
      await withTenantTransaction(
        deps.pool,
        input.tenantId,
        (client) =>
          updateConnectionStatus(
            client,
            input.tenantId,
            input.connectionId,
            "reauthorization_required",
          ),
        { enforceAppRole: deps.enforceAppRole },
      );
      return {
        status: "token_revoked",
        fetchedCount: 0,
        enqueuedCount: 0,
        duplicateCount: 0,
        nextCursor: loaded.cursor,
      };
    }
    throw error;
  }

  const insertedEventIds: string[] = [];
  let duplicateCount = 0;

  await withTenantTransaction(
    deps.pool,
    input.tenantId,
    async (client) => {
      for (const ev of pollResult.events) {
        const rawBuf = Buffer.from(JSON.stringify(ev.payload), "utf8");
        const fingerprint = computeIdempotencyFingerprint(loaded.connection.provider, rawBuf);
        const inserted = await insertProviderEventIdempotent(client, {
          tenantId: input.tenantId,
          connectionId: loaded.connection.id,
          provider: loaded.connection.provider,
          providerEventId: ev.providerEventId ?? null,
          idempotencyFingerprint: fingerprint,
          rawPayload: ev.payload,
          headers: { "x-ingestion-source": "polling" },
          signatureStatus: "skipped",
          schemaVersion: "2.0",
        });

        if (inserted.inserted && inserted.eventId) {
          insertedEventIds.push(inserted.eventId);
        } else {
          duplicateCount += 1;
        }
      }

      if (pollResult.nextCursor !== null) {
        await upsertSyncCursor(client, {
          tenantId: input.tenantId,
          connectionId: loaded.connection.id,
          syncType,
          cursorValue: pollResult.nextCursor,
        });
      }
    },
    { enforceAppRole: deps.enforceAppRole },
  );

  for (const eventId of insertedEventIds) {
    await deps.queue.enqueue(queueName, input.tenantId, {
      job_type: "ingest_provider_event",
      tenant_id: input.tenantId,
      provider_event_id: eventId,
      correlation_id: correlationId,
    });
  }

  return {
    status: "synced",
    fetchedCount: pollResult.events.length,
    enqueuedCount: insertedEventIds.length,
    duplicateCount,
    nextCursor: pollResult.nextCursor,
  };
}
