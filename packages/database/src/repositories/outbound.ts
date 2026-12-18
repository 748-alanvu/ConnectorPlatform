import type { PoolClient } from "pg";

export interface OutboundCommandRow {
  id: string;
  tenant_id: string;
  connection_id: string;
  idempotency_key: string;
  command_type: string;
  payload: Record<string, unknown>;
  status: string;
  provider_response: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

export async function createOutboundCommandIdempotent(
  client: PoolClient,
  input: {
    tenantId: string;
    connectionId: string;
    idempotencyKey: string;
    commandType: string;
    payload: Record<string, unknown>;
  },
): Promise<{ created: boolean; command: OutboundCommandRow }> {
  const inserted = await client.query<OutboundCommandRow>(
    `INSERT INTO outbound_commands (
       tenant_id, connection_id, idempotency_key, command_type, payload, status
     )
     VALUES ($1, $2, $3, $4, $5::jsonb, 'queued')
     ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
     RETURNING id, tenant_id, connection_id, idempotency_key, command_type, payload,
               status, provider_response, created_at, updated_at`,
    [
      input.tenantId,
      input.connectionId,
      input.idempotencyKey,
      input.commandType,
      JSON.stringify(input.payload),
    ],
  );

  if (inserted.rows[0]) {
    return { created: true, command: inserted.rows[0] };
  }

  const existing = await client.query<OutboundCommandRow>(
    `SELECT id, tenant_id, connection_id, idempotency_key, command_type, payload,
            status, provider_response, created_at, updated_at
     FROM outbound_commands
     WHERE tenant_id = $1 AND idempotency_key = $2`,
    [input.tenantId, input.idempotencyKey],
  );

  return { created: false, command: existing.rows[0]! };
}

export async function getOutboundCommandById(
  client: PoolClient,
  tenantId: string,
  commandId: string,
): Promise<OutboundCommandRow | null> {
  const res = await client.query<OutboundCommandRow>(
    `SELECT id, tenant_id, connection_id, idempotency_key, command_type, payload,
            status, provider_response, created_at, updated_at
     FROM outbound_commands
     WHERE tenant_id = $1 AND id = $2`,
    [tenantId, commandId],
  );
  return res.rows[0] ?? null;
}

export async function updateOutboundCommandStatus(
  client: PoolClient,
  input: {
    tenantId: string;
    commandId: string;
    status: "processing" | "succeeded" | "failed" | "unknown_reconciliation_required";
    providerResponse?: Record<string, unknown> | null;
  },
): Promise<void> {
  await client.query(
    `UPDATE outbound_commands
     SET status = $3,
         provider_response = COALESCE($4::jsonb, provider_response),
         updated_at = NOW()
     WHERE tenant_id = $1 AND id = $2`,
    [
      input.tenantId,
      input.commandId,
      input.status,
      input.providerResponse ? JSON.stringify(input.providerResponse) : null,
    ],
  );
}
