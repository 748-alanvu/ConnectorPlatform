import type { Pool, PoolClient } from "pg";

export interface ResolvedApiKeyAuth {
  api_key_id: string;
  tenant_id: string;
  scopes: string[];
  status: string;
  expires_at: Date | null;
}

/**
 * Calls SECURITY DEFINER function `public.resolve_api_key_auth` (migration 0006)
 * so NOBYPASSRLS role `connector_app` can determine tenant_id before opening withTenantTransaction.
 */
export async function resolveApiKeyAuthByHash(
  pool: Pool,
  keyHash: string,
  options: { enforceAppRole?: boolean } = {},
): Promise<ResolvedApiKeyAuth | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (options.enforceAppRole) {
      await client.query("SET LOCAL ROLE connector_app");
    }
    const res = await client.query<ResolvedApiKeyAuth>(
      "SELECT api_key_id, tenant_id, scopes, status, expires_at FROM public.resolve_api_key_auth($1)",
      [keyHash],
    );
    await client.query("COMMIT");
    return res.rows[0] ?? null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function touchApiKeyLastUsed(
  client: PoolClient,
  tenantId: string,
  apiKeyId: string,
): Promise<void> {
  await client.query(
    `UPDATE tenant_api_keys
     SET last_used_at = NOW(), updated_at = NOW()
     WHERE tenant_id = $1 AND id = $2`,
    [tenantId, apiKeyId],
  );
}

export interface TenantApiKeyRow {
  id: string;
  tenant_id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  status: string;
  last_used_at: Date | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}

export async function listTenantApiKeys(
  client: PoolClient,
  tenantId: string,
): Promise<TenantApiKeyRow[]> {
  const res = await client.query<TenantApiKeyRow>(
    `SELECT id, tenant_id, name, key_prefix, scopes, status,
            last_used_at, expires_at, revoked_at, created_at
     FROM tenant_api_keys
     WHERE tenant_id = $1
     ORDER BY created_at DESC`,
    [tenantId],
  );
  return res.rows;
}

export async function createTenantApiKeyRecord(
  client: PoolClient,
  input: {
    tenantId: string;
    name: string;
    keyPrefix: string;
    keyHash: string;
    scopes: string[];
    expiresAt?: Date | null;
  },
): Promise<TenantApiKeyRow> {
  const res = await client.query<TenantApiKeyRow>(
    `INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, status, expires_at)
     VALUES ($1, $2, $3, $4, $5::text[], 'active', $6)
     RETURNING id, tenant_id, name, key_prefix, scopes, status,
               last_used_at, expires_at, revoked_at, created_at`,
    [
      input.tenantId,
      input.name,
      input.keyPrefix,
      input.keyHash,
      input.scopes,
      input.expiresAt ?? null,
    ],
  );
  return res.rows[0]!;
}

export async function revokeTenantApiKey(
  client: PoolClient,
  tenantId: string,
  apiKeyId: string,
): Promise<TenantApiKeyRow | null> {
  const res = await client.query<TenantApiKeyRow>(
    `UPDATE tenant_api_keys
     SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
     WHERE tenant_id = $1 AND id = $2
     RETURNING id, tenant_id, name, key_prefix, scopes, status,
               last_used_at, expires_at, revoked_at, created_at`,
    [tenantId, apiKeyId],
  );
  return res.rows[0] ?? null;
}
