import {
  MAX_RETRY_ATTEMPTS,
  classifyHttpStatus,
  computeRetryDelayMs,
} from "@connector-platform/connector-core";
import { signConsumerWebhookPayload } from "@connector-platform/contracts";
import { decryptSecret } from "@connector-platform/credentials";
import {
  getWebhookDeliveryWithContext,
  insertDeadLetterJob,
  updateWebhookDeliveryResult,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import { createLogger, type StructuredLogger } from "@connector-platform/observability";
import { DEFAULT_QUEUE_NAME } from "@connector-platform/queue";

export interface HttpPostResponse {
  status: number;
  headers: Record<string, string | undefined>;
  bodyText: string;
}

export type HttpPostFn = (
  url: string,
  options: {
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
  },
) => Promise<HttpPostResponse>;

export interface EventDispatcherDependencies {
  pool: Pool;
  masterEncryptionKey: string;
  queueName?: string;
  outboundTimeoutMs?: number;
  enforceAppRole?: boolean;
  httpPost?: HttpPostFn;
  logger?: StructuredLogger;
}

export interface DispatchDeliveryOutcome {
  outcome: "delivered" | "retry" | "dead_lettered" | "not_found";
  delaySeconds?: number;
  statusCode?: number;
}

async function defaultHttpPost(
  url: string,
  options: { headers: Record<string, string>; body: string; timeoutMs: number },
): Promise<HttpPostResponse> {
  const response = await fetch(url, {
    method: "POST",
    headers: options.headers,
    body: options.body,
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  const bodyText = await response.text().catch(() => "");
  const headers: Record<string, string | undefined> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return { status: response.status, headers, bodyText };
}

function parseRetryAfterSeconds(headerValue: string | undefined): number | null {
  if (!headerValue) {
    return null;
  }
  const numeric = Number(headerValue.trim());
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.ceil(numeric);
  }
  const dateMs = Date.parse(headerValue);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return null;
}

/**
 * Dispatches an Outbox `webhook_deliveries` record to the Consumer webhook endpoint with
 * HMAC-SHA256 signing, Exponential Backoff + Jitter, Retry-After support, and DLQ routing
 * (Spec Section 8.5, 9.3, SCN-08, SCN-09).
 */
export async function dispatchWebhookDeliveryJob(
  deps: EventDispatcherDependencies,
  job: {
    tenantId: string;
    deliveryId: string;
    correlationId: string;
    parentCorrelationId?: string;
  },
): Promise<DispatchDeliveryOutcome> {
  const logger = deps.logger ?? createLogger({ service: "event-dispatcher" });
  const httpPost = deps.httpPost ?? defaultHttpPost;
  const timeoutMs = deps.outboundTimeoutMs ?? Number(process.env.OUTBOUND_TIMEOUT_MS ?? 15_000);
  const queueName = deps.queueName ?? DEFAULT_QUEUE_NAME;

  const ctx = await withTenantTransaction(
    deps.pool,
    job.tenantId,
    (client) => getWebhookDeliveryWithContext(client, job.tenantId, job.deliveryId),
    { enforceAppRole: deps.enforceAppRole },
  );

  if (!ctx) {
    return { outcome: "not_found" };
  }

  if (ctx.delivery.status === "delivered") {
    return { outcome: "delivered", statusCode: ctx.delivery.last_status_code ?? 200 };
  }

  const signingSecret = decryptSecret(
    ctx.encrypted_signing_secret,
    deps.masterEncryptionKey,
    ctx.encryption_key_version,
    ctx.delivery.subscription_id,
  );

  const rawBody = JSON.stringify(ctx.event_payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signConsumerWebhookPayload(timestamp, rawBody, signingSecret);

  const nextAttempt = ctx.delivery.attempt_count + 1;
  const maxAttempts = ctx.delivery.max_attempts || MAX_RETRY_ATTEMPTS;

  let statusCode: number | null = null;
  let errorMessage: string | null = null;
  let errorStack: string | null = null;
  let isTransient = false;
  let retryAfterSec: number | null = null;

  try {
    const res = await httpPost(ctx.target_url, {
      headers: {
        "Content-Type": "application/json",
        "X-Connector-Event-Id": ctx.delivery.canonical_event_id,
        "X-Connector-Delivery-Id": ctx.delivery.id,
        "X-Connector-Timestamp": timestamp,
        "X-Connector-Signature": signature,
      },
      body: rawBody,
      timeoutMs,
    });

    statusCode = res.status;
    if (res.status >= 200 && res.status < 300) {
      await withTenantTransaction(
        deps.pool,
        job.tenantId,
        (client) =>
          updateWebhookDeliveryResult(client, {
            tenantId: job.tenantId,
            deliveryId: ctx.delivery.id,
            status: "delivered",
            attemptCount: nextAttempt,
            nextRetryAt: null,
            lastStatusCode: res.status,
            lastError: null,
          }),
        { enforceAppRole: deps.enforceAppRole },
      );
      return { outcome: "delivered", statusCode: res.status };
    }

    isTransient = classifyHttpStatus(res.status) === "transient";
    if (res.status === 429) {
      retryAfterSec = parseRetryAfterSeconds(res.headers["retry-after"]);
    }
    errorMessage = `Consumer responded with HTTP ${res.status}: ${res.bodyText.slice(0, 300)}`;
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    isTransient = true; // Network / timeout errors are transient
    errorMessage = `Consumer delivery network/timeout error: ${err.message}`;
    errorStack = err.stack ?? null;
  }

  // Decide Retry vs Permanent/Exhausted DLQ
  if (isTransient && nextAttempt < maxAttempts) {
    const computedDelayMs = computeRetryDelayMs(nextAttempt);
    const delayMs =
      retryAfterSec !== null ? Math.max(computedDelayMs, retryAfterSec * 1000) : computedDelayMs;
    const nextRetryAt = new Date(Date.now() + delayMs);
    const delaySeconds = Math.ceil(delayMs / 1000);

    await withTenantTransaction(
      deps.pool,
      job.tenantId,
      (client) =>
        updateWebhookDeliveryResult(client, {
          tenantId: job.tenantId,
          deliveryId: ctx.delivery.id,
          status: "retrying",
          attemptCount: nextAttempt,
          nextRetryAt,
          lastStatusCode: statusCode,
          lastError: errorMessage,
        }),
      { enforceAppRole: deps.enforceAppRole },
    );

    logger.warn("Webhook delivery failed transiently; scheduled backoff retry", {
      tenant_id: job.tenantId,
      correlation_id: job.correlationId,
      delivery_id: ctx.delivery.id,
      attempt: nextAttempt,
      delay_seconds: delaySeconds,
      status_code: statusCode,
    });

    return { outcome: "retry", delaySeconds, statusCode: statusCode ?? undefined };
  }

  // Permanent error or max attempts exhausted -> Dead Letter Queue (SCN-09)
  await withTenantTransaction(
    deps.pool,
    job.tenantId,
    async (client) => {
      await updateWebhookDeliveryResult(client, {
        tenantId: job.tenantId,
        deliveryId: ctx.delivery.id,
        status: "failed",
        attemptCount: nextAttempt,
        nextRetryAt: null,
        lastStatusCode: statusCode,
        lastError: errorMessage,
      });

      await insertDeadLetterJob(client, {
        tenantId: job.tenantId,
        queueName,
        payload: {
          job_type: "dispatch_delivery",
          delivery_id: ctx.delivery.id,
          subscription_id: ctx.delivery.subscription_id,
          canonical_event_id: ctx.delivery.canonical_event_id,
          event_type: ctx.event_type,
        },
        errorReason: errorMessage ?? "Webhook delivery failed permanently",
        stackTrace: errorStack,
        retryCount: nextAttempt,
        correlationId: job.correlationId || ctx.correlation_id,
        parentCorrelationId: job.parentCorrelationId ?? ctx.parent_correlation_id,
      });
    },
    { enforceAppRole: deps.enforceAppRole },
  );

  logger.error("Webhook delivery routed to Dead Letter Queue", {
    tenant_id: job.tenantId,
    correlation_id: job.correlationId,
    delivery_id: ctx.delivery.id,
    attempts: nextAttempt,
    status_code: statusCode,
  });

  return { outcome: "dead_lettered", statusCode: statusCode ?? undefined };
}
