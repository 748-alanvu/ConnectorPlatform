import { withTenantTransaction, type Pool } from "@connector-platform/database";
import type {
  DequeueOptions,
  EnqueueOptions,
  QueueClient,
  QueueJobPayload,
  QueueMessage,
} from "./types.js";

interface QueueJobRow {
  id: string;
  tenant_id: string;
  queue_name: string;
  payload: Record<string, unknown>;
  attempt_count: number;
  visible_at: Date;
  created_at: Date;
}

export interface TransactionalQueueOptions {
  /**
   * When true, enqueue runs under withTenantTransaction(enforceAppRole: true)
   */
  enforceAppRoleOnEnqueue?: boolean;
}

/**
 * Fallback Transactional PostgreSQL Queue Client using `queue_jobs` table +
 * `SELECT ... FOR UPDATE SKIP LOCKED` (OQ-05 & OQ-07).
 * Used automatically when Supabase `pgmq` extension is not enabled.
 */
export class TransactionalQueueClient implements QueueClient {
  readonly backend = "transactional" as const;

  constructor(
    private readonly pool: Pool,
    private readonly options: TransactionalQueueOptions = {},
  ) {}

  async enqueue<TPayload extends Record<string, unknown>>(
    queueName: string,
    tenantId: string,
    payload: TPayload,
    options: EnqueueOptions = {},
  ): Promise<string> {
    const delaySeconds = Math.max(0, Math.floor(options.delaySeconds ?? 0));

    return withTenantTransaction(
      this.pool,
      tenantId,
      async (client) => {
        const res = await client.query<{ id: string }>(
          `INSERT INTO queue_jobs (tenant_id, queue_name, payload, status, visible_at)
           VALUES ($1, $2, $3::jsonb, 'queued', NOW() + ($4::int * INTERVAL '1 second'))
           RETURNING id::text`,
          [tenantId, queueName, JSON.stringify(payload), delaySeconds],
        );
        const id = res.rows[0]?.id;
        if (!id) {
          throw new Error("Failed to enqueue job into queue_jobs.");
        }
        return id;
      },
      { enforceAppRole: this.options.enforceAppRoleOnEnqueue },
    );
  }

  async dequeue<TPayload = QueueJobPayload>(
    queueName: string,
    options: DequeueOptions,
  ): Promise<QueueMessage<TPayload>[]> {
    const vtSeconds = Math.max(1, Math.floor(options.visibilityTimeoutSeconds));
    const batchSize = Math.max(1, Math.floor(options.batchSize ?? 1));

    const executeDequeue = async (
      queryFn: (sql: string, params: unknown[]) => Promise<{ rows: QueueJobRow[] }>,
    ): Promise<QueueMessage<TPayload>[]> => {
      const res = await queryFn(
        `WITH next_jobs AS (
           SELECT id
           FROM queue_jobs
           WHERE queue_name = $1
             AND status IN ('queued', 'processing')
             AND visible_at <= NOW()
           ORDER BY visible_at ASC, id ASC
           FOR UPDATE SKIP LOCKED
           LIMIT $2
         )
         UPDATE queue_jobs AS q
         SET status = 'processing',
             attempt_count = q.attempt_count + 1,
             locked_at = NOW(),
             visible_at = NOW() + ($3::int * INTERVAL '1 second'),
             updated_at = NOW()
         FROM next_jobs
         WHERE q.id = next_jobs.id
         RETURNING q.id::text, q.tenant_id, q.queue_name, q.payload, q.attempt_count, q.visible_at, q.created_at`,
        [queueName, batchSize, vtSeconds],
      );

      return res.rows.map((row) => ({
        msgId: row.id,
        queueName: row.queue_name,
        tenantId: row.tenant_id,
        payload: row.payload as TPayload,
        readCount: Number(row.attempt_count),
        enqueuedAt: new Date(row.created_at),
        visibilityTimeoutAt: new Date(row.visible_at),
      }));
    };

    if (options.tenantId) {
      return withTenantTransaction(
        this.pool,
        options.tenantId,
        (client) => executeDequeue((sql, params) => client.query<QueueJobRow>(sql, params)),
        { enforceAppRole: this.options.enforceAppRoleOnEnqueue },
      );
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const messages = await executeDequeue((sql, params) => client.query<QueueJobRow>(sql, params));
      await client.query("COMMIT");
      return messages;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async ack(queueName: string, msgId: string): Promise<void> {
    await this.pool.query(
      "DELETE FROM queue_jobs WHERE queue_name = $1 AND id = $2::bigint",
      [queueName, msgId],
    );
  }

  async nack(queueName: string, msgId: string, delaySeconds: number): Promise<void> {
    const delay = Math.max(0, Math.floor(delaySeconds));
    await this.pool.query(
      `UPDATE queue_jobs
       SET status = 'queued',
           visible_at = NOW() + ($3::int * INTERVAL '1 second'),
           updated_at = NOW()
       WHERE queue_name = $1 AND id = $2::bigint`,
      [queueName, msgId, delay],
    );
  }
}
