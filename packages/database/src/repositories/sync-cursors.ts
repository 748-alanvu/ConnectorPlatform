import type { PoolClient } from "pg";

export interface SyncCursorRow {
  id: string;
  tenant_id: string;
  connection_id: string;
  sync_type: string;
  cursor_value: string;
  last_polled_at: Date;
}

export async function getSyncCursor(
  client: PoolClient,
  tenantId: string,
  connectionId: string,
  syncType: "leads" | "messages",
): Promise<SyncCursorRow | null> {
  const res = await client.query<SyncCursorRow>(
    `SELECT id, tenant_id, connection_id, sync_type, cursor_value, last_polled_at
     FROM sync_cursors
     WHERE tenant_id = $1 AND connection_id = $2 AND sync_type = $3
     LIMIT 1`,
    [tenantId, connectionId, syncType],
  );
  return res.rows[0] ?? null;
}

export async function upsertSyncCursor(
  client: PoolClient,
  input: {
    tenantId: string;
    connectionId: string;
    syncType: "leads" | "messages";
    cursorValue: string;
  },
): Promise<SyncCursorRow> {
  const res = await client.query<SyncCursorRow>(
    `INSERT INTO sync_cursors (tenant_id, connection_id, sync_type, cursor_value, last_polled_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (connection_id, sync_type)
     DO UPDATE SET
       cursor_value = EXCLUDED.cursor_value,
       last_polled_at = NOW()
     RETURNING id, tenant_id, connection_id, sync_type, cursor_value, last_polled_at`,
    [input.tenantId, input.connectionId, input.syncType, input.cursorValue],
  );
  return res.rows[0]!;
}
