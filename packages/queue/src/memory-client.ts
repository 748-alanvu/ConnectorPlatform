import type {
  DequeueOptions,
  EnqueueOptions,
  QueueClient,
  QueueJobPayload,
  QueueMessage,
} from "./types.js";

interface StoredMessage {
  msgId: string;
  queueName: string;
  tenantId: string;
  payload: Record<string, unknown>;
  readCount: number;
  enqueuedAt: Date;
  visibleAtMs: number;
}

/**
 * Deterministic in-memory QueueClient implementing visibility timeout & delay semantics
 * strictly for isolated unit testing.
 */
export class InMemoryQueueClient implements QueueClient {
  readonly backend = "memory" as const;
  private sequence = 0;
  private readonly items: StoredMessage[] = [];

  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  async enqueue<TPayload extends Record<string, unknown>>(
    queueName: string,
    tenantId: string,
    payload: TPayload,
    options: EnqueueOptions = {},
  ): Promise<string> {
    this.sequence += 1;
    const now = this.nowFn();
    const delayMs = Math.max(0, Math.floor((options.delaySeconds ?? 0) * 1000));
    const msgId = String(this.sequence);
    this.items.push({
      msgId,
      queueName,
      tenantId,
      payload: structuredClone(payload),
      readCount: 0,
      enqueuedAt: new Date(now),
      visibleAtMs: now + delayMs,
    });
    return msgId;
  }

  async dequeue<TPayload = QueueJobPayload>(
    queueName: string,
    options: DequeueOptions,
  ): Promise<QueueMessage<TPayload>[]> {
    const now = this.nowFn();
    const batchSize = Math.max(1, Math.floor(options.batchSize ?? 1));
    const vtMs = Math.max(1, Math.floor(options.visibilityTimeoutSeconds * 1000));

    const results: QueueMessage<TPayload>[] = [];
    for (const item of this.items) {
      if (results.length >= batchSize) break;
      if (item.queueName !== queueName) continue;
      if (options.tenantId && item.tenantId !== options.tenantId) continue;
      if (item.visibleAtMs > now) continue;

      item.readCount += 1;
      item.visibleAtMs = now + vtMs;
      results.push({
        msgId: item.msgId,
        queueName: item.queueName,
        tenantId: item.tenantId,
        payload: structuredClone(item.payload) as TPayload,
        readCount: item.readCount,
        enqueuedAt: item.enqueuedAt,
        visibilityTimeoutAt: new Date(item.visibleAtMs),
      });
    }

    return results;
  }

  async ack(queueName: string, msgId: string): Promise<void> {
    const idx = this.items.findIndex((i) => i.queueName === queueName && i.msgId === msgId);
    if (idx >= 0) {
      this.items.splice(idx, 1);
    }
  }

  async nack(queueName: string, msgId: string, delaySeconds: number): Promise<void> {
    const item = this.items.find((i) => i.queueName === queueName && i.msgId === msgId);
    if (item) {
      item.visibleAtMs = this.nowFn() + Math.max(0, Math.floor(delaySeconds * 1000));
    }
  }

  size(queueName?: string): number {
    return queueName
      ? this.items.filter((i) => i.queueName === queueName).length
      : this.items.length;
  }
}
