import { createDatabasePool, type Pool } from "@connector-platform/database";
import {
  BINH_AN_TENANT_ID,
  BinhAnInventoryService,
  PgBinhAnInventoryService,
} from "@connector-platform/inventory";

declare global {
  // eslint-disable-next-line no-var
  var __binhAnInventoryPool: Pool | undefined;
  // eslint-disable-next-line no-var
  var __binhAnPgInventoryService: PgBinhAnInventoryService | undefined;
  // eslint-disable-next-line no-var
  var __binhAnMemoryInventoryService: BinhAnInventoryService | undefined;
}

export type InventoryBackend = PgBinhAnInventoryService | BinhAnInventoryService;

export function isDatabaseConfigured(): boolean {
  const url = process.env.DATABASE_URL?.trim();
  return Boolean(url && !url.includes("<password>"));
}

/**
 * Returns PostgreSQL/Supabase-backed PgBinhAnInventoryService whenever DATABASE_URL is configured;
 * falls back to in-memory BinhAnInventoryService only when running without a database (e.g. unit/offline preview).
 */
export function getInventoryService(): InventoryBackend {
  if (isDatabaseConfigured()) {
    if (!globalThis.__binhAnInventoryPool) {
      globalThis.__binhAnInventoryPool = createDatabasePool({
        connectionString: process.env.DATABASE_URL!,
        max: Number(process.env.DB_POOL_MAX ?? 5),
        sslRejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === "true",
      });
    }
    if (!globalThis.__binhAnPgInventoryService) {
      globalThis.__binhAnPgInventoryService = new PgBinhAnInventoryService({
        pool: globalThis.__binhAnInventoryPool,
        tenantId: process.env.BINH_AN_TENANT_ID?.trim() || BINH_AN_TENANT_ID,
        warehouseId: process.env.BINH_AN_WAREHOUSE_ID?.trim() || undefined,
        enforceAppRole: process.env.DB_ENFORCE_APP_ROLE !== "false",
      });
    }
    return globalThis.__binhAnPgInventoryService;
  }

  if (!globalThis.__binhAnMemoryInventoryService) {
    globalThis.__binhAnMemoryInventoryService = new BinhAnInventoryService({ seed: true });
  }
  return globalThis.__binhAnMemoryInventoryService;
}
