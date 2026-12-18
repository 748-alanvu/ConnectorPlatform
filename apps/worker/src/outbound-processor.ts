import {
  assertCapabilityAllowed,
  type AdapterRegistry,
  type OutboundMessagePayload,
} from "@connector-platform/connector-core";
import { decryptSecret } from "@connector-platform/credentials";
import {
  getConnectionById,
  getConnectionCredentials,
  getOutboundCommandById,
  updateConnectionStatus,
  updateOutboundCommandStatus,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import { createLogger, type StructuredLogger } from "@connector-platform/observability";

export interface OutboundProcessorDependencies {
  pool: Pool;
  adapters: AdapterRegistry;
  masterEncryptionKey: string;
  outboundTimeoutMs?: number;
  allowSimulated?: boolean;
  enforceAppRole?: boolean;
  logger?: StructuredLogger;
}

export interface ExecuteOutboundOutcome {
  status: "succeeded" | "failed" | "unknown_reconciliation_required" | "not_found";
}

function isTimeoutOrAmbiguousNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const name = error.name.toLowerCase();
  const msg = error.message.toLowerCase();
  return (
    name === "timeouterror" ||
    name === "aborterror" ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("econnreset") ||
    msg.includes("socket hang up") ||
    msg.includes("aborted")
  );
}

function isTokenRevokedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const errObj = error as { code?: unknown; statusCode?: unknown; message?: unknown };
  return (
    errObj.code === "TOKEN_REVOKED" ||
    errObj.code === "INVALID_TOKEN" ||
    errObj.statusCode === 401 ||
    (typeof errObj.message === "string" && /revoked|invalid.?token/i.test(errObj.message))
  );
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Provider outbound call timed out after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Executes an Outbound Command (`outbound_commands`):
 * - Checks connection status & Provider Capability Guard
 * - Enforces 15s outbound timeout
 * - On Ambiguous Timeout (Spec Section 9.4 & SCN-11): marks `unknown_reconciliation_required`
 *   and NEVER auto-retries blindly (prevents duplicate customer messages!)
 * - On revoked token (SCN-12): transitions connection to `reauthorization_required`.
 */
