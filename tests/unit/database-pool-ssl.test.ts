import { describe, expect, it, vi } from "vitest";
import {
  createDatabasePool,
  resolveDatabasePoolConfig,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";

describe("Database Pool SSL Configuration (Supabase pooler & pg v8+)", () => {
  it("strips sslmode=require and sets ssl.rejectUnauthorized=false for Supabase pooler URLs", async () => {
    const rawUrl =
      "postgresql://postgres.projref:secret@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?pgbouncer=true&sslmode=require";
    const config = resolveDatabasePoolConfig({ connectionString: rawUrl });

    expect(config.ssl).toEqual({ rejectUnauthorized: false });
    expect(config.connectionString).toContain("pgbouncer=true");
    expect(config.connectionString).not.toContain("sslmode=");

    // Verify pg v8+ ConnectionParameters preserves rejectUnauthorized: false instead of clobbering to {}
    const pool = createDatabasePool({ connectionString: rawUrl });
    try {
      expect(pool.options.ssl).toEqual({ rejectUnauthorized: false });
      expect(pool.options.connectionString).not.toContain("sslmode=");
    } finally {
      await pool.end();
    }
  });

  it("enables ssl.rejectUnauthorized=false for supabase.co and other remote hosts without sslmode", () => {
    const supabaseDirect = resolveDatabasePoolConfig({
      connectionString: "postgresql://postgres:secret@db.projref.supabase.co:5432/postgres",
    });
    expect(supabaseDirect.ssl).toEqual({ rejectUnauthorized: false });

    const remoteHost = resolveDatabasePoolConfig({
      connectionString: "postgresql://user:pass@db.example.com:5432/app",
    });
    expect(remoteHost.ssl).toEqual({ rejectUnauthorized: false });
  });

  it("keeps SSL disabled for localhost/127.0.0.1 unless sslmode=require is explicitly present", () => {
    const localDefault = resolveDatabasePoolConfig({
      connectionString: "postgresql://postgres:postgres@localhost:5432/connector",
    });
    expect(localDefault.ssl).toBeUndefined();

    const localSslRequire = resolveDatabasePoolConfig({
      connectionString: "postgresql://postgres:postgres@127.0.0.1:5432/connector?sslmode=require",
    });
    expect(localSslRequire.ssl).toEqual({ rejectUnauthorized: false });
    expect(localSslRequire.connectionString).not.toContain("sslmode=");

    const remoteDisabled = resolveDatabasePoolConfig({
      connectionString: "postgresql://user:pass@db.example.com:5432/app?sslmode=disable",
    });
    expect(remoteDisabled.ssl).toBeUndefined();
  });

  it("honors explicit sslRejectUnauthorized=true override", () => {
    const strict = resolveDatabasePoolConfig({
      connectionString:
        "postgresql://postgres:secret@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?sslmode=require",
      sslRejectUnauthorized: true,
    });
    expect(strict.ssl).toEqual({ rejectUnauthorized: true });
    expect(strict.connectionString).not.toContain("sslmode=");
  });

  it("batches tenant_id and actor localConfigs into a single set_config SQL round-trip while enforcing connector_app role", async () => {
    const executed: Array<{ sql: string; params?: unknown[] }> = [];
    const mockClient = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        executed.push({ sql, params });
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const mockPool = {
      connect: vi.fn(async () => mockClient),
    } as unknown as Pool;

    const tenantId = "00000000-0000-0000-0000-000000000001";
    const result = await withTenantTransaction(
      mockPool,
      tenantId,
      async (client) => {
        await client.query("SELECT 1");
        return "ok";
      },
      {
        enforceAppRole: true,
        localConfigs: [
          ["app.current_warehouse_id", "00000000-0000-0000-0000-000000000101"],
          ["app.current_user_id", "00000000-0000-0000-0000-000000000301"],
          ["app.current_user_role", "OWNER"],
          ["app.current_session_version", "2"],
        ],
      },
    );

    expect(result).toBe("ok");
    expect(executed.map((e) => e.sql)).toEqual([
      "BEGIN",
      "SET LOCAL ROLE connector_app",
      "SELECT set_config(k, v, true) FROM unnest($1::text[], $2::text[]) AS t(k, v)",
      "SELECT 1",
      "COMMIT",
    ]);
    expect(executed[2]?.params).toEqual([
      [
        "app.current_tenant_id",
        "app.current_warehouse_id",
        "app.current_user_id",
        "app.current_user_role",
        "app.current_session_version",
      ],
      [
        tenantId,
        "00000000-0000-0000-0000-000000000101",
        "00000000-0000-0000-0000-000000000301",
        "OWNER",
        "2",
      ],
    ]);
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });
});
