import { readFileSync } from "node:fs";
import { Pool, type PoolClient, type PoolConfig } from "pg";

export type { Pool, PoolClient, PoolConfig };

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DatabasePoolOptions {
  connectionString: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  sslRejectUnauthorized?: boolean;
  sslCaPath?: string;
}

function isLocalConnectionString(connectionString: string): boolean {
  return (
    connectionString.includes("127.0.0.1") ||
    connectionString.includes("localhost")
  );
}

/**
 * Creates a lightweight pg.Pool tuned for Oracle VM (1 GB RAM) + Supabase Supavisor transaction pooling.
 */
export function createDatabasePool(options: DatabasePoolOptions): Pool {
  const isLocal = isLocalConnectionString(options.connectionString);
  const caPath = options.sslCaPath ?? process.env.DB_SSL_CA_PATH;
  const sslConfig = isLocal
    ? undefined
    : caPath
      ? {
          rejectUnauthorized: true,
          ca: readFileSync(caPath, "utf8"),
        }
      : {
          rejectUnauthorized:
            options.sslRejectUnauthorized ??
            process.env.DB_SSL_REJECT_UNAUTHORIZED !== "false",
        };

  const config: PoolConfig = {
    connectionString: options.connectionString,
    max: options.max ?? Number(process.env.DB_POOL_MAX ?? 5),
    idleTimeoutMillis:
      options.idleTimeoutMillis ?? Number(process.env.DB_IDLE_TIMEOUT_MS ?? 30_000),
    connectionTimeoutMillis:
      options.connectionTimeoutMillis ?? Number(process.env.DB_CONNECTION_TIMEOUT_MS ?? 5_000),
    ...(sslConfig ? { ssl: sslConfig } : {}),
  };

  return new Pool(config);
}

export function assertValidUuid(value: string, label = "UUID"): void {
  if (!UUID_REGEX.test(value)) {
    throw new Error(`Invalid ${label}: expected canonical UUID format.`);
  }
}

export interface TenantTransactionOptions {
  /**
   * When true, issues `SET LOCAL ROLE connector_app` inside the transaction.
   * Useful for negative RLS verification when connecting via an admin role.
   */
  enforceAppRole?: boolean;
}

/**
 * Executes a callback inside an explicit PostgreSQL transaction with
 * `SET LOCAL app.current_tenant_id = '<tenant_uuid>'` (via `set_config(..., true)`).
 * Fully compatible with Supavisor / PgBouncer transaction pooling — context is
 * automatically cleared on COMMIT or ROLLBACK, preventing cross-request leakage.
 */
export async function withTenantTransaction<T>(
  pool: Pool,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
  options: TenantTransactionOptions = {},
): Promise<T> {
  assertValidUuid(tenantId, "tenantId");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (options.enforceAppRole) {
      await client.query("SET LOCAL ROLE connector_app");
    }
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Executes a callback inside a SysAdmin-scoped explicit transaction.
 * Sets `app.current_actor_scope = 'sysadmin'` locally for the transaction only.
 */
export async function withSysAdminTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  options: TenantTransactionOptions = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (options.enforceAppRole) {
      await client.query("SET LOCAL ROLE connector_app");
    }
    await client.query("SELECT set_config('app.current_actor_scope', 'sysadmin', true)");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Acquires transaction-scoped PostgreSQL Advisory Lock for atomic single-use
 * OAuth refresh token rotation (e.g., Zalo OAuth v4) per Spec Section 10.3.
 */
export async function acquireConnectionTokenLock(
  client: PoolClient,
  connectionId: string,
): Promise<void> {
  assertValidUuid(connectionId, "connectionId");
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtext('conn_token_' || $1::text))",
    [connectionId],
  );
}

export async function checkDatabaseHealth(pool: Pool): Promise<boolean> {
  try {
    const res = await pool.query<{ ok: number }>("SELECT 1 AS ok");
    return res.rows[0]?.ok === 1;
  } catch {
    return false;
  }
}
