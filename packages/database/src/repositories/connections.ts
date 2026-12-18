import type { Pool, PoolClient } from "pg";

export interface ConnectionRow {
  id: string;
  tenant_id: string;
  provider: string;
  account_identifier: string;
  status: string;
  metadata: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

export interface ConnectionCredentialRow {
  connection_id: string;
  tenant_id: string;
  encrypted_access_token: string;
  encrypted_refresh_token: string | null;
  token_expires_at: Date | null;
  encrypted_webhook_secret: string | null;
  encryption_key_version: string;
  updated_at: Date;
}

export interface ResolvedWebhookConnection {
  connection_id: string;
  tenant_id: string;
  status: string;
}

/**
 * Calls SECURITY DEFINER function `public.resolve_webhook_connection` (migration 0006)
 * to map `(provider, account_identifier)` -> `(connection_id, tenant_id)` safely.
 */
export async function resolveWebhookConnectionLookup(
  pool: Pool,
  provider: string,
  accountIdentifier: string,
  options: { enforceAppRole?: boolean } = {},
): Promise<ResolvedWebhookConnection | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (options.enforceAppRole) {
      await client.query("SET LOCAL ROLE connector_app");
    }
    const res = await client.query<ResolvedWebhookConnection>(
      "SELECT connection_id, tenant_id, status FROM public.resolve_webhook_connection($1, $2)",
      [provider, accountIdentifier],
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

export interface CreateConnectionInput {
  id?: string;
  tenantId: string;
  provider: string;
  accountIdentifier: string;
  metadata: Record<string, unknown>;
  encryptedAccessToken: string;
  encryptedRefreshToken?: string | null;
  encryptedWebhookSecret?: string | null;
  tokenExpiresAt?: Date | null;
  encryptionKeyVersion: string;
}

export async function createConnectionWithCredentials(
  client: PoolClient,
  input: CreateConnectionInput,
): Promise<ConnectionRow> {
  const connRes = await client.query<ConnectionRow>(
    `INSERT INTO connections (id, tenant_id, provider, account_identifier, status, metadata)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, 'active', $5::jsonb)
     RETURNING id, tenant_id, provider, account_identifier, status, metadata, created_at, updated_at`,
    [
      input.id ?? null,
      input.tenantId,
      input.provider,
      input.accountIdentifier,
      JSON.stringify(input.metadata),
    ],
  );
  const connection = connRes.rows[0]!;

  await client.query(
    `INSERT INTO connection_credentials (
       connection_id, tenant_id, encrypted_access_token, encrypted_refresh_token,
       token_expires_at, encrypted_webhook_secret, encryption_key_version
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      connection.id,
      input.tenantId,
      input.encryptedAccessToken,
      input.encryptedRefreshToken ?? null,
      input.tokenExpiresAt ?? null,
      input.encryptedWebhookSecret ?? null,
      input.encryptionKeyVersion,
    ],
  );

  return connection;
}

export async function listConnections(
  client: PoolClient,
  tenantId: string,
  options: { cursor?: string; limit: number },
): Promise<ConnectionRow[]> {
  if (options.cursor) {
    const res = await client.query<ConnectionRow>(
      `SELECT id, tenant_id, provider, account_identifier, status, metadata, created_at, updated_at
       FROM connections
       WHERE tenant_id = $1 AND id > $2::uuid
       ORDER BY id ASC
       LIMIT $3`,
      [tenantId, options.cursor, options.limit],
    );
    return res.rows;
  }

  const res = await client.query<ConnectionRow>(
    `SELECT id, tenant_id, provider, account_identifier, status, metadata, created_at, updated_at
     FROM connections
     WHERE tenant_id = $1
     ORDER BY id ASC
     LIMIT $2`,
    [tenantId, options.limit],
  );
  return res.rows;
}

export async function getConnectionById(
  client: PoolClient,
  tenantId: string,
  connectionId: string,
): Promise<ConnectionRow | null> {
  const res = await client.query<ConnectionRow>(
    `SELECT id, tenant_id, provider, account_identifier, status, metadata, created_at, updated_at
     FROM connections
     WHERE tenant_id = $1 AND id = $2`,
    [tenantId, connectionId],
  );
  return res.rows[0] ?? null;
}

export async function getConnectionCredentials(
  client: PoolClient,
  tenantId: string,
  connectionId: string,
): Promise<ConnectionCredentialRow | null> {
  const res = await client.query<ConnectionCredentialRow>(
    `SELECT connection_id, tenant_id, encrypted_access_token, encrypted_refresh_token,
            token_expires_at, encrypted_webhook_secret, encryption_key_version, updated_at
     FROM connection_credentials
     WHERE tenant_id = $1 AND connection_id = $2`,
    [tenantId, connectionId],
  );
  return res.rows[0] ?? null;
}

export async function updateConnectionCredentials(
  client: PoolClient,
  input: {
    tenantId: string;
    connectionId: string;
    encryptedAccessToken: string;
    encryptedRefreshToken?: string | null;
    encryptedWebhookSecret?: string | null;
    tokenExpiresAt?: Date | null;
    encryptionKeyVersion: string;
  },
): Promise<ConnectionRow | null> {
  const connRes = await client.query<ConnectionRow>(
    `UPDATE connections
     SET status = 'active', updated_at = NOW()
     WHERE tenant_id = $1 AND id = $2
     RETURNING id, tenant_id, provider, account_identifier, status, metadata, created_at, updated_at`,
    [input.tenantId, input.connectionId],
  );
  const updated = connRes.rows[0];
  if (!updated) {
    return null;
  }

  await client.query(
    `UPDATE connection_credentials
     SET encrypted_access_token = $3,
         encrypted_refresh_token = COALESCE($4, encrypted_refresh_token),
         encrypted_webhook_secret = COALESCE($5, encrypted_webhook_secret),
         token_expires_at = COALESCE($6, token_expires_at),
         encryption_key_version = $7,
         updated_at = NOW()
     WHERE tenant_id = $1 AND connection_id = $2`,
    [
      input.tenantId,
      input.connectionId,
      input.encryptedAccessToken,
      input.encryptedRefreshToken ?? null,
      input.encryptedWebhookSecret ?? null,
      input.tokenExpiresAt ?? null,
      input.encryptionKeyVersion,
    ],
  );

  return updated;
}

export async function updateConnectionStatus(
  client: PoolClient,
  tenantId: string,
  connectionId: string,
  status: string,
): Promise<void> {
  await client.query(
    `UPDATE connections SET status = $3, updated_at = NOW()
     WHERE tenant_id = $1 AND id = $2`,
    [tenantId, connectionId, status],
  );
}
