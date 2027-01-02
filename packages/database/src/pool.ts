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

function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

function isSupabaseHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "supabase.com" ||
    h.endsWith(".supabase.com") ||
    h === "supabase.co" ||
    h.endsWith(".supabase.co")
  );
}

function parseConnectionStringInfo(connectionString: string): {
  sanitizedConnectionString: string;
  isLocal: boolean;
  isSupabase: boolean;
  sslMode: string | null;
} {
  try {
    const parsed = new URL(connectionString);
    const isLocal = isLocalHostname(parsed.hostname);
    const isSupabase = isSupabaseHostname(parsed.hostname);
    const sslMode = parsed.searchParams.get("sslmode")?.trim().toLowerCase() ?? null;

    // In pg v8+, sslmode=require/prefer/verify-ca in the connection string makes
    // pg-connection-string overwrite PoolConfig.ssl with `{}` (rejectUnauthorized: true).
    // Remove sslmode/uselibpqcompat so our explicit PoolConfig.ssl object takes effect.
    if (sslMode && sslMode !== "disable") {
      parsed.searchParams.delete("sslmode");
      parsed.searchParams.delete("uselibpqcompat");
    }

    return {
      sanitizedConnectionString: parsed.toString(),
      isLocal,
      isSupabase,
      sslMode,
    };
  } catch {
    const lower = connectionString.toLowerCase();
    const isLocal = lower.includes("127.0.0.1") || lower.includes("localhost");
    const isSupabase = lower.includes("supabase.com") || lower.includes("supabase.co");
    const match = /[?&]sslmode=([^&]+)/i.exec(connectionString);
    const sslMode = match?.[1]?.toLowerCase() ?? null;
    const sanitizedConnectionString =
      sslMode && sslMode !== "disable"
        ? connectionString
            .replace(/([?&])(sslmode|uselibpqcompat)=[^&]*/gi, "$1")
            .replace(/[?&]+$/, "")
            .replace(/\?&/, "?")
        : connectionString;
    return { sanitizedConnectionString, isLocal, isSupabase, sslMode };
  }
}

/**
 * Resolves pg.PoolConfig with cloud/Supabase-safe SSL handling.
 * - Local hosts (`localhost` / `127.0.0.1` / `::1`) without `sslmode` connect without SSL.
 * - Remote/cloud hosts, Supabase (`*.supabase.com` / `*.supabase.co`), `sslmode=require`,
 *   or production non-local hosts default to `ssl: { rejectUnauthorized: false }` (unless a
 *   custom CA via `sslCaPath`/`DB_SSL_CA_PATH` or `DB_SSL_REJECT_UNAUTHORIZED=true` is set).
 * - Strips `sslmode` from the URL when managing SSL via `config.ssl` so pg v8+ does not
 *   clobber `rejectUnauthorized: false` with strict verification.
 */
export function resolveDatabasePoolConfig(options: DatabasePoolOptions): PoolConfig {
  const { sanitizedConnectionString, isLocal, isSupabase, sslMode } =
    parseConnectionStringInfo(options.connectionString);
  const caPath = options.sslCaPath ?? process.env.DB_SSL_CA_PATH;
  const sslDisabled = sslMode === "disable";
  const wantsSsl =
    !sslDisabled &&
    (isSupabase ||
      Boolean(sslMode) ||
      !isLocal ||
      (process.env.NODE_ENV === "production" && !isLocal));

  let sslConfig: PoolConfig["ssl"];
  if (wantsSsl) {
    if (caPath) {
      sslConfig = {
        rejectUnauthorized: true,
        ca: readFileSync(caPath, "utf8"),
      };
    } else {
      const rejectUnauthorized =
        options.sslRejectUnauthorized !== undefined
          ? options.sslRejectUnauthorized
          : process.env.DB_SSL_REJECT_UNAUTHORIZED === "true";
      sslConfig = { rejectUnauthorized };
    }
  }

  return {
    connectionString: wantsSsl ? sanitizedConnectionString : options.connectionString,
    max: options.max ?? Number(process.env.DB_POOL_MAX ?? 5),
    idleTimeoutMillis:
      options.idleTimeoutMillis ?? Number(process.env.DB_IDLE_TIMEOUT_MS ?? 30_000),
    connectionTimeoutMillis:
      options.connectionTimeoutMillis ?? Number(process.env.DB_CONNECTION_TIMEOUT_MS ?? 5_000),
    ...(sslConfig ? { ssl: sslConfig } : {}),
  };
}

/**
 * Creates a lightweight pg.Pool tuned for Oracle VM (1 GB RAM) + Supabase Supavisor transaction pooling.
 */
export function createDatabasePool(options: DatabasePoolOptions): Pool {
  return new Pool(resolveDatabasePoolConfig(options));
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
  /**
   * Additional transaction-local PostgreSQL settings (`set_config(k, v, true)`)
   * batched together with `app.current_tenant_id` in a single SQL round-trip.
   */
  localConfigs?: ReadonlyArray<readonly [string, string]>;
}

/**
 * Executes a callback inside an explicit PostgreSQL transaction with
 * `SET LOCAL app.current_tenant_id = '<tenant_uuid>'` (via `set_config(..., true)`),
 * batching any additional transaction-local settings in a single round-trip.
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

  const configKeys: string[] = ["app.current_tenant_id"];
  const configValues: string[] = [tenantId];
  if (options.localConfigs) {
    for (const [k, v] of options.localConfigs) {
      configKeys.push(k);
      configValues.push(v);
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (options.enforceAppRole) {
      await client.query("SET LOCAL ROLE connector_app");
    }
    if (configKeys.length === 1) {
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    } else {
      await client.query(
        "SELECT set_config(k, v, true) FROM unnest($1::text[], $2::text[]) AS t(k, v)",
        [configKeys, configValues],
      );
    }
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