export async function executeOutboundCommandJob(
  deps: OutboundProcessorDependencies,
  job: { tenantId: string; commandId: string; correlationId: string },
): Promise<ExecuteOutboundOutcome> {
  const logger = deps.logger ?? createLogger({ service: "outbound-processor" });
  const timeoutMs = deps.outboundTimeoutMs ?? Number(process.env.OUTBOUND_TIMEOUT_MS ?? 15_000);

  const loaded = await withTenantTransaction(
    deps.pool,
    job.tenantId,
    async (client) => {
      const command = await getOutboundCommandById(client, job.tenantId, job.commandId);
      if (!command) {
        return null;
      }
      if (
        command.status === "succeeded" ||
        command.status === "unknown_reconciliation_required"
      ) {
        return { alreadyFinal: true as const, status: command.status };
      }

      const connection = await getConnectionById(client, job.tenantId, command.connection_id);
      const creds = connection
        ? await getConnectionCredentials(client, job.tenantId, connection.id)
        : null;

      if (!connection || !creds) {
        await updateOutboundCommandStatus(client, {
          tenantId: job.tenantId,
          commandId: command.id,
          status: "failed",
          providerResponse: { error: "CONNECTION_OR_CREDENTIALS_MISSING" },
        });
        return { alreadyFinal: true as const, status: "failed" as const };
      }

      if (connection.status !== "active") {
        await updateOutboundCommandStatus(client, {
          tenantId: job.tenantId,
          commandId: command.id,
          status: "failed",
          providerResponse: {
            error: "CONNECTION_NOT_ACTIVE",
            connection_status: connection.status,
          },
        });
        return { alreadyFinal: true as const, status: "failed" as const };
      }

      await updateOutboundCommandStatus(client, {
        tenantId: job.tenantId,
        commandId: command.id,
        status: "processing",
      });

      return {
        alreadyFinal: false as const,
        command,
        connection,
        creds,
      };
    },
    { enforceAppRole: deps.enforceAppRole },
  );

  if (!loaded) {
    return { status: "not_found" };
  }
  if (loaded.alreadyFinal) {
    return {
      status: loaded.status as "succeeded" | "failed" | "unknown_reconciliation_required",
    };
  }

  const adapter = deps.adapters.get(loaded.connection.provider);
  if (!adapter) {
    await withTenantTransaction(
      deps.pool,
      job.tenantId,
      (client) =>
        updateOutboundCommandStatus(client, {
          tenantId: job.tenantId,
          commandId: loaded.command.id,
          status: "failed",
          providerResponse: { error: `UNSUPPORTED_PROVIDER_${loaded.connection.provider}` },
        }),
      { enforceAppRole: deps.enforceAppRole },
    );
    return { status: "failed" };
  }

  // Enforce Provider Capability Guard before calling provider
  try {
    const capReport = adapter.getCapabilities();
    const outboundCap =
      loaded.connection.provider === "zalo" ? "outbound_cs_message" : "outbound_messenger";
    assertCapabilityAllowed(capReport, outboundCap, {
      allowSimulated: deps.allowSimulated ?? true,
    });
  } catch (error) {
    await withTenantTransaction(
      deps.pool,
      job.tenantId,
      (client) =>
        updateOutboundCommandStatus(client, {
          tenantId: job.tenantId,
          commandId: loaded.command.id,
          status: "failed",
          providerResponse: {
            error: "CAPABILITY_BLOCKED",
            message: error instanceof Error ? error.message : String(error),
          },
        }),
      { enforceAppRole: deps.enforceAppRole },
    );
    return { status: "failed" };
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

  const payload = loaded.command.payload;
  const recipientId = String(payload.recipient_id ?? "");
  const content = (payload.content ?? {}) as Record<string, unknown>;
  const message: OutboundMessagePayload = {
    messageType:
      payload.message_type === "image" || payload.message_type === "template"
        ? payload.message_type
        : "text",
    text: typeof content.text === "string" ? content.text : undefined,
    attachmentUrl:
      typeof content.attachment_url === "string" ? content.attachment_url : undefined,
    metadata: (content.metadata as Record<string, unknown> | undefined) ?? undefined,
  };

  try {
    const result = await withTimeout(
      adapter.sendMessage(
        {
          accessToken,
          refreshToken,
          tokenExpiresAt: loaded.creds.token_expires_at ?? undefined,
        },
        recipientId,
        message,
      ),
      timeoutMs,
    );

    if (result.ambiguousTimeout) {
      await withTenantTransaction(
        deps.pool,
        job.tenantId,
        (client) =>
          updateOutboundCommandStatus(client, {
            tenantId: job.tenantId,
            commandId: loaded.command.id,
            status: "unknown_reconciliation_required",
            providerResponse: result.rawResponse,
          }),
        { enforceAppRole: deps.enforceAppRole },
      );
      return { status: "unknown_reconciliation_required" };
    }

    await withTenantTransaction(
      deps.pool,
      job.tenantId,
      (client) =>
        updateOutboundCommandStatus(client, {
          tenantId: job.tenantId,
          commandId: loaded.command.id,
          status: "succeeded",
          providerResponse: {
            ...(result.providerMessageId
              ? { provider_message_id: result.providerMessageId }
              : {}),
            ...result.rawResponse,
          },
        }),
      { enforceAppRole: deps.enforceAppRole },
    );

    return { status: "succeeded" };
  } catch (error) {
    if (isTimeoutOrAmbiguousNetworkError(error)) {
      logger.warn("Outbound command timed out ambiguously; halting blind auto-retry", {
        tenant_id: job.tenantId,
        correlation_id: job.correlationId,
        command_id: loaded.command.id,
      });
      await withTenantTransaction(
        deps.pool,
        job.tenantId,
        (client) =>
          updateOutboundCommandStatus(client, {
            tenantId: job.tenantId,
            commandId: loaded.command.id,
            status: "unknown_reconciliation_required",
            providerResponse: {
              error: "AMBIGUOUS_TIMEOUT",
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        { enforceAppRole: deps.enforceAppRole },
      );
      return { status: "unknown_reconciliation_required" };
    }

    if (isTokenRevokedError(error)) {
      logger.warn("Provider token revoked/invalid; transitioning connection to reauthorization_required", {
        tenant_id: job.tenantId,
        correlation_id: job.correlationId,
        connection_id: loaded.connection.id,
      });
      await withTenantTransaction(
        deps.pool,
        job.tenantId,
        async (client) => {
          await updateConnectionStatus(
            client,
            job.tenantId,
            loaded.connection.id,
            "reauthorization_required",
          );
          await updateOutboundCommandStatus(client, {
            tenantId: job.tenantId,
            commandId: loaded.command.id,
            status: "failed",
            providerResponse: {
              error: "TOKEN_REVOKED",
              message: error instanceof Error ? error.message : String(error),
            },
          });
        },
        { enforceAppRole: deps.enforceAppRole },
      );
      return { status: "failed" };
    }

    await withTenantTransaction(
      deps.pool,
      job.tenantId,
      (client) =>
        updateOutboundCommandStatus(client, {
          tenantId: job.tenantId,
          commandId: loaded.command.id,
          status: "failed",
          providerResponse: {
            error: "PROVIDER_ERROR",
            message: error instanceof Error ? error.message : String(error),
          },
        }),
      { enforceAppRole: deps.enforceAppRole },
    );
    return { status: "failed" };
  }
}
