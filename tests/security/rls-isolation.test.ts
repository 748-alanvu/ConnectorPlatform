import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool,
  migrateUp,
  withSysAdminTransaction,
  withTenantTransaction,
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

const TENANT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TENANT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe.skipIf(!DATABASE_URL)(
  "Security: Negative RLS Multi-Tenant & SysAdmin Isolation (NOBYPASSRLS)",
  () => {
    let adminPool: Pool;
    let singleConnPool: Pool;

    beforeAll(async () => {
      adminPool = createDatabasePool({ connectionString: DATABASE_URL!, max: 2 });
      singleConnPool = createDatabasePool({ connectionString: DATABASE_URL!, max: 1 });
      await migrateUp(adminPool, migrationsDir);

      // Seed two isolated tenants + contacts + sysadmin record via admin connection
      await adminPool.query(
        `INSERT INTO tenants (id, name) VALUES ($1, 'Tenant A'), ($2, 'Tenant B')
         ON CONFLICT (id) DO NOTHING`,
        [TENANT_A, TENANT_B],
      );
      await adminPool.query("DELETE FROM contacts WHERE tenant_id IN ($1, $2)", [
        TENANT_A,
        TENANT_B,
      ]);
      await adminPool.query(
        `INSERT INTO contacts (tenant_id, display_name, primary_phone)
         VALUES ($1, 'Contact A', '+84900000001'), ($2, 'Contact B', '+84900000002')`,
        [TENANT_A, TENANT_B],
      );
      await adminPool.query(
        `INSERT INTO sysadmin_accounts (email, display_name, password_hash)
         VALUES ('rls-test-sysadmin@internal.local', 'Hidden SysAdmin', 'hashed_pw')
         ON CONFLICT (email) DO NOTHING`,
      );
    });

    afterAll(async () => {
      await adminPool.query("DELETE FROM tenants WHERE id IN ($1, $2)", [TENANT_A, TENANT_B]);
      await adminPool.query(
        "DELETE FROM sysadmin_accounts WHERE email = 'rls-test-sysadmin@internal.local'",
      );
      await singleConnPool.end();
      await adminPool.end();
    });

    it("confirms connector_app role has NOBYPASSRLS & NOSUPERUSER and tables have FORCE RLS", async () => {
      const roleRes = await adminPool.query<{
        rolbypassrls: boolean;
        rolsuper: boolean;
      }>("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'connector_app'");
      expect(roleRes.rows).toHaveLength(1);
      expect(roleRes.rows[0]?.rolbypassrls).toBe(false);
      expect(roleRes.rows[0]?.rolsuper).toBe(false);

      const rlsRes = await adminPool.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
         WHERE relnamespace = 'public'::regnamespace
           AND relname IN ('tenants', 'tenant_api_keys', 'contacts', 'messages', 'provider_events', 'tenant_users', 'sysadmin_accounts', 'role_templates')`,
      );
      expect(rlsRes.rows).toHaveLength(8);
      for (const row of rlsRes.rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }
    });

    it("prevents Tenant A from reading, updating, deleting, or inserting Tenant B data", async () => {
      await withTenantTransaction(
        singleConnPool,
        TENANT_A,
        async (client) => {
          const rows = await client.query<{ tenant_id: string; display_name: string }>(
            "SELECT tenant_id, display_name FROM contacts",
          );
          expect(rows.rows).toHaveLength(1);
          expect(rows.rows[0]?.tenant_id).toBe(TENANT_A);

          const updateRes = await client.query(
            "UPDATE contacts SET display_name = 'Hacked' WHERE tenant_id = $1",
            [TENANT_B],
          );
          expect(updateRes.rowCount).toBe(0);

          const deleteRes = await client.query("DELETE FROM contacts WHERE tenant_id = $1", [
            TENANT_B,
          ]);
          expect(deleteRes.rowCount).toBe(0);

          // Cross-tenant INSERT must fail RLS WITH CHECK policy
          await expect(
            client.query(
              "INSERT INTO contacts (tenant_id, display_name) VALUES ($1, 'Injected')",
              [TENANT_B],
            ),
          ).rejects.toThrow();
        },
        { enforceAppRole: true },
      );
    });

    it("guarantees zero tenant context leakage across sequential transactions on a single pooled connection", async () => {
      // 1. Query as Tenant A
      const countA = await withTenantTransaction(
        singleConnPool,
        TENANT_A,
        async (client) => {
          const res = await client.query("SELECT id FROM contacts");
          return res.rowCount ?? 0;
        },
        { enforceAppRole: true },
      );
      expect(countA).toBe(1);

      // 2. Immediately reuse the EXACT SAME connection without setting app.current_tenant_id
      const client = await singleConnPool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE connector_app");
        const bareRes = await client.query("SELECT id FROM contacts");
        expect(bareRes.rows).toHaveLength(0);
        await client.query("COMMIT");
      } finally {
        client.release();
      }

      // 3. Query as Tenant B -> sees only Tenant B
      const namesB = await withTenantTransaction(
        singleConnPool,
        TENANT_B,
        async (c) => {
          const res = await c.query<{ display_name: string }>(
            "SELECT display_name FROM contacts",
          );
          return res.rows.map((r) => r.display_name);
        },
        { enforceAppRole: true },
      );
      expect(namesB).toEqual(["Contact B"]);
    });

    it("hides sysadmin_accounts from tenant sessions and blocks SysAdmin in role_templates (OQ-12)", async () => {
      await withTenantTransaction(
        singleConnPool,
        TENANT_A,
        async (client) => {
          const sysadmins = await client.query("SELECT id FROM sysadmin_accounts");
          expect(sysadmins.rows).toHaveLength(0);

          const roles = await client.query<{ code: string }>("SELECT code FROM role_templates");
          expect(roles.rows).toHaveLength(6);
          expect(roles.rows.some((r) => r.code.toLowerCase().includes("sysadmin"))).toBe(false);
        },
        { enforceAppRole: true },
      );

      // SysAdmin scope CAN read sysadmin_accounts
      const sysAdminCount = await withSysAdminTransaction(
        singleConnPool,
        async (client) => {
          const res = await client.query(
            "SELECT id FROM sysadmin_accounts WHERE email = 'rls-test-sysadmin@internal.local'",
          );
          return res.rowCount ?? 0;
        },
        { enforceAppRole: true },
      );
      expect(sysAdminCount).toBe(1);

      // DB CHECK constraint forbids inserting 'sysadmin' into business role_templates
      await expect(
        adminPool.query(
          "INSERT INTO role_templates (code, display_name) VALUES ('sysadmin', 'SysAdmin')",
        ),
      ).rejects.toThrow();
    });
  },
);
