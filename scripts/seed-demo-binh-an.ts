/**
 * Kho Xưởng Bình An — Demo Inspection, Idempotent Seed & Cleanup CLI
 *
 * Usage:
 *   DATABASE_URL="postgresql://..." pnpm tsx scripts/seed-demo-binh-an.ts --inspect
 *   DATABASE_URL="postgresql://..." pnpm tsx scripts/seed-demo-binh-an.ts --seed
 *   DATABASE_URL="postgresql://..." pnpm tsx scripts/seed-demo-binh-an.ts --cleanup
 *
 * Optional env:
 *   BINH_AN_TENANT_ID=00000000-0000-0000-0000-000000000001
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { createDatabasePool } from "../packages/database/dist/index.js";

const DEFAULT_TENANT_ID = "00000000-0000-0000-0000-000000000001";

async function main() {
  const mode = process.argv[2] ?? "--inspect";
  if (!["--inspect", "--seed", "--cleanup"].includes(mode)) {
    console.error("Usage: pnpm tsx scripts/seed-demo-binh-an.ts [--inspect | --seed | --cleanup]");
    process.exit(1);
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("ERROR: DATABASE_URL environment variable is required.");
    process.exit(1);
  }

  const tenantId = process.env.BINH_AN_TENANT_ID?.trim() || DEFAULT_TENANT_ID;
  const pool = createDatabasePool({
    connectionString: databaseUrl,
    max: 3,
    sslRejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === "true",
  });

  try {
    if (mode === "--inspect") {
      const client = await pool.connect();
      try {
        const tenants = await client.query("SELECT id, name, status FROM tenants ORDER BY created_at ASC");
        console.log("\n=== Tenants ===");
        console.table(tenants.rows);

        const tables = [
          "inventory_users",
          "products",
          "stock_balances",
          "orders",
          "inventory_documents",
          "disposal_hold_lots",
          "notifications",
          "notification_role_rules",
          "menu_visibility_config",
        ];
        console.log("\n=== Row Counts by tenant_id ===");
        for (const tbl of tables) {
          const res = await client
            .query(`SELECT tenant_id, COUNT(*)::int AS count FROM ${tbl} GROUP BY tenant_id`)
            .catch((e: { code?: string; message?: string }) => ({
              rows: [{ tenant_id: "(error)", count: e.code ?? e.message }],
            }));
          console.log(`- ${tbl}:`, res.rows);
        }

        const [demoProds, demoOrders, demoDocs, demoHolds] = await Promise.all([
          client.query("SELECT sku_code, width_cm, item_type, supports_odd_lot_disposal FROM products WHERE sku_code LIKE 'DEMO-%' ORDER BY sku_code"),
          client.query("SELECT order_no, order_status, fulfillment_status, payment_status FROM orders WHERE order_no LIKE 'DEMO-%' ORDER BY order_no"),
          client.query("SELECT document_no, doc_type, doc_status, outbound_reason, ref_order_code FROM inventory_documents WHERE document_no LIKE 'DEMO-%' ORDER BY document_no"),
          client.query("SELECT label_code, source_outbound_no, qty, status FROM disposal_hold_lots WHERE label_code LIKE 'DEMO-%' ORDER BY label_code"),
        ]);
        console.log("\n=== Existing DEMO- Records ===");
        console.log("Products:", demoProds.rows);
        console.log("Orders:", demoOrders.rows);
        console.log("Documents:", demoDocs.rows);
        console.log("Disposal Holds:", demoHolds.rows);
      } finally {
        client.release();
      }
      return;
    }

    const sqlFile =
      mode === "--seed"
        ? path.resolve(__dirname, "seed-demo-binh-an.sql")
        : path.resolve(__dirname, "cleanup-demo-binh-an.sql");
    let sql = readFileSync(sqlFile, "utf8");
    if (tenantId !== DEFAULT_TENANT_ID) {
      sql = sql.replaceAll(DEFAULT_TENANT_ID, tenantId);
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("COMMIT");
      console.log(
        mode === "--seed"
          ? `Successfully seeded 5 idempotent DEMO- scenarios for tenant ${tenantId}.`
          : `Successfully wiped all DEMO- records for tenant ${tenantId}.`,
      );
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

void main().catch((err) => {
  console.error("Script failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
