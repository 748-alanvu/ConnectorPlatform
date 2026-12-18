export type QueueBackendType = "pgmq" | "transactional" | "memory";

export const DEFAULT_QUEUE_NAME = "connector_events" as const;

export type QueueJobPayload =
  | {
      job_type: "ingest_provider_event";
      tenant_id: string;
      provider_event_id: string;
      correlation_id: string;
    }
  | {
      job_type: "dispatch_delivery";
      tenant_id: string;
      delivery_id: string;
      correlation_id: string;
      parent_correlation_id?: string;
    }
  | {
      job_type: "execute_outbound";
      tenant_id: string;
      command_id: string;
      correlation_id: string;
    };

export interface QueueMessage<TPayload = QueueJobPayload> {
  msgId: string;
  queueName: string;
  tenantId: string;
  payload: TPayload;
  readCount: number;
  enqueuedAt: Date;
  visibilityTimeoutAt: Date;
}

export interface EnqueueOptions {
  delaySeconds?: number;
}

export interface DequeueOptions {
  visibilityTimeoutSeconds: number;
  batchSize?: number;
  tenantId?: string;
}

export interface QueueClient {
  readonly backend: QueueBackendType;

  ensureQueue?(queueName: string): Promise<void>;

  enqueue<TPayload extends Record<string, unknown>>(
    queueName: string,
    tenantId: string,
    payload: TPayload,
    options?: EnqueueOptions,
  ): Promise<string>;

  dequeue<TPayload = QueueJobPayload>(
    queueName: string,
    options: DequeueOptions,
  ): Promise<QueueMessage<TPayload>[]>;

  ack(queueName: string, msgId: string): Promise<void>;

  nack(queueName: string, msgId: string, delaySeconds: number): Promise<void>;
}
