import type { PoolClient } from "pg";

export interface InsertAuditLogInput {
  tenantId: string;
  actorType: "system" | "api_key" | "user" | "sysadmin";
  actorId: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  changes?: Record<string, unknown> | null;
  correlationId?: string | null;
  parentCorrelationId?: string | null;
  ipAddress?: string | null;
}

export async function insertAuditLog(
  client: PoolClient,
  input: InsertAuditLogInput,
): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO audit_logs (
       tenant_id, actor_type, actor_id, action, resource_type, resource_id,
       changes, correlation_id, parent_correlation_id, ip_address
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
     RETURNING id`,
    [
      input.tenantId,
      input.actorType,
      input.actorId,
      input.action,
      input.resourceType,
      input.resourceId ?? null,
      input.changes ? JSON.stringify(input.changes) : null,
      input.correlationId ?? null,
      input.parentCorrelationId ?? null,
      input.ipAddress ?? null,
    ],
  );
  return res.rows[0]!.id;
}

export interface AuditLogRow {
  id: string;
  tenant_id: string;
  actor_type: string;
  actor_id: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  changes: Record<string, unknown> | null;
  correlation_id: string | null;
  parent_correlation_id: string | null;
  ip_address: string | null;
  created_at: Date;
}

export async function listAuditLogs(
  client: PoolClient,
  tenantId: string,
  filters: {
    correlationId?: string;
    action?: string;
    limit: number;
  },
): Promise<AuditLogRow[]> {
  const conditions: string[] = ["tenant_id = $1"];
  const params: unknown[] = [tenantId];

  if (filters.correlationId) {
    params.push(filters.correlationId);
    conditions.push(
      `(correlation_id = $${params.length} OR parent_correlation_id = $${params.length})`,
    );
  }
  if (filters.action) {
    params.push(filters.action);
    conditions.push(`action = $${params.length}`);
  }

  params.push(filters.limit);
  const res = await client.query<AuditLogRow>(
    `SELECT id, tenant_id, actor_type, actor_id, action, resource_type, resource_id,
            changes, correlation_id, parent_correlation_id, ip_address, created_at
     FROM audit_logs
     WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}
