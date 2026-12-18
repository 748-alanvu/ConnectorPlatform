import type { AdapterRegistry } from "@connector-platform/connector-core";
import type { Pool } from "@connector-platform/database";
import {
  createLogger,
  getProcessMemorySnapshot,
  type StructuredLogger,
} from "@connector-platform/observability";
import {
  DEFAULT_QUEUE_NAME,
  type QueueClient,
  type QueueJobPayload,
} from "@connector-platform/queue";
import { processProviderEventJob } from "./event-processor.js";
import { dispatchWebhookDeliveryJob, type HttpPostFn } from "./event-dispatcher.js";
import { executeOutboundCommandJob } from "./outbound-processor.js";

export * from "./contact-resolver.js";
export * from "./event-processor.js";
export * from "./event-dispatcher.js";
export * from "./outbound-processor.js";
export * from "./polling-runner.js";

export const DEFAULT_WORKER_CONCURRENCY = 1; // Mandatory PoC guardrail (Spec Section 4.2)

export interface WorkerProcessorConfig {
  pool: Pool;
  queue: QueueClient;
  adapters: AdapterRegistry;
  masterEncryptionKey: string;
  queueName?: string;
  visibilityTimeoutSeconds?: number;
  outboundTimeoutMs?: number;
  enforceAppRole?: boolean;
  allowSimulated?: boolean;
  httpPost?: HttpPostFn;
  logger?: StructuredLogger;
}

/**
 * Dequeues and processes at most 1 job (concurrency = 1).
 * Returns true if a job was dequeued and handled, false if queue was empty.
 */
export async function processNextQueueJob(
  config: WorkerProcessorConfig,
  options: { tenantId?: string } = {},
): Promise<boolean> {
  const queueName = config.queueName ?? DEFAULT_QUEUE_NAME;
  const vt = config.visibilityTimeoutSeconds ?? 30;
  const logger = config.logger ?? createLogger({ service: "connector-worker" });

  const messages = await config.queue.dequeue<QueueJobPayload>(queueName, {
    visibilityTimeoutSeconds: vt,
    batchSize: 1,
    tenantId: options.tenantId,
  });

  const msg = messages[0];
  if (!msg) {
    return false;
  }

  const payload = msg.payload;
  const tenantId = payload.tenant_id || msg.tenantId;

  try {
    if (payload.job_type === "ingest_provider_event") {
      await processProviderEventJob(
        {
          pool: config.pool,
          queue: config.queue,
          adapters: config.adapters,
          queueName,
          enforceAppRole: config.enforceAppRole,
          logger,
        },
        {
          tenantId,
          providerEventId: payload.provider_event_id,
          correlationId: payload.correlation_id,
          retryCount: msg.readCount,
        },
      );
      await config.queue.ack(queueName, msg.msgId);
      return true;
    }

    if (payload.job_type === "dispatch_delivery") {
      const outcome = await dispatchWebhookDeliveryJob(
        {
          pool: config.pool,
          masterEncryptionKey: config.masterEncryptionKey,
          queueName,
          outboundTimeoutMs: config.outboundTimeoutMs,
          enforceAppRole: config.enforceAppRole,
          httpPost: config.httpPost,
          logger,
        },
        {
          tenantId,
          deliveryId: payload.delivery_id,
          correlationId: payload.correlation_id,
          parentCorrelationId: payload.parent_correlation_id,
        },
      );

      if (outcome.outcome === "retry" && outcome.delaySeconds !== undefined) {
        await config.queue.nack(queueName, msg.msgId, outcome.delaySeconds);
      } else {
        await config.queue.ack(queueName, msg.msgId);
      }
      return true;
    }

    if (payload.job_type === "execute_outbound") {
      await executeOutboundCommandJob(
        {
          pool: config.pool,
          adapters: config.adapters,
          masterEncryptionKey: config.masterEncryptionKey,
          outboundTimeoutMs: config.outboundTimeoutMs,
          allowSimulated: config.allowSimulated,
          enforceAppRole: config.enforceAppRole,
          logger,
        },
        {
          tenantId,
          commandId: payload.command_id,
          correlationId: payload.correlation_id,
        },
      );
      await config.queue.ack(queueName, msg.msgId);
      return true;
    }

    logger.warn("Unknown queue job_type discarded", {
      msg_id: msg.msgId,
      tenant_id: tenantId,
    });
    await config.queue.ack(queueName, msg.msgId);
    return true;
  } catch (error) {
    logger.error("Unexpected job processing failure; releasing with 15s backoff", {
      msg_id: msg.msgId,
      tenant_id: tenantId,
      error,
    });
    await config.queue.nack(queueName, msg.msgId, 15).catch(() => undefined);
    return true;
  }
}

export interface WorkerRuntimeOptions {
  concurrency?: number;
  pollIntervalMs?: number;
  logger?: StructuredLogger;
  onTick?: () => Promise<boolean | void>;
}

/**
 * Single-concurrency Worker Loop Runtime (Spec Section 3.2 & 4.2, --max-old-space-size=256).
 * Handles SIGTERM/SIGINT gracefully by awaiting the currently in-flight job before stopping.
 */
export class ConnectorWorkerRuntime {
  readonly concurrency: number;
  private readonly pollIntervalMs: number;
  private readonly logger: StructuredLogger;
  private readonly onTick?: () => Promise<boolean | void>;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(options: WorkerRuntimeOptions = {}) {
    const requestedConcurrency =
      options.concurrency ?? Number(process.env.WORKER_CONCURRENCY ?? DEFAULT_WORKER_CONCURRENCY);
    if (requestedConcurrency !== 1) {
      throw new Error(
        `Worker concurrency is locked to 1 for Oracle VM 1 GB RAM safety (got ${requestedConcurrency}).`,
      );
    }
    this.concurrency = requestedConcurrency;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.logger = options.logger ?? createLogger({ service: "connector-worker" });
    this.onTick = options.onTick;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.logger.info("connector-worker started", {
      concurrency: this.concurrency,
      memory: getProcessMemorySnapshot(),
    });
    this.scheduleNextTick(0);
  }

  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
    this.logger.info("connector-worker stopped cleanly");
  }

  private scheduleNextTick(delayMs: number): void {
    if (!this.running) {
      return;
    }
    this.timer = setTimeout(() => {
      let processedWork = false;
      this.inFlight = this.executeTick()
        .then((didWork) => {
          processedWork = didWork === true;
        })
        .finally(() => {
          this.inFlight = null;
          // Immediately poll again if work was processed, else sleep pollIntervalMs
          this.scheduleNextTick(processedWork ? 10 : this.pollIntervalMs);
        });
    }, delayMs);
  }

  private async executeTick(): Promise<boolean> {
    if (!this.onTick) {
      return false;
    }
    try {
      return (await this.onTick()) === true;
    } catch (error) {
      this.logger.error("Worker tick error isolated", { error });
      return false;
    }
  }
}
