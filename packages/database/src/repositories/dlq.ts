import type { PoolClient } from "pg";

export interface DeadLetterJobRow {
  id: string;
  tenant_id: string;
  queue_name: string;
  payload: Record<string, unknown>;
  error_reason: string;
  stack_trace: string | null;
  retry_count: number;
  correlation_id: string | null;
  parent_correlation_id: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
}

export async function insertDeadLetterJob(
  client: PoolClient,
  input: {
    tenantId: string;
    queueName: string;
    payload: Record<string, unknown>;
    errorReason: string;
    stackTrace?: string | null;
    retryCount: number;
    correlationId?: string | null;
    parentCorrelationId?: string | null;
  },
): Promise<DeadLetterJobRow> {
  const res = await client.query<DeadLetterJobRow>(
    `INSERT INTO dead_letter_jobs (
       tenant_id, queue_name, payload, error_reason, stack_trace,
       retry_count, correlation_id, parent_correlation_id, status
     )
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, 'open')
     RETURNING id, tenant_id, queue_name, payload, error_reason, stack_trace,
               retry_count, correlation_id, parent_correlation_id, status, created_at, updated_at`,
    [
      input.tenantId,
      input.queueName,
      JSON.stringify(input.payload),
      input.errorReason,
      input.stackTrace ?? null,
      input.retryCount,
      input.correlationId ?? null,
      input.parentCorrelationId ?? null,
    ],
  );
  return res.rows[0]!;
}

export async function listDeadLetterJobs(
  client: PoolClient,
  tenantId: string,
  options: { status?: string; limit: number },
): Promise<DeadLetterJobRow[]> {
  if (options.status) {
    const res = await client.query<DeadLetterJobRow>(
      `SELECT id, tenant_id, queue_name, payload, error_reason, stack_trace,
              retry_count, correlation_id, parent_correlation_id, status, created_at, updated_at
       FROM dead_letter_jobs
       WHERE tenant_id = $1 AND status = $2
       ORDER BY created_at DESC
       LIMIT $3`,
      [tenantId, options.status, options.limit],
    );
    return res.rows;
  }

  const res = await client.query<DeadLetterJobRow>(
    `SELECT id, tenant_id, queue_name, payload, error_reason, stack_trace,
            retry_count, correlation_id, parent_correlation_id, status, created_at, updated_at
     FROM dead_letter_jobs
     WHERE tenant_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [tenantId, options.limit],
  );
  return res.rows;
}

export async function getDeadLetterJobById(
  client: PoolClient,
  tenantId: string,
  dlqId: string,
): Promise<DeadLetterJobRow | null> {
  const res = await client.query<DeadLetterJobRow>(
    `SELECT id, tenant_id, queue_name, payload, error_reason, stack_trace,
            retry_count, correlation_id, parent_correlation_id, status, created_at, updated_at
     FROM dead_letter_jobs
     WHERE tenant_id = $1 AND id = $2`,
    [tenantId, dlqId],
  );
  return res.rows[0] ?? null;
}

export async function markDeadLetterJobStatus(
  client: PoolClient,
  tenantId: string,
  dlqId: string,
  status: "open" | "replayed" | "discarded",
): Promise<void> {
  await client.query(
    `UPDATE dead_letter_jobs SET status = $3, updated_at = NOW()
     WHERE tenant_id = $1 AND id = $2`,
    [tenantId, dlqId, status],
  );
}
