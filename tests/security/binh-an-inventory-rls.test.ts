import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool,
  migrateUp,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import {
  BINH_AN_TENANT_ID,
  pgGetNxtReport,
  withInventoryActorTransaction,
} from "@connector-platform/inventory";

function loadLocalEnv(): void {
  const envPath = path.resolve(__dirname, "../../.env");
  if (!existsSync(envPath)) return;
  for (const rawLine of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env) && val) process.env[key] = val;
  }
}

loadLocalEnv();
const rawDbUrl = process.env.DATABASE_URL;
const DATABASE_URL = rawDbUrl && !rawDbUrl.includes("<password>") ? rawDbUrl : undefined;
const migrationsDir = path.resolve(__dirname, "../../infrastructure/migrations");

const INVENTORY_RLS_TABLES = [
  "sys_config",
  "roles",
  "permissions",
  "role_permissions",
  "inventory_users",
  "warehouses",
  "storage_locations",
  "suppliers",
  "products",
  "unit_conversions",
  "inventory_rolls",
  "stock_balances",
  "inventory_documents",
  "inventory_document_items",
  "orders",
  "order_items",
  "stock_movements",
  "refunds",
  "inventory_audit_logs",
  "cost_recalc_jobs",
] as const;

describe.skipIf(!DATABASE_URL)(
  "Security (Real DB): Binh An Inventory FORCE RLS, JWT org_id Fallback, warehouse_id Isolation, Cost Masking & State Guards",
  () => {
    const TENANT_B = randomUUID();
    const WH_2 = randomUUID();
    const LOC_2 = randomUUID();
    let pool: Pool;
    let testStaffId: string;
    let testDocId: string;
    let testOrderId: string;

    beforeAll(async () => {
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 3 });
      await migrateUp(pool, migrationsDir);

      // Seed Tenant B + second warehouse in Binh An tenant for isolation tests
      await pool.query(
        `INSERT INTO tenants (id, name, status) VALUES ($1, 'Isolated Tenant B', 'active') ON CONFLICT (id) DO NOTHING`,
        [TENANT_B],
      );
      await withTenantTransaction(pool, BINH_AN_TENANT_ID, async (client) => {
        await client.query(
          `INSERT INTO warehouses (id, tenant_id, code, name, is_default, is_active)
           VALUES ($1, $2, 'KHO_TEST_2', 'Kho Phụ Test 2', FALSE, TRUE)
           ON CONFLICT (tenant_id, code) DO NOTHING`,
          [WH_2, BINH_AN_TENANT_ID],
        );
        await client.query(
          `INSERT INTO storage_locations (location_id, tenant_id, warehouse_id, location_code, location_type)
           VALUES ($1, $2, $3, 'WH2-DEFAULT', 'DEFAULT')
           ON CONFLICT (warehouse_id, location_code) DO NOTHING`,
          [LOC_2, BINH_AN_TENANT_ID, WH_2],
        );

        const roleRes = await client.query<{ id: string }>(
          `SELECT id FROM roles WHERE tenant_id = $1 AND code = 'WAREHOUSE_STAFF'`,
          [BINH_AN_TENANT_ID],
        );
        const uRes = await client.query<{ id: string }>(
          `INSERT INTO inventory_users (tenant_id, full_name, account_identifier, role_id, status)
           VALUES ($1, 'RLS Staff Probe', $2, $3, 'ACTIVE')
           RETURNING id`,
          [BINH_AN_TENANT_ID, `rls-staff-${Date.now()}@binhan.local`, roleRes.rows[0]!.id],
        );
        testStaffId = uRes.rows[0]!.id;

        // Seed a CONFIRMED inbound document & PROCESSING order to test DB state guard trigger
        const docRes = await client.query<{ id: string }>(
          `INSERT INTO inventory_documents (tenant_id, document_no, doc_type, doc_status, warehouse_id)
           VALUES ($1, $2, 'INBOUND', 'CONFIRMED', '00000000-0000-0000-0000-000000000101')
           RETURNING id`,
          [BINH_AN_TENANT_ID, `PN-RLS-${Date.now()}`],
        );
        testDocId = docRes.rows[0]!.id;

        const ordRes = await client.query<{ id: string }>(
          `INSERT INTO orders (tenant_id, order_no, order_status, fulfillment_status, payment_status, customer_name, customer_phone)
           VALUES ($1, $2, 'PROCESSING', 'PICKING', 'UNPAID', 'KH RLS Test', '0900000000')
           RETURNING id`,
          [BINH_AN_TENANT_ID, `DH-RLS-${Date.now()}`],
        );
        testOrderId = ordRes.rows[0]!.id;
      });
    }, 30_000);

    afterAll(async () => {
      if (pool) {
        await pool.query("DELETE FROM tenants WHERE id = $1", [TENANT_B]).catch(() => {});
        await withTenantTransaction(pool, BINH_AN_TENANT_ID, async (client) => {
          await client.query("SELECT set_config('app.inv_rpc_bypass_guard', 'true', true)");
          if (testDocId) await client.query("DELETE FROM inventory_documents WHERE id = $1", [testDocId]);
          if (testOrderId) await client.query("DELETE FROM orders WHERE id = $1", [testOrderId]);
          await client.query("DELETE FROM storage_locations WHERE location_id = $1", [LOC_2]);
          await client.query("DELETE FROM warehouses WHERE id = $1", [WH_2]);
        }).catch(() => {});
        await pool.end();
      }
    });

    it("enforces ENABLE + FORCE ROW LEVEL SECURITY on all 20 inventory tables under connector_app", async () => {
      const res = await pool.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
         WHERE relnamespace = 'public'::regnamespace
           AND relname = ANY($1::text[])`,
        [INVENTORY_RLS_TABLES],
      );
      expect(res.rows).toHaveLength(INVENTORY_RLS_TABLES.length);
      for (const row of res.rows) {
        expect(row.relrowsecurity, `RLS disabled on ${row.relname}`).toBe(true);
        expect(row.relforcerowsecurity, `FORCE RLS disabled on ${row.relname}`).toBe(true);
      }
    });

    it("supports Supabase Auth JWT org_id + warehouse_id fallback and isolates cross-tenant & cross-warehouse rows", async () => {
      // 1. Tenant B sees 0 products from Binh An
      await withTenantTransaction(
        pool,
        TENANT_B,
        async (client) => {
          const prods = await client.query("SELECT id FROM products");
          expect(prods.rows).toHaveLength(0);
        },
        { enforceAppRole: true },
      );

      // 2. Supabase JWT fallback (request.jwt.claims with org_id + warehouse_id) without app.current_tenant_id
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE connector_app");
        await client.query(
          "SELECT set_config('request.jwt.claims', $1, true)",
          [JSON.stringify({ org_id: BINH_AN_TENANT_ID, warehouse_id: WH_2 })],
        );
        const locs = await client.query<{ location_code: string }>(
          "SELECT location_code FROM storage_locations",
        );
        expect(locs.rows.map((r) => r.location_code)).toEqual(["WH2-DEFAULT"]);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    });

    it("masks all cost & valuation columns at DB RPC layer (rpc_get_nxt_report) for SALES and WAREHOUSE_STAFF", async () => {
      const salesRows = await pgGetNxtReport({
        pool,
        tenantId: BINH_AN_TENANT_ID,
        actor: { userId: "sales-probe", role: "SALES" },
        txOptions: { enforceAppRole: true },
      });
      expect(salesRows.length).toBeGreaterThan(0);
      for (const r of salesRows) {
        expect("unit_cost" in r).toBe(false);
        expect("opening_val" in r).toBe(false);
        expect("inbound_val" in r).toBe(false);
        expect("outbound_val" in r).toBe(false);
        expect("closing_val" in r).toBe(false);
      }

      const staffRows = await pgGetNxtReport({
        pool,
        tenantId: BINH_AN_TENANT_ID,
        actor: { userId: "staff-probe", role: "WAREHOUSE_STAFF" },
        txOptions: { enforceAppRole: true },
      });
      expect(staffRows.length).toBeGreaterThan(0);
      expect("unit_cost" in staffRows[0]!).toBe(false);

      const ownerRows = await pgGetNxtReport({
        pool,
        tenantId: BINH_AN_TENANT_ID,
        actor: { userId: "owner-probe", role: "OWNER" },
        txOptions: { enforceAppRole: true },
      });
      expect("unit_cost" in ownerRows[0]!).toBe(true);
      expect("closing_val" in ownerRows[0]!).toBe(true);
    });

    it("blocks direct UPDATE/DELETE on non-NEW documents and orders via DB trigger when lacking *_approve permission", async () => {
      await expect(
        withInventoryActorTransaction(
          {
            pool,
            tenantId: BINH_AN_TENANT_ID,
            actor: { userId: testStaffId, role: "WAREHOUSE_STAFF" },
            txOptions: { enforceAppRole: true },
          },
          async (client) => {
            await client.query("UPDATE inventory_documents SET note = 'hacked' WHERE id = $1", [testDocId]);
          },
        ),
      ).rejects.toThrow(/STATE_GUARD_VIOLATION/);

      await expect(
        withInventoryActorTransaction(
          {
            pool,
            tenantId: BINH_AN_TENANT_ID,
            actor: { userId: "sales-probe", role: "SALES" },
            txOptions: { enforceAppRole: true },
          },
          async (client) => {
            await client.query("DELETE FROM orders WHERE id = $1", [testOrderId]);
          },
        ),
      ).rejects.toThrow(/STATE_GUARD_VIOLATION/);
    });

    it("enforces real-time session_version revocation when locking user and blocks hard DELETE on inventory_users", async () => {
      // Active user with session_version=1 has inbound.create
      const beforeLock = await withInventoryActorTransaction(
        {
          pool,
          tenantId: BINH_AN_TENANT_ID,
          actor: { userId: testStaffId, role: "WAREHOUSE_STAFF", sessionVersion: 1 },
          txOptions: { enforceAppRole: true },
        },
        async (client) => {
          const res = await client.query<{ ok: boolean }>("SELECT inv_has_permission('inbound.create') AS ok");
          return res.rows[0]?.ok;
        },
      );
      expect(beforeLock).toBe(true);

      // Lock user -> bumps session_version to 2 automatically
      await withTenantTransaction(pool, BINH_AN_TENANT_ID, async (client) => {
        await client.query("UPDATE inventory_users SET status = 'LOCKED' WHERE id = $1", [testStaffId]);
      });

      const afterLock = await withInventoryActorTransaction(
        {
          pool,
          tenantId: BINH_AN_TENANT_ID,
          actor: { userId: testStaffId, role: "WAREHOUSE_STAFF", sessionVersion: 1 },
          txOptions: { enforceAppRole: true },
        },
        async (client) => {
          const res = await client.query<{ ok: boolean }>("SELECT inv_has_permission('inbound.create') AS ok");
          return res.rows[0]?.ok;
        },
      );
      expect(afterLock).toBe(false);

      // Hard delete on inventory_users must be blocked
      await expect(
        withTenantTransaction(pool, BINH_AN_TENANT_ID, async (client) => {
          await client.query("DELETE FROM inventory_users WHERE id = $1", [testStaffId]);
        }),
      ).rejects.toThrow(/USER_HARD_DELETE_FORBIDDEN/);
    });
  },
);
