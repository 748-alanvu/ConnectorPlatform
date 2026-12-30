import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool,
  migrateDownAll,
  migrateUp,
  type Pool,
} from "@connector-platform/database";

function loadLocalEnv(): void {
  const envPath = path.resolve(__dirname, "../../.env");
  if (!existsSync(envPath)) {
    return;
  }
  for (const rawLine of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env) && val) {
      process.env[key] = val;
    }
  }
}

loadLocalEnv();
const rawDbUrl = process.env.DATABASE_URL;
const DATABASE_URL = rawDbUrl && !rawDbUrl.includes("<password>") ? rawDbUrl : undefined;
const migrationsDir = path.resolve(__dirname, "../../infrastructure/migrations");

describe.skipIf(!DATABASE_URL)("Integration: SQL Migrations up -> down -> up (Real PostgreSQL)", () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 2 });
  });

  afterAll(async () => {
    await pool.end();
  });

  it("applies all migrations up, verifies tables & 6 role templates, rolls back cleanly, and re-applies up", async () => {
    // Ensure clean baseline, then apply up
    await migrateDownAll(pool, migrationsDir);
    const firstUp = await migrateUp(pool, migrationsDir);
    expect(firstUp).toHaveLength(13);

    // Verify core + RBAC tables exist
    const tablesRes = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const tableNames = new Set(tablesRes.rows.map((r) => r.table_name));
    for (const required of [
      "tenants",
      "tenant_api_keys",
      "connections",
      "connection_credentials",
      "contacts",
      "channel_identities",
      "conversations",
      "messages",
      "attachments",
      "leads",
      "provider_events",
      "canonical_events",
      "webhook_subscriptions",
      "webhook_deliveries",
      "outbound_commands",
      "sync_cursors",
      "audit_logs",
      "dead_letter_jobs",
      "sysadmin_accounts",
      "role_templates",
      "tenant_users",
      "user_permission_flags",
    ]) {
      expect(tableNames.has(required)).toBe(true);
    }

    // Verify exact 6 business roles seeded
    const rolesRes = await pool.query<{ code: string }>(
      "SELECT code FROM role_templates ORDER BY code ASC",
    );
    expect(rolesRes.rows.map((r) => r.code)).toEqual([
      "finance",
      "owner",
      "sales_manager",
      "sales_rep",
      "shareholder",
      "supervisor",
    ]);

    // Roll back all migrations cleanly
    const downVersions = await migrateDownAll(pool, migrationsDir);
    expect(downVersions).toHaveLength(13);

    const afterDownRes = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name IN ('tenants', 'contacts', 'sysadmin_accounts')`,
    );
    expect(afterDownRes.rows).toHaveLength(0);

    // Re-apply all migrations cleanly (idempotency & repeatability)
    const secondUp = await migrateUp(pool, migrationsDir);
    expect(secondUp).toHaveLength(13);
  });
});
