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
  "disposal_hold_lots",
  "daily_inventory_snapshots",
  "inventory_job_runs",
  "retroactive_approval_requests",
  "inventory_sysadmin_accounts",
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

    it("enforces ENABLE + FORCE ROW LEVEL SECURITY on all 25 inventory tables under connector_app", async () => {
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

      // Suspend user -> bumps session_version to 2 automatically
      await withTenantTransaction(pool, BINH_AN_TENANT_ID, async (client) => {
        await client.query("UPDATE inventory_users SET status = 'SUSPENDED' WHERE id = $1", [testStaffId]);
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

    it("blocks PENDING_APPROVAL Gmail users from all inventory tables via RLS and grants exact role/warehouse access after Admin approval", async () => {
      const pendingAuthUid = randomUUID();
      const rejectAuthUid = randomUUID();
      const ts = Date.now();
      const pendingEmail = `pending.${ts}@gmail.com`;
      const rejectEmail = `reject.${ts}@gmail.com`;
      const defaultWhId = "00000000-0000-0000-0000-000000000101";

      // 1. First-time Gmail OAuth login via rpc_upsert_oauth_pending_user
      const pendingUser = await withTenantTransaction(
        pool,
        BINH_AN_TENANT_ID,
        async (client) => {
          const res = await client.query<{ payload: { id: string; status: string; role: string | null; session_version: number; is_new: boolean } }>(
            "SELECT rpc_upsert_oauth_pending_user($1::uuid, $2, $3, NULL) AS payload",
            [pendingAuthUid, pendingEmail, "Pending Gmail User"],
          );
          return res.rows[0]!.payload;
        },
        { enforceAppRole: true },
      );
      expect(pendingUser.is_new).toBe(true);
      expect(pendingUser.status).toBe("PENDING_APPROVAL");
      expect(pendingUser.role).toBeNull();
      expect(pendingUser.session_version).toBe(1);

      // 2. Under connector_app + Supabase JWT claims for pendingAuthUid: ALL business tables return 0 rows, writes fail RLS, RPC fails FORBIDDEN
      const pendingClient = await pool.connect();
      try {
        await pendingClient.query("BEGIN");
        await pendingClient.query("SET LOCAL ROLE connector_app");
        await pendingClient.query("SELECT set_config('request.jwt.claims', $1, true)", [
          JSON.stringify({ org_id: BINH_AN_TENANT_ID, sub: pendingAuthUid }),
        ]);

        const isActive = await pendingClient.query<{ ok: boolean }>("SELECT inv_is_active_member() AS ok");
        expect(isActive.rows[0]?.ok).toBe(false);

        const canViewProd = await pendingClient.query<{ ok: boolean }>("SELECT inv_has_permission('products.view') AS ok");
        expect(canViewProd.rows[0]?.ok).toBe(false);

        const prods = await pendingClient.query("SELECT id FROM products");
        expect(prods.rows).toHaveLength(0);

        const orders = await pendingClient.query("SELECT id FROM orders");
        expect(orders.rows).toHaveLength(0);

        const balances = await pendingClient.query("SELECT product_id FROM stock_balances");
        expect(balances.rows).toHaveLength(0);

        const docs = await pendingClient.query("SELECT id FROM inventory_documents");
        expect(docs.rows).toHaveLength(0);

        // Own status row IS visible in inventory_users (and ONLY own row)
        const selfRows = await pendingClient.query<{ id: string; status: string }>("SELECT id, status FROM inventory_users");
        expect(selfRows.rows).toHaveLength(1);
        expect(selfRows.rows[0]?.id).toBe(pendingUser.id);
        expect(selfRows.rows[0]?.status).toBe("PENDING_APPROVAL");

        // Writing to business table fails RLS
        await expect(
          pendingClient.query(
            `INSERT INTO products (tenant_id, sku_code, name, default_cost) VALUES ($1, 'HACK-PENDING', 'Hacked', 1000)`,
            [BINH_AN_TENANT_ID],
          ),
        ).rejects.toThrow(/row-level security/i);
        await pendingClient.query("ROLLBACK");

        // Calling NXT RPC as pending user fails FORBIDDEN
        await pendingClient.query("BEGIN");
        await pendingClient.query("SET LOCAL ROLE connector_app");
        await pendingClient.query("SELECT set_config('request.jwt.claims', $1, true)", [
          JSON.stringify({ org_id: BINH_AN_TENANT_ID, sub: pendingAuthUid }),
        ]);
        await expect(pendingClient.query("SELECT * FROM rpc_get_nxt_report(NULL, NULL, NULL)")).rejects.toThrow(
          /FORBIDDEN/,
        );
        await pendingClient.query("ROLLBACK");
      } finally {
        pendingClient.release();
      }

      // 3. Admin approves pendingUser as SALES on default warehouse -> ACTIVE + session_version=2 + USER_APPROVED audit log
      const approved = await withInventoryActorTransaction(
        {
          pool,
          tenantId: BINH_AN_TENANT_ID,
          actor: { userId: "owner-rls-probe", role: "OWNER" },
          txOptions: { enforceAppRole: true },
        },
        async (client) => {
          const res = await client.query<{ payload: { status: string; role: string; default_warehouse_id: string; session_version: number } }>(
            "SELECT rpc_approve_inventory_user($1::uuid, 'SALES', $2::uuid, NULL, 'Duyệt nhân viên sale mới') AS payload",
            [pendingUser.id, defaultWhId],
          );
          return res.rows[0]!.payload;
        },
      );
      expect(approved.status).toBe("ACTIVE");
      expect(approved.role).toBe("SALES");
      expect(approved.default_warehouse_id).toBe(defaultWhId);
      expect(approved.session_version).toBe(2);

      // 4. Re-query as approved Gmail user via JWT claims -> active member, can view products & create orders, CANNOT view cost
      const activeClient = await pool.connect();
      try {
        await activeClient.query("BEGIN");
        await activeClient.query("SET LOCAL ROLE connector_app");
        await activeClient.query("SELECT set_config('request.jwt.claims', $1, true)", [
          JSON.stringify({ org_id: BINH_AN_TENANT_ID, sub: pendingAuthUid, warehouse_id: defaultWhId }),
        ]);

        const isActive = await activeClient.query<{ ok: boolean }>("SELECT inv_is_active_member() AS ok");
        expect(isActive.rows[0]?.ok).toBe(true);

        const permsRes = await activeClient.query<{ can_ord: boolean; can_cost: boolean; can_users: boolean }>(
          `SELECT inv_has_permission('orders.create') AS can_ord,
                  inv_has_permission('nxt.view_cost') AS can_cost,
                  inv_has_permission('users.manage') AS can_users`,
        );
        expect(permsRes.rows[0]).toEqual({ can_ord: true, can_cost: false, can_users: false });

        const prods = await activeClient.query("SELECT id FROM products");
        expect(prods.rows.length).toBeGreaterThan(0);

        const nxt = await activeClient.query<{ unit_cost: string | null; closing_val: string | null }>(
          "SELECT unit_cost, closing_val FROM rpc_get_nxt_report(NULL, NULL, NULL) LIMIT 3",
        );
        expect(nxt.rows.length).toBeGreaterThan(0);
        for (const r of nxt.rows) {
          expect(r.unit_cost).toBeNull();
          expect(r.closing_val).toBeNull();
        }
        await activeClient.query("COMMIT");
      } finally {
        activeClient.release();
      }

      // 5. Reject a second pending Gmail user -> REJECTED + session_version bumped + audit log + remains blocked
      const toReject = await withTenantTransaction(
        pool,
        BINH_AN_TENANT_ID,
        async (client) => {
          const res = await client.query<{ payload: { id: string } }>(
            "SELECT rpc_upsert_oauth_pending_user($1::uuid, $2, 'Rejected Probe', NULL) AS payload",
            [rejectAuthUid, rejectEmail],
          );
          return res.rows[0]!.payload;
        },
        { enforceAppRole: true },
      );

      const rejected = await withInventoryActorTransaction(
        {
          pool,
          tenantId: BINH_AN_TENANT_ID,
          actor: { userId: "owner-rls-probe", role: "OWNER" },
          txOptions: { enforceAppRole: true },
        },
        async (client) => {
          const res = await client.query<{ payload: { status: string; session_version: number } }>(
            "SELECT rpc_reject_inventory_user($1::uuid, 'Không thuộc nhân sự kho', NULL) AS payload",
            [toReject.id],
          );
          return res.rows[0]!.payload;
        },
      );
      expect(rejected.status).toBe("REJECTED");
      expect(rejected.session_version).toBe(2);

      // Verify audit logs written for USER_OAUTH_REGISTERED_PENDING, USER_APPROVED, USER_REJECTED
      await withTenantTransaction(pool, BINH_AN_TENANT_ID, async (client) => {
        const logs = await client.query<{ action_type: string }>(
          `SELECT action_type FROM inventory_audit_logs WHERE entity_id IN ($1::uuid, $2::uuid)`,
          [pendingUser.id, toReject.id],
        );
        const actions = logs.rows.map((r) => r.action_type);
        expect(actions).toContain("USER_OAUTH_REGISTERED_PENDING");
        expect(actions).toContain("USER_APPROVED");
        expect(actions).toContain("USER_REJECTED");
      });
    });
  },
);
