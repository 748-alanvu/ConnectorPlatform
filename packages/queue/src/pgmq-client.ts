import type { Pool } from "@connector-platform/database";
import type {
  DequeueOptions,
  EnqueueOptions,
  QueueClient,
  QueueJobPayload,
  QueueMessage,
} from "./types.js";

const QUEUE_NAME_REGEX = /^[a-z][a-z0-9_]{1,62}$/;

function assertValidQueueName(queueName: string): void {
  if (!QUEUE_NAME_REGEX.test(queueName)) {
    throw new Error(`Invalid pgmq queue name '${queueName}'.`);
  }
}

interface PgmqRow {
  msg_id: string;
  read_ct: number;
  enqueued_at: Date;
  vt: Date;
  message: Record<string, unknown>;
}

/**
 * Supabase pgmq Queue Client (OQ-05 preferred backend).
 * Messages wrap `{ tenant_id, data }` inside JSONB so Worker always receives tenant_id
 * before entering withTenantTransaction().
 */
export class PgmqQueueClient implements QueueClient {
  readonly backend = "pgmq" as const;
  private readonly initializedQueues = new Set<string>();

  constructor(private readonly pool: Pool) {}

  async ensureQueue(queueName: string): Promise<void> {
    assertValidQueueName(queueName);
    if (this.initializedQueues.has(queueName)) {
      return;
    }
    await this.pool.query("SELECT pgmq.create($1)", [queueName]);
    this.initializedQueues.add(queueName);
  }

  async enqueue<TPayload extends Record<string, unknown>>(
    queueName: string,
    tenantId: string,
    payload: TPayload,
    options: EnqueueOptions = {},
  ): Promise<string> {
    await this.ensureQueue(queueName);
    const delaySeconds = Math.max(0, Math.floor(options.delaySeconds ?? 0));
    const envelope = {
      tenant_id: tenantId,
      data: payload,
    };

    const res = await this.pool.query<{ send: string }>(
      "SELECT pgmq.send($1::text, $2::jsonb, $3::int)::text AS send",
      [queueName, JSON.stringify(envelope), delaySeconds],
    );
    const msgId = res.rows[0]?.send;
    if (!msgId) {
      throw new Error(`pgmq.send failed to return a message ID for queue '${queueName}'.`);
    }
    return msgId;
  }

  async dequeue<TPayload = QueueJobPayload>(
    queueName: string,
    options: DequeueOptions,
  ): Promise<QueueMessage<TPayload>[]> {
    await this.ensureQueue(queueName);
    const vt = Math.max(1, Math.floor(options.visibilityTimeoutSeconds));
    const qty = Math.max(1, Math.floor(options.batchSize ?? 1));

    const res = await this.pool.query<PgmqRow>(
      "SELECT msg_id::text, read_ct, enqueued_at, vt, message FROM pgmq.read($1::text, $2::int, $3::int)",
      [queueName, vt, qty],
    );

    return res.rows.map((row) => {
      const wrapped = row.message as { tenant_id?: string; data?: TPayload };
      return {
        msgId: row.msg_id,
        queueName,
        tenantId: wrapped.tenant_id ?? "",
        payload: (wrapped.data ?? row.message) as TPayload,
        readCount: Number(row.read_ct),
        enqueuedAt: new Date(row.enqueued_at),
        visibilityTimeoutAt: new Date(row.vt),
      };
    });
  }

  async ack(queueName: string, msgId: string): Promise<void> {
    assertValidQueueName(queueName);
    await this.pool.query("SELECT pgmq.delete($1::text, $2::bigint)", [queueName, msgId]);
  }

  async nack(queueName: string, msgId: string, delaySeconds: number): Promise<void> {
    assertValidQueueName(queueName);
    const offset = Math.max(0, Math.floor(delaySeconds));
    await this.pool.query("SELECT pgmq.set_vt($1::text, $2::bigint, $3::int)", [
      queueName,
      msgId,
      offset,
    ]);
  }
}
