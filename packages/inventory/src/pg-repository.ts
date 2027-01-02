import { randomUUID } from "node:crypto";
import {
  withTenantTransaction,
  type Pool,
  type PoolClient,
  type TenantTransactionOptions,
} from "@connector-platform/database";
import { InventoryCacheManager } from "./cache.js";
import {
  calcFloorSellableQty,
  calcLeftoverReturnCost,
  calcOddLotRemainder,
  calcOrderTotals,
  roundMoney,
  roundQty,
} from "./costing.js";
import { assertGrnGinMutationGuard, RBAC_PERMISSIONS, type RoleDefinition } from "./rbac.js";
import {
  dispatchRetroactiveApprovalEmail,
  EOD_JOB_SCHEDULE,
  generateOneTimeApprovalToken,
  getVietnamTodayIso,
  hashApprovalToken,
} from "./retroactive.js";
import {
  DEFAULT_SYS_CONFIG_ENTRIES,
  DEMO_CLEANUP_CONFIRM_CODE,
  FR_PROD_DELETE_LOCKED_MESSAGE,
  FR_PROD_EDIT_LOCKED_MESSAGE,
  LOCKED_MENU_KEYS,
  MENU_DEFINITIONS,
  NOTIFICATION_EVENT_DEFINITIONS,
  assertExportRowLimit,
  createDefaultNotificationRoleMatrix,
  formatVietnamTimestamp,
  getExportMaxRowsForFormat,
  normalizeAndValidateSysConfigUpdates,
  normalizeMenuVisibilityMap,
  normalizeNotificationRoleMatrix,
  redactBusinessDataFromAuditPayload,
  resolveAuditActorType,
  resolveExportLimitsFromMap,
  validateExportDateRange,
} from "./sysadmin.js";
import {
  hashSysAdminPassword,
  verifySysAdminPassword,
} from "./sysadmin-auth.js";
import { BINH_AN_WAREHOUSE_ID } from "./seed-data.js";
import type {
  CreateInboundInput,
  CreateOrderInput,
  CreateOutboundInput,
  CreateProductInput,
  ProvisionalSlipPayload,
} from "./service.js";
import {
  InventoryError,
  type ActorContext,
  type AuditLogEntry,
  type AuditLogFilter,
  type AvailableStockFilter,
  type AvailableStockPage,
  type AvailableStockRow,
  type CancelOrderResult,
  type ChangeSysAdminPasswordInput,
  type CloneOrderResult,
  type ConfirmOrderResult,
  type CreateRoleInput,
  type DailyInventorySnapshot,
  type DemoCleanupResult,
  type DemoDataPreview,
  type DemoLockUpdateResult,
  type DemoSeedResult,
  type DisposalHoldInput,
  type DisposalHoldLot,
  type DisposalHoldReport,
  type DisposalSummary,
  type EodJobRunResult,
  type EodJobScheduleConfig,
  type ExportFormat,
  type ExportLimitsConfig,
  type InventoryDocumentRecord,
  type InventoryJobRun,
  type ItemType,
  type MenuKey,
  type MenuVisibilityItem,
  type MenuVisibilityMap,
  type MenuVisibilityUpdateInput,
  type NotificationEntityType,
  type NotificationEventType,
  type NotificationListPayload,
  type NotificationRecord,
  type NotificationRulesPayload,
  type NxtRow,
  type NxtRowFull,
  type OddLotDisposalOverview,
  type OddLotDisposalSuggestion,
  type OrderItemSnapshot,
  type OrderLineAvailability,
  type OrderRecord,
  type PermissionCode,
  type Product,
  type PublicProduct,
  type RecalcJob,
  type RefundRecord,
  type RetroactiveActionType,
  type RetroactiveApprovalRequest,
  type RetroactiveEmailDispatch,
  type RetroactiveEntityType,
  type RoleKey,
  type StaffUser,
  type StorageLocation,
  type Supplier,
  type SysAdminAccountPublic,
  type SysConfigEntry,
  type SysConfigUpdateInput,
  type UpdateNotificationRulesInput,
  type UpdateRoleInput,
  type UserStatus,
  type WarehouseSummary,
} from "./types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Safely converts a PostgreSQL DATE value (returned by node-pg as a local-midnight Date
 * or an ISO YYYY-MM-DD string) into an exact YYYY-MM-DD string without UTC timezone drift.
 */
function formatPgDate(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(v.trim());
    if (match) return match[1]!;
    const parsed = new Date(v);
    if (!Number.isNaN(parsed.getTime())) {
      return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
    }
    return v.slice(0, 10);
  }
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  return String(v).slice(0, 10);
}

export interface PgInventoryContext {
  pool: Pool;
  tenantId: string;
  warehouseId?: string;
  actor: ActorContext;
  txOptions?: TenantTransactionOptions;
}

export function mapPgError(error: unknown): never {
  if (error instanceof InventoryError) throw error;
  const errObj = (typeof error === "object" && error !== null ? error : {}) as {
    code?: string;
    message?: string;
  };
  const msg = errObj.message ?? (error instanceof Error ? error.message : String(error));
  if (errObj.code === "23505" || msg.includes("uq_products_tenant_sku_width")) {
    throw new InventoryError("DUPLICATE_SKU_VARIANT", `Bản ghi trùng khóa duy nhất: ${msg}`, 409);
  }
  if (msg.includes("FORBIDDEN_WAREHOUSE") || msg.includes("FORBIDDEN")) {
    throw new InventoryError("FORBIDDEN", msg, 403);
  }
  if (msg.includes("STATE_GUARD_VIOLATION")) {
    throw new InventoryError("STATE_GUARD_VIOLATION", msg, 403);
  }
  if (msg.includes("PRODUCT_HAS_TRANSACTIONS")) {
    throw new InventoryError("PRODUCT_HAS_TRANSACTIONS", FR_PROD_DELETE_LOCKED_MESSAGE, 409);
  }
  if (msg.includes("INSUFFICIENT_STOCK")) {
    throw new InventoryError("INSUFFICIENT_STOCK", msg, 409);
  }
  if (msg.includes("DEMO_TOOLS_LOCKED")) {
    throw new InventoryError(
      "DEMO_TOOLS_LOCKED",
      msg.replace(/^.*DEMO_TOOLS_LOCKED:\s*/, ""),
      409,
    );
  }
  if (msg.includes("DEMO_CLEANUP_CONFIRM_MISMATCH")) {
    throw new InventoryError(
      "DEMO_CLEANUP_CONFIRM_MISMATCH",
      msg.replace(/^.*DEMO_CLEANUP_CONFIRM_MISMATCH:\s*/, ""),
      400,
    );
  }
  if (msg.includes("DISPOSAL_HOLD_NOT_SUPPORTED")) {
    throw new InventoryError("DISPOSAL_HOLD_NOT_SUPPORTED", msg, 400);
  }
  if (msg.includes("RETROACTIVE_PERIOD_EXCEEDED")) {
    throw new InventoryError("RETROACTIVE_PERIOD_EXCEEDED", msg, 400);
  }
  if (msg.includes("APPROVAL_TOKEN_INVALID") || msg.includes("APPROVAL_TOKEN_EXPIRED")) {
    throw new InventoryError("APPROVAL_TOKEN_INVALID", msg, 400);
  }
  if (msg.includes("REFUND_NOT_ELIGIBLE") || msg.includes("VALIDATION_ERROR") || msg.includes("INVALID_")) {
    throw new InventoryError("VALIDATION_ERROR", msg, 400);
  }
  if (msg.includes("NOT_FOUND")) {
    throw new InventoryError("NOT_FOUND", msg, 404);
  }
  if (msg.includes("USER_HARD_DELETE_FORBIDDEN")) {
    throw new InventoryError("USER_HARD_DELETE_FORBIDDEN", msg, 400);
  }
  throw new InventoryError("DATABASE_ERROR", msg, 500);
}

/**
 * Sets transaction-local PostgreSQL session variables for FORCE RLS + RBAC RPC evaluation:
 * - app.current_tenant_id (set by withTenantTransaction)
 * - app.current_warehouse_id (optional warehouse scoping)
 * - app.current_user_id (when valid UUID)
 * - app.current_user_role
 * - app.current_session_version (enforces real-time session revocation in inv_has_permission)
 */
export async function withInventoryActorTransaction<T>(
  ctx: PgInventoryContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  try {
    const localConfigs: Array<[string, string]> = [];
    if (ctx.warehouseId && UUID_RE.test(ctx.warehouseId)) {
      localConfigs.push(["app.current_warehouse_id", ctx.warehouseId]);
    }
    if (ctx.actor.userId && UUID_RE.test(ctx.actor.userId)) {
      localConfigs.push(["app.current_user_id", ctx.actor.userId]);
    }
    localConfigs.push(["app.current_user_role", ctx.actor.role]);
    if (typeof ctx.actor.sessionVersion === "number") {
      localConfigs.push(["app.current_session_version", String(ctx.actor.sessionVersion)]);
    }

    return await withTenantTransaction(
      ctx.pool,
      ctx.tenantId,
      async (client) => fn(client),
      {
        ...ctx.txOptions,
        localConfigs,
      },
    );
  } catch (err) {
    mapPgError(err);
  }
}

export async function pgConfirmInboundReceipt(
  ctx: PgInventoryContext,
  docId: string,
): Promise<{ document_id: string; status: string; idempotent_replay: boolean }> {
  return withInventoryActorTransaction(ctx, async (client) => {
    const actorUuid = UUID_RE.test(ctx.actor.userId) ? ctx.actor.userId : null;
    const res = await client.query<{
      result: { document_id: string; status: string; idempotent_replay: boolean };
    }>("SELECT rpc_confirm_inbound_receipt($1::uuid, $2::uuid) AS result", [docId, actorUuid]);
    return res.rows[0]!.result;
  });
}

export async function pgConfirmOutboundSlip(
  ctx: PgInventoryContext,
  docId: string,
  allowOverdraft = false,
  overrideReason: string | null = null,
  disposalHolds: DisposalHoldInput[] = [],
): Promise<{
  document_id: string;
  status: string;
  idempotent_replay: boolean;
  disposal_holds_created?: Array<Record<string, unknown>>;
}> {
  return withInventoryActorTransaction(ctx, async (client) => {
    const actorUuid = UUID_RE.test(ctx.actor.userId) ? ctx.actor.userId : null;
    const res = await client.query<{
      result: {
        document_id: string;
        status: string;
        idempotent_replay: boolean;
        disposal_holds_created?: Array<Record<string, unknown>>;
      };
    }>(
      "SELECT rpc_confirm_outbound_slip($1::uuid, $2::uuid, $3::boolean, $4::text, $5::jsonb) AS result",
      [docId, actorUuid, allowOverdraft, overrideReason, JSON.stringify(disposalHolds ?? [])],
    );
    return res.rows[0]!.result;
  });
}

export async function pgExecuteRefund(
  ctx: PgInventoryContext,
  params: {
    orderId: string;
    amount: number;
    method: "CASH" | "BANK_TRANSFER";
    txRef?: string | null;
    proofUrl?: string | null;
    note?: string | null;
  },
): Promise<{ refund_id: string }> {
  return withInventoryActorTransaction(ctx, async (client) => {
    const actorUuid = UUID_RE.test(ctx.actor.userId) ? ctx.actor.userId : null;
    const res = await client.query<{ refund_id: string }>(
      "SELECT rpc_execute_refund($1::uuid, $2::numeric, $3::varchar, $4::varchar, $5::text, $6::uuid, $7::text) AS refund_id",
      [
        params.orderId,
        params.amount,
        params.method,
        params.txRef ?? null,
        params.proofUrl ?? null,
        actorUuid,
        params.note ?? null,
      ],
    );
    return { refund_id: res.rows[0]!.refund_id };
  });
}

export async function pgDeleteProduct(
  ctx: PgInventoryContext,
  productId: string,
): Promise<{ product_id: string; deleted: boolean }> {
  return withInventoryActorTransaction(ctx, async (client) => {
    const actorUuid = UUID_RE.test(ctx.actor.userId) ? ctx.actor.userId : null;
    const res = await client.query<{ result: { product_id: string; deleted: boolean } }>(
      "SELECT rpc_delete_product($1::uuid, $2::uuid) AS result",
      [productId, actorUuid],
    );
    return res.rows[0]!.result;
  });
}

export async function pgEnqueueRetroactiveRecalc(
  ctx: PgInventoryContext,
  params: { docId?: string | null; effectiveDate: string; reason?: string | null },
): Promise<{ job_id: string }> {
  return withInventoryActorTransaction(ctx, async (client) => {
    const actorUuid = UUID_RE.test(ctx.actor.userId) ? ctx.actor.userId : null;
    const res = await client.query<{ job_id: string }>(
      "SELECT rpc_enqueue_retroactive_recalc($1::uuid, $2::date, $3::uuid, $4::text) AS job_id",
      [params.docId ?? null, params.effectiveDate, actorUuid, params.reason ?? null],
    );
    return { job_id: res.rows[0]!.job_id };
  });
}

export async function pgGetNxtReport(
  ctx: PgInventoryContext,
  filter: { from?: string | null; to?: string | null; skuQ?: string | null } = {},
): Promise<NxtRow[]> {
  return withInventoryActorTransaction(ctx, async (client) => {
    const res = await client.query<Record<string, unknown>>(
      "SELECT * FROM rpc_get_nxt_report($1::date, $2::date, $3::text)",
      [filter.from || null, filter.to || null, filter.skuQ || null],
    );
    return res.rows.map((row) => {
      const base = {
        product_id: String(row.product_id),
        sku_code: String(row.sku_code),
        width_cm: row.width_cm !== null ? Number(row.width_cm) : null,
        product_name: String(row.product_name),
        color_hex: "#64748b",
        pack_spec: String(row.pack_spec),
        unit: String(row.unit),
        opening_qty: Number(row.opening_qty),
        inbound_qty: Number(row.inbound_qty),
        outbound_qty: Number(row.outbound_qty),
        closing_qty: Number(row.closing_qty),
      };
      if (row.unit_cost === null) {
        return base;
      }
      return {
        ...base,
        unit_cost: Number(row.unit_cost),
        opening_val: Number(row.opening_val),
        inbound_val: Number(row.inbound_val),
        outbound_val: Number(row.outbound_val),
        closing_val: Number(row.closing_val),
      };
    });
  });
}

/**
 * Full PostgreSQL / Supabase backed service for Binh An Inventory Management.
 * Uses FORCE RLS + connector_app + atomic SQL RPCs + event-driven cache invalidation.
 */
export class PgBinhAnInventoryService {
  public readonly cache = new InventoryCacheManager();
  private readonly pool: Pool;
  private readonly tenantId: string;
  private readonly warehouseId?: string;
  private readonly enforceAppRole: boolean;

  constructor(options: {
    pool: Pool;
    tenantId: string;
    warehouseId?: string;
    enforceAppRole?: boolean;
  }) {
    this.pool = options.pool;
    this.tenantId = options.tenantId;
    this.warehouseId = options.warehouseId;
    this.enforceAppRole = options.enforceAppRole ?? true;
  }

  private makeCtx(actor: ActorContext): PgInventoryContext {
    return {
      pool: this.pool,
      tenantId: this.tenantId,
      warehouseId: this.warehouseId,
      actor,
      txOptions: { enforceAppRole: this.enforceAppRole },
    };
  }

  /**
   * Non-blocking post-commit in-app notification dispatch (FR-NOTI).
   * Runs outside the core ledger transaction so failures NEVER block or roll back inventory writes.
   */
  private async dispatchInAppNotificationSafe(params: {
    eventType: NotificationEventType;
    title: string;
    body: string;
    entityType?: NotificationEntityType | null;
    entityId?: string | null;
    directRecipientUserId?: string | null;
  }): Promise<void> {
    try {
      const directUuid =
        params.directRecipientUserId && UUID_RE.test(params.directRecipientUserId)
          ? params.directRecipientUserId
          : null;
      await withTenantTransaction(
        this.pool,
        this.tenantId,
        async (client) => {
          await client.query(
            `SELECT rpc_dispatch_in_app_notifications($1::uuid, $2::varchar, $3::varchar, $4::text, $5::varchar, $6::varchar, $7::uuid)`,
            [
              this.tenantId,
              params.eventType,
              params.title,
              params.body,
              params.entityType ?? null,
              params.entityId ?? null,
              directUuid,
            ],
          );
        },
        { enforceAppRole: this.enforceAppRole },
      );
    } catch {
      // Strictly non-blocking: ignore notification errors post-commit
    }
  }

  private async resolveDefaultWarehouseAndLocation(
    client: PoolClient,
  ): Promise<{ warehouseId: string; defaultLocationId: string }> {
    const whRes = await client.query<{ id: string }>(
      `SELECT id FROM warehouses WHERE tenant_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1`,
      [this.tenantId],
    );
    const warehouseId = this.warehouseId ?? whRes.rows[0]?.id ?? BINH_AN_WAREHOUSE_ID;
    const locRes = await client.query<{ location_id: string }>(
      `SELECT location_id FROM storage_locations
       WHERE tenant_id = $1 AND warehouse_id = $2
       ORDER BY (location_code = 'DEFAULT') DESC, created_at ASC LIMIT 1`,
      [this.tenantId, warehouseId],
    );
    let defaultLocationId = locRes.rows[0]?.location_id;
    if (!defaultLocationId) {
      const ins = await client.query<{ location_id: string }>(
        `INSERT INTO storage_locations (tenant_id, warehouse_id, location_code, location_type, name)
         VALUES ($1, $2, 'DEFAULT', 'DEFAULT', 'Vị trí mặc định')
         ON CONFLICT (warehouse_id, location_code) DO UPDATE SET is_active = TRUE
         RETURNING location_id`,
        [this.tenantId, warehouseId],
      );
      defaultLocationId = ins.rows[0]!.location_id;
    }
    return { warehouseId, defaultLocationId };
  }

  private async assertDbPerm(client: PoolClient, perm: PermissionCode): Promise<void> {
    const res = await client.query<{ allowed: boolean }>(
      "SELECT inv_has_permission($1) AS allowed",
      [perm],
    );
    if (!res.rows[0]?.allowed) {
      throw new InventoryError("FORBIDDEN", `Thiếu quyền ${perm} hoặc phiên đã hết hạn.`, 403);
    }
  }

  private async hasDbPerm(client: PoolClient, perm: PermissionCode): Promise<boolean> {
    const res = await client.query<{ allowed: boolean }>(
      "SELECT inv_has_permission($1) AS allowed",
      [perm],
    );
    return Boolean(res.rows[0]?.allowed);
  }

  public async getActorPermissions(actor: ActorContext): Promise<PermissionCode[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const res = await client.query<{ code: PermissionCode }>(
        `SELECT p.code FROM permissions p WHERE inv_has_permission(p.code) = TRUE ORDER BY p.code`,
      );
      return res.rows.map((r) => r.code);
    });
  }

  public async listLocations(actor: ActorContext): Promise<StorageLocation[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "products.view");
      const res = await client.query<StorageLocation>(
        `SELECT location_id, warehouse_id, location_code, location_type, aisle, rack, bin, name, is_active
         FROM storage_locations ORDER BY location_code ASC`,
      );
      return res.rows;
    });
  }

  public async listSuppliers(actor: ActorContext): Promise<Supplier[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "inbound.view");
      const res = await client.query<Supplier>(
        `SELECT code, name, COALESCE(address, '') AS address, COALESCE(phone, '') AS phone
         FROM suppliers ORDER BY code ASC`,
      );
      return res.rows;
    });
  }

  public async listProducts(
    actor: ActorContext,
    filter: { q?: string; item_type?: string; include_archived?: boolean } = {},
  ): Promise<PublicProduct[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "products.view");
      const canCost = await this.hasDbPerm(client, "nxt.view_cost");
      const params: unknown[] = [];
      const clauses: string[] = [];
      if (!filter.include_archived) {
        clauses.push(`p.status = 'ACTIVE'`);
      }
      if (filter.item_type) {
        params.push(filter.item_type);
        clauses.push(`p.item_type = $${params.length}`);
      }
      if (filter.q && filter.q.trim()) {
        params.push(`%${filter.q.trim()}%`);
        const idx = params.length;
        clauses.push(
          `(p.sku_code ILIKE $${idx} OR p.name ILIKE $${idx} OR COALESCE(p.color_name,'') ILIKE $${idx} OR COALESCE(p.raw_spec_label,'') ILIKE $${idx} OR COALESCE(sl.location_code,'') ILIKE $${idx})`,
        );
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const costCols = canCost ? `p.default_cost, p.avg_cost_price,` : "";
      const res = await client.query<Record<string, unknown>>(
        `SELECT p.id, p.sku_code, p.width_cm, p.raw_spec_label, p.name, p.item_type,
                COALESCE(p.category, '') AS category, p.color_code, p.color_name, p.color_hex,
                p.composition, COALESCE(p.description, '') AS description, p.pack_spec, p.unit,
                COALESCE(p.conversion_factor, 1) AS conversion_factor,
                p.default_location_id, sl.location_code, p.min_stock_qty, ${costCols}
                p.sale_price, p.attributes, p.supports_odd_lot_disposal, p.status, p.version, p.updated_at,
                COALESCE(bal.on_hand_qty, 0) AS on_hand_qty,
                COALESCE(bal.reserved_qty, 0) AS reserved_qty,
                COALESCE(bal.damaged_qty, 0) AS damaged_qty,
                (
                  CASE WHEN EXISTS (SELECT 1 FROM order_items oi WHERE oi.product_id = p.id) THEN 1 ELSE 0 END
                  + CASE WHEN EXISTS (SELECT 1 FROM inventory_document_items di WHERE di.product_id = p.id) THEN 1 ELSE 0 END
                  + CASE WHEN EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.product_id = p.id) THEN 1 ELSE 0 END
                  + CASE WHEN EXISTS (SELECT 1 FROM disposal_hold_lots dh WHERE dh.product_id = p.id) THEN 1 ELSE 0 END
                  + CASE WHEN COALESCE(bal.reserved_qty, 0) > 0 THEN 1 ELSE 0 END
                )::int AS tx_count
         FROM products p
         LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id
         LEFT JOIN (
           SELECT product_id, SUM(on_hand_qty) AS on_hand_qty, SUM(reserved_qty) AS reserved_qty, SUM(damaged_qty) AS damaged_qty
           FROM stock_balances GROUP BY product_id
         ) bal ON bal.product_id = p.id
         ${whereSql}
         ORDER BY p.sku_code ASC, COALESCE(p.width_cm, 0) ASC`,
        params,
      );
      return res.rows.map((r) => this.mapProductRow(r, canCost));
    });
  }

  public async listAvailableStock(
    actor: ActorContext,
    filter: AvailableStockFilter = {},
  ): Promise<AvailableStockPage> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const canProducts = await this.hasDbPerm(client, "products.view");
      const canNxt = await this.hasDbPerm(client, "nxt.view_qty");
      if (!canProducts && !canNxt) {
        throw new InventoryError(
          "FORBIDDEN",
          "Không có quyền xem danh sách tồn khả dụng.",
          403,
        );
      }
      const canCost = await this.hasDbPerm(client, "nxt.view_cost");

      const pageSize = Math.min(Math.max(Math.trunc(Number(filter.page_size ?? 20)) || 20, 1), 100);
      const requestedPage = Math.max(Math.trunc(Number(filter.page ?? 1)) || 1, 1);

      const locRes = await client.query<{ location_code: string }>(
        `SELECT DISTINCT COALESCE(sl.location_code, 'DEFAULT') AS location_code
         FROM products p
         LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id
         WHERE p.status = 'ACTIVE'
         ORDER BY location_code ASC`,
      );
      const locations = locRes.rows.map((r) => r.location_code);

      const params: unknown[] = [];
      const clauses: string[] = [];
      if (filter.item_type?.trim()) {
        params.push(filter.item_type.trim());
        clauses.push(`base.item_type = $${params.length}`);
      }
      if (filter.location_code?.trim()) {
        params.push(filter.location_code.trim());
        clauses.push(`base.location_code = $${params.length}`);
      }
      if (filter.q?.trim()) {
        params.push(`%${filter.q.trim()}%`);
        const idx = params.length;
        clauses.push(
          `(base.sku_code ILIKE $${idx} OR base.name ILIKE $${idx} OR COALESCE(base.raw_spec_label, '') ILIKE $${idx})`,
        );
      }
      const stockStatus = filter.stock_status ?? "ALL";
      if (stockStatus === "IN_STOCK") {
        clauses.push(`base.available_qty > 0`);
      } else if (stockStatus === "LOW_STOCK") {
        clauses.push(`base.available_qty > 0 AND base.available_qty <= base.min_stock_qty`);
      } else if (stockStatus === "OUT_OF_STOCK") {
        clauses.push(`base.available_qty <= 0`);
      } else if (stockStatus === "RESERVED") {
        clauses.push(`base.reserved_qty > 0`);
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const costSelect = canCost ? `p.default_cost,` : "";
      const costBase = canCost ? `base.default_cost,` : "";

      const offset = (requestedPage - 1) * pageSize;
      params.push(pageSize, offset);
      const limitIdx = params.length - 1;
      const offsetIdx = params.length;

      const res = await client.query<Record<string, unknown>>(
        `WITH base AS (
           SELECT
             p.id AS product_id,
             p.sku_code,
             p.width_cm,
             p.raw_spec_label,
             COALESCE(sl.location_code, 'DEFAULT') AS location_code,
             p.name,
             p.color_hex,
             p.item_type,
             p.pack_spec,
             p.unit,
             p.min_stock_qty,
             ${costSelect}
             COALESCE(bal.on_hand_qty, 0) AS on_hand_qty,
             COALESCE(bal.reserved_qty, 0) AS reserved_qty,
             GREATEST(0, COALESCE(bal.on_hand_qty, 0) - COALESCE(bal.reserved_qty, 0)) AS available_qty
           FROM products p
           LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id
           LEFT JOIN (
             SELECT product_id, SUM(on_hand_qty) AS on_hand_qty, SUM(reserved_qty) AS reserved_qty
             FROM stock_balances
             GROUP BY product_id
           ) bal ON bal.product_id = p.id
           WHERE p.status = 'ACTIVE'
         )
         SELECT
           base.product_id,
           base.sku_code,
           base.width_cm,
           base.raw_spec_label,
           base.location_code,
           base.name,
           base.color_hex,
           base.item_type,
           base.pack_spec,
           base.unit,
           base.min_stock_qty,
           ${costBase}
           base.on_hand_qty,
           base.reserved_qty,
           base.available_qty,
           COUNT(*) OVER()::int AS total_count,
           COALESCE(SUM(base.on_hand_qty) OVER(), 0) AS sum_on_hand_qty,
           COALESCE(SUM(base.reserved_qty) OVER(), 0) AS sum_reserved_qty,
           COALESCE(SUM(base.available_qty) OVER(), 0) AS sum_available_qty
           ${canCost ? ", COALESCE(SUM(base.available_qty * base.default_cost) OVER(), 0) AS sum_available_value" : ""}
         FROM base
         ${whereSql}
         ORDER BY base.sku_code ASC, COALESCE(base.width_cm, 0) ASC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params,
      );

      let total = res.rows.length > 0 ? Number(res.rows[0]!.total_count ?? 0) : 0;
      let sumOnHand = res.rows.length > 0 ? roundQty(Number(res.rows[0]!.sum_on_hand_qty ?? 0)) : 0;
      let sumReserved = res.rows.length > 0 ? roundQty(Number(res.rows[0]!.sum_reserved_qty ?? 0)) : 0;
      let sumAvailable = res.rows.length > 0 ? roundQty(Number(res.rows[0]!.sum_available_qty ?? 0)) : 0;
      let sumAvailableValue = canCost && res.rows.length > 0
        ? roundMoney(Number(res.rows[0]!.sum_available_value ?? 0))
        : 0;

      if (total === 0 && requestedPage > 1) {
        const countRes = await client.query<{
          cnt: number;
          sum_on_hand_qty: number;
          sum_reserved_qty: number;
          sum_available_qty: number;
          sum_available_value?: number;
        }>(
          `WITH base AS (
             SELECT
               p.id AS product_id,
               p.sku_code,
               p.raw_spec_label,
               COALESCE(sl.location_code, 'DEFAULT') AS location_code,
               p.name,
               p.item_type,
               p.min_stock_qty,
               ${costSelect}
               COALESCE(bal.on_hand_qty, 0) AS on_hand_qty,
               COALESCE(bal.reserved_qty, 0) AS reserved_qty,
               GREATEST(0, COALESCE(bal.on_hand_qty, 0) - COALESCE(bal.reserved_qty, 0)) AS available_qty
             FROM products p
             LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id
             LEFT JOIN (
               SELECT product_id, SUM(on_hand_qty) AS on_hand_qty, SUM(reserved_qty) AS reserved_qty
               FROM stock_balances
               GROUP BY product_id
             ) bal ON bal.product_id = p.id
             WHERE p.status = 'ACTIVE'
           )
           SELECT COUNT(*)::int AS cnt,
                  COALESCE(SUM(base.on_hand_qty), 0) AS sum_on_hand_qty,
                  COALESCE(SUM(base.reserved_qty), 0) AS sum_reserved_qty,
                  COALESCE(SUM(base.available_qty), 0) AS sum_available_qty
                  ${canCost ? ", COALESCE(SUM(base.available_qty * base.default_cost), 0) AS sum_available_value" : ""}
           FROM base ${whereSql}`,
          params.slice(0, params.length - 2),
        );
        total = Number(countRes.rows[0]?.cnt ?? 0);
        sumOnHand = roundQty(Number(countRes.rows[0]?.sum_on_hand_qty ?? 0));
        sumReserved = roundQty(Number(countRes.rows[0]?.sum_reserved_qty ?? 0));
        sumAvailable = roundQty(Number(countRes.rows[0]?.sum_available_qty ?? 0));
        if (canCost) {
          sumAvailableValue = roundMoney(Number(countRes.rows[0]?.sum_available_value ?? 0));
        }
      }

      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const items: AvailableStockRow[] = res.rows.map((r) => ({
        product_id: String(r.product_id),
        sku_code: String(r.sku_code),
        width_cm: r.width_cm !== null && r.width_cm !== undefined ? Number(r.width_cm) : null,
        raw_spec_label: (r.raw_spec_label as string | null) ?? null,
        location_code: (r.location_code as string | null) ?? "DEFAULT",
        name: String(r.name),
        color_hex: String(r.color_hex ?? "#64748b"),
        item_type: (r.item_type as Product["item_type"]) ?? "FABRIC",
        pack_spec: String(r.pack_spec ?? ""),
        unit: String(r.unit ?? "m"),
        on_hand_qty: roundQty(Number(r.on_hand_qty ?? 0)),
        reserved_qty: roundQty(Number(r.reserved_qty ?? 0)),
        available_qty: roundQty(Number(r.available_qty ?? 0)),
        min_stock_qty: roundQty(Number(r.min_stock_qty ?? 0)),
        ...(canCost ? { default_cost: roundMoney(Number(r.default_cost ?? 0)) } : {}),
      }));

      return {
        items,
        total,
        page: Math.min(requestedPage, totalPages),
        page_size: pageSize,
        total_pages: totalPages,
        locations,
        can_view_cost: canCost,
        totals: {
          on_hand_qty: sumOnHand,
          reserved_qty: sumReserved,
          available_qty: sumAvailable,
          ...(canCost ? { available_value: sumAvailableValue } : {}),
        },
      };
    });
  }

  private async readExportLimitsTx(client: PoolClient): Promise<ExportLimitsConfig> {
    const res = await client.query<{ config_key: string; config_value: string }>(
      `SELECT config_key, config_value
       FROM sys_config
       WHERE config_key IN ('export_max_days', 'export_max_rows_csv', 'export_max_rows_xlsx')`,
    );
    const map: Record<string, string | undefined> = {};
    for (const r of res.rows) {
      map[r.config_key] = r.config_value;
    }
    return resolveExportLimitsFromMap(map);
  }

  private async recordExportAuditTx(
    client: PoolClient,
    actor: ActorContext,
    actionType: string,
    entityTable: string,
    details: Record<string, unknown>,
    reason: string,
  ): Promise<void> {
    const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
    const actorType = resolveAuditActorType(actor);
    await client.query(
      `INSERT INTO inventory_audit_logs (
         tenant_id, user_id, user_role, actor_type, ip_address,
         action_type, entity_table, entity_id, old_values, new_values, reason
       ) VALUES ($1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, $6::varchar, $7::varchar, $1::uuid, NULL, $8::jsonb, $9::text)`,
      [
        this.tenantId,
        actorUuid,
        actor.isSysAdmin ? "SYSADMIN" : actor.role,
        actorType,
        actor.ipAddress ?? null,
        actionType,
        entityTable,
        JSON.stringify(details),
        reason,
      ],
    );
  }

  public async exportAvailableStockCsv(
    actor: ActorContext,
    filter: Omit<AvailableStockFilter, "page" | "page_size"> & { format?: ExportFormat } = {},
  ): Promise<string> {
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const canProducts = await this.hasDbPerm(client, "products.view");
      const canNxt = await this.hasDbPerm(client, "nxt.view_qty");
      if (!canProducts && !canNxt) {
        throw new InventoryError("FORBIDDEN", "Bạn không có quyền xuất dữ liệu tồn khả dụng.", 403);
      }
      const canCost = await this.hasDbPerm(client, "nxt.view_cost");
      const limits = await this.readExportLimitsTx(client);
      const maxRows = getExportMaxRowsForFormat(limits, format);

      const params: unknown[] = [];
      const clauses: string[] = [];
      const q = (filter.q ?? "").trim();
      if (q) {
        params.push(`%${q}%`);
        clauses.push(`(base.sku_code ILIKE $${params.length} OR base.name ILIKE $${params.length})`);
      }
      if (filter.item_type) {
        params.push(filter.item_type);
        clauses.push(`base.item_type = $${params.length}`);
      }
      if (filter.location_code) {
        params.push(filter.location_code);
        clauses.push(`base.location_code = $${params.length}`);
      }
      if (filter.stock_status === "IN_STOCK") {
        clauses.push(`base.available_qty > 0`);
      } else if (filter.stock_status === "OUT_OF_STOCK") {
        clauses.push(`base.available_qty <= 0`);
      } else if (filter.stock_status === "LOW_STOCK") {
        clauses.push(`base.available_qty <= base.min_stock_qty`);
      } else if (filter.stock_status === "RESERVED") {
        clauses.push(`base.reserved_qty > 0`);
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(maxRows + 1);
      const limitIdx = params.length;

      const costSelect = canCost ? "p.default_cost," : "";
      const costBase = canCost ? "base.default_cost," : "";
      const res = await client.query<Record<string, unknown>>(
        `WITH base AS (
           SELECT
             p.id AS product_id,
             p.sku_code,
             p.width_cm,
             p.raw_spec_label,
             COALESCE(sl.location_code, 'DEFAULT') AS location_code,
             p.name,
             p.item_type,
             p.pack_spec,
             p.unit,
             p.min_stock_qty,
             ${costSelect}
             COALESCE(bal.on_hand_qty, 0) AS on_hand_qty,
             COALESCE(bal.reserved_qty, 0) AS reserved_qty,
             GREATEST(0, COALESCE(bal.on_hand_qty, 0) - COALESCE(bal.reserved_qty, 0)) AS available_qty
           FROM products p
           LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id
           LEFT JOIN (
             SELECT product_id, SUM(on_hand_qty) AS on_hand_qty, SUM(reserved_qty) AS reserved_qty
             FROM stock_balances
             GROUP BY product_id
           ) bal ON bal.product_id = p.id
           WHERE p.status = 'ACTIVE'
         )
         SELECT
           base.sku_code, base.width_cm, base.raw_spec_label, base.location_code,
           base.name, base.item_type, base.pack_spec, base.unit,
           ${costBase}
           base.on_hand_qty, base.reserved_qty, base.available_qty
         FROM base
         ${whereSql}
         ORDER BY base.sku_code ASC, COALESCE(base.width_cm, 0) ASC
         LIMIT $${limitIdx}`,
        params,
      );

      assertExportRowLimit({
        fetchedCount: res.rows.length,
        maxRows,
        format,
        resourceLabel: "Tồn khả dụng",
      });

      const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const headers = canCost
        ? [
            "Mã SP",
            "Khổ (cm)",
            "Tem gốc",
            "Vị trí kho",
            "Tên sản phẩm",
            "Loại",
            "Quy cách / ĐVT",
            "Tồn thực tế",
            "Tồn tạm giữ",
            "Khả dụng bán",
            "Giá vốn mặc định",
            "Giá trị tồn khả dụng",
          ]
        : [
            "Mã SP",
            "Khổ (cm)",
            "Tem gốc",
            "Vị trí kho",
            "Tên sản phẩm",
            "Loại",
            "Quy cách / ĐVT",
            "Tồn thực tế",
            "Tồn tạm giữ",
            "Khả dụng bán",
          ];

      let sumOnHand = 0;
      let sumReserved = 0;
      let sumAvailable = 0;
      let sumAvailableValue = 0;

      const rows = res.rows.map((r) => {
        const onHand = roundQty(Number(r.on_hand_qty ?? 0));
        const reserved = roundQty(Number(r.reserved_qty ?? 0));
        const available = roundQty(Number(r.available_qty ?? 0));
        sumOnHand = roundQty(sumOnHand + onHand);
        sumReserved = roundQty(sumReserved + reserved);
        sumAvailable = roundQty(sumAvailable + available);
        const base = [
          String(r.sku_code),
          r.width_cm !== null && r.width_cm !== undefined ? Number(r.width_cm) : "",
          (r.raw_spec_label as string | null) ?? "",
          (r.location_code as string | null) ?? "DEFAULT",
          String(r.name),
          String(r.item_type ?? "FABRIC"),
          `${String(r.pack_spec ?? "")} / ${String(r.unit ?? "m")}`,
          onHand,
          reserved,
          available,
        ];
        if (canCost) {
          const cost = roundMoney(Number(r.default_cost ?? 0));
          const val = roundMoney(available * cost);
          sumAvailableValue = roundMoney(sumAvailableValue + val);
          base.push(cost, val);
        }
        return base.map(esc).join(",");
      });

      const sumRow = canCost
        ? [
            "TỔNG CỘNG",
            "",
            "",
            "",
            `${res.rows.length} sản phẩm`,
            "",
            "",
            sumOnHand,
            sumReserved,
            sumAvailable,
            "",
            sumAvailableValue,
          ]
        : [
            "TỔNG CỘNG",
            "",
            "",
            "",
            `${res.rows.length} sản phẩm`,
            "",
            "",
            sumOnHand,
            sumReserved,
            sumAvailable,
          ];

      await this.recordExportAuditTx(
        client,
        actor,
        "EXPORT_AVAILABLE_STOCK",
        "stock_balances",
        {
          format,
          row_count: res.rows.length,
          can_view_cost: canCost,
          filters: {
            q: filter.q ?? null,
            item_type: filter.item_type ?? null,
            location_code: filter.location_code ?? null,
            stock_status: filter.stock_status ?? "ALL",
          },
        },
        `Xuất danh sách Tồn khả dụng trực tiếp từ DB (${format.toUpperCase()}, ${res.rows.length} dòng)`,
      );

      return "\uFEFF" + [headers.map(esc).join(","), ...rows, sumRow.map(esc).join(",")].join("\n");
    });
  }

  public async getProductById(actor: ActorContext, idOrSku: string): Promise<PublicProduct> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "products.view");
      const canCost = await this.hasDbPerm(client, "nxt.view_cost");
      const costCols = canCost ? `p.default_cost, p.avg_cost_price,` : "";
      const isUuid = UUID_RE.test(idOrSku);
      const res = await client.query<Record<string, unknown>>(
        `SELECT p.id, p.sku_code, p.width_cm, p.raw_spec_label, p.name, p.item_type,
                COALESCE(p.category, '') AS category, p.color_code, p.color_name, p.color_hex,
                p.composition, COALESCE(p.description, '') AS description, p.pack_spec, p.unit,
                COALESCE(p.conversion_factor, 1) AS conversion_factor,
                p.default_location_id, sl.location_code, p.min_stock_qty, ${costCols}
                p.sale_price, p.attributes, p.supports_odd_lot_disposal, p.status, p.version, p.updated_at,
                COALESCE(bal.on_hand_qty, 0) AS on_hand_qty,
                COALESCE(bal.reserved_qty, 0) AS reserved_qty,
                COALESCE(bal.damaged_qty, 0) AS damaged_qty,
                (
                  (SELECT COUNT(*)::int FROM order_items WHERE product_id = p.id)
                  + (SELECT COUNT(*)::int FROM inventory_document_items WHERE product_id = p.id)
                  + (SELECT COUNT(*)::int FROM stock_movements WHERE product_id = p.id)
                  + (SELECT COUNT(*)::int FROM disposal_hold_lots WHERE product_id = p.id)
                  + CASE WHEN COALESCE(bal.reserved_qty, 0) > 0 THEN 1 ELSE 0 END
                )::int AS tx_count
         FROM products p
         LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id
         LEFT JOIN (
           SELECT product_id, SUM(on_hand_qty) AS on_hand_qty, SUM(reserved_qty) AS reserved_qty, SUM(damaged_qty) AS damaged_qty
           FROM stock_balances GROUP BY product_id
         ) bal ON bal.product_id = p.id
         WHERE ${isUuid ? "p.id = $1::uuid" : "p.sku_code = $1"}
         LIMIT 1`,
        [idOrSku],
      );
      if (res.rows.length === 0) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy sản phẩm ${idOrSku}.`, 404);
      }
      return this.mapProductRow(res.rows[0]!, canCost);
    });
  }

  public async createProduct(actor: ActorContext, input: CreateProductInput): Promise<Product> {
    const created = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "products.create");
      const { warehouseId, defaultLocationId } = await this.resolveDefaultWarehouseAndLocation(client);
      let locId = defaultLocationId;
      const locCode = input.location_code?.trim();
      if (locCode && locCode !== "DEFAULT") {
        const locRes = await client.query<{ location_id: string }>(
          `INSERT INTO storage_locations (tenant_id, warehouse_id, location_code, location_type, name)
           VALUES ($1, $2, $3, 'SKU_LOCATION', $4)
           ON CONFLICT (warehouse_id, location_code) DO UPDATE SET updated_at = NOW()
           RETURNING location_id`,
          [this.tenantId, warehouseId, locCode, `Vị trí tem kho ${locCode}`],
        );
        locId = locRes.rows[0]!.location_id;
      }

      const defaultCost = roundMoney(input.default_cost ?? 0);
      const supportsOddLot =
        input.supports_odd_lot_disposal !== undefined
          ? Boolean(input.supports_odd_lot_disposal)
          : (input.item_type ?? "FABRIC") === "FABRIC";
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO products (
           tenant_id, sku_code, width_cm, raw_spec_label, name, item_type, category,
           color_code, color_name, color_hex, composition, description, pack_spec, unit,
           conversion_factor, default_location_id, min_stock_qty, default_cost, avg_cost_price,
           sale_price, attributes, supports_odd_lot_disposal
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$18,$19,$20,$21)
         RETURNING *`,
        [
          this.tenantId,
          input.sku_code.trim(),
          input.width_cm ?? null,
          input.raw_spec_label?.trim() || null,
          input.name.trim(),
          input.item_type ?? "FABRIC",
          input.category ?? "Vải rèm",
          input.color_code ?? null,
          input.color_name ?? "Tiêu chuẩn",
          input.color_hex ?? "#64748b",
          input.composition ?? null,
          input.description ?? "",
          input.pack_spec ?? "Cây 50m",
          input.unit ?? "m",
          Number(input.conversion_factor ?? input.unit_conversions?.[0]?.factor ?? 1),
          locId,
          roundQty(input.min_stock_qty ?? 0),
          defaultCost,
          roundMoney(input.sale_price ?? 0),
          JSON.stringify(input.attributes ?? {}),
          supportsOddLot,
        ],
      );
      const row = res.rows[0]!;
      const initialQty = roundQty(input.on_hand_qty ?? 0);
      await client.query(
        `INSERT INTO stock_balances (tenant_id, warehouse_id, product_id, location_id, on_hand_qty)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (warehouse_id, product_id, location_id) DO NOTHING`,
        [this.tenantId, warehouseId, row.id, locId, initialQty],
      );
      return this.mapProductRow(
        { ...row, location_code: locCode || "DEFAULT", on_hand_qty: initialQty, reserved_qty: 0, damaged_qty: 0 },
        true,
      ) as Product;
    });

    this.cache.invalidateOnMutation({
      type: "product.created",
      entityId: created.id,
      entityKey: `product:${created.id}`,
      prefixes: ["products", "nxt", "availability"],
      version: created.version,
      updated_at: created.updated_at,
    });
    return created;
  }

  public async updateProduct(
    actor: ActorContext,
    productId: string,
    patch: Partial<CreateProductInput> & {
      status?: "ACTIVE" | "ARCHIVED";
      expected_version?: number;
    },
  ): Promise<Product> {
    const updated = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const canCreate = await this.hasDbPerm(client, "products.create");
      const canApprove = await this.hasDbPerm(client, "products.manage_approve");
      if (!canCreate && !canApprove) {
        throw new InventoryError("FORBIDDEN", "Không có quyền cập nhật sản phẩm.", 403);
      }

      const curRes = await client.query<Record<string, unknown>>(
        `SELECT p.*, sl.location_code
         FROM products p
         LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id
         WHERE p.id = $1::uuid
         FOR UPDATE OF p`,
        [productId],
      );
      const cur = curRes.rows[0];
      if (!cur) throw new InventoryError("NOT_FOUND", `Không tìm thấy sản phẩm ${productId}.`, 404);
      if (typeof patch.expected_version === "number" && Number(cur.version) !== patch.expected_version) {
        throw new InventoryError("STALE_VERSION_CONFLICT", "Phiên bản sản phẩm đã thay đổi, vui lòng tải lại.", 409);
      }

      const txCheck = await client.query<{ tx_count: number }>(
        `SELECT (
           (SELECT COUNT(*)::int FROM order_items WHERE product_id = $1::uuid)
           + (SELECT COUNT(*)::int FROM inventory_document_items WHERE product_id = $1::uuid)
           + (SELECT COUNT(*)::int FROM stock_movements WHERE product_id = $1::uuid)
           + (SELECT COUNT(*)::int FROM disposal_hold_lots WHERE product_id = $1::uuid)
           + (SELECT COUNT(*)::int FROM stock_balances WHERE product_id = $1::uuid AND reserved_qty > 0)
         )::int AS tx_count`,
        [productId],
      );
      const txCount = Number(txCheck.rows[0]?.tx_count ?? 0);
      const curFactor = Number(cur.conversion_factor ?? 1);
      const touchingLockedQuantFields =
        (patch.sku_code !== undefined && patch.sku_code.trim() !== String(cur.sku_code)) ||
        (patch.unit !== undefined && patch.unit.trim() !== String(cur.unit)) ||
        (patch.pack_spec !== undefined && patch.pack_spec.trim() !== String(cur.pack_spec)) ||
        (patch.conversion_factor !== undefined &&
          Math.abs(Number(patch.conversion_factor) - curFactor) > 1e-6);

      if (txCount > 0 && touchingLockedQuantFields) {
        throw new InventoryError("PRODUCT_TX_EDIT_LOCKED", FR_PROD_EDIT_LOCKED_MESSAGE, 409);
      }

      let nextLocationId: string | null = (cur.default_location_id as string | null) ?? null;
      let nextLocationCode: string | null = (cur.location_code as string | null) ?? "DEFAULT";
      if (patch.location_code !== undefined) {
        const { warehouseId, defaultLocationId } = await this.resolveDefaultWarehouseAndLocation(client);
        const locCode = patch.location_code?.trim();
        if (!locCode || locCode === "DEFAULT") {
          nextLocationId = defaultLocationId;
          nextLocationCode = "DEFAULT";
        } else {
          const locRes = await client.query<{ location_id: string }>(
            `INSERT INTO storage_locations (tenant_id, warehouse_id, location_code, location_type, name)
             VALUES ($1, $2, $3, 'SKU_LOCATION', $4)
             ON CONFLICT (warehouse_id, location_code) DO UPDATE SET updated_at = NOW()
             RETURNING location_id`,
            [this.tenantId, warehouseId, locCode, `Vị trí tem kho ${locCode}`],
          );
          nextLocationId = locRes.rows[0]!.location_id;
          nextLocationCode = locCode;
        }
      }

      const updRes = await client.query<Record<string, unknown>>(
        `UPDATE products
         SET sku_code = COALESCE($2, sku_code),
             name = COALESCE($3, name),
             item_type = COALESCE($4, item_type),
             category = COALESCE($5, category),
             width_cm = CASE WHEN $6::boolean THEN $7::numeric ELSE width_cm END,
             raw_spec_label = CASE WHEN $8::boolean THEN $9::varchar ELSE raw_spec_label END,
             description = COALESCE($10, description),
             pack_spec = COALESCE($11, pack_spec),
             unit = COALESCE($12, unit),
             conversion_factor = COALESCE($13, conversion_factor),
             default_location_id = $14::uuid,
             status = COALESCE($15, status),
             default_cost = COALESCE($16, default_cost),
             sale_price = COALESCE($17, sale_price),
             min_stock_qty = COALESCE($18, min_stock_qty),
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1::uuid
         RETURNING *`,
        [
          productId,
          patch.sku_code !== undefined ? patch.sku_code.trim() : null,
          patch.name !== undefined ? patch.name.trim() : null,
          patch.item_type ?? null,
          patch.category ?? null,
          patch.width_cm !== undefined,
          patch.width_cm ?? null,
          patch.raw_spec_label !== undefined,
          patch.raw_spec_label?.trim() || null,
          patch.description ?? null,
          patch.pack_spec !== undefined ? patch.pack_spec.trim() : null,
          patch.unit !== undefined ? patch.unit.trim() : null,
          patch.conversion_factor !== undefined ? Number(patch.conversion_factor) : null,
          nextLocationId,
          patch.status ?? null,
          patch.default_cost !== undefined ? roundMoney(patch.default_cost) : null,
          patch.sale_price !== undefined ? roundMoney(patch.sale_price) : null,
          patch.min_stock_qty !== undefined ? roundQty(patch.min_stock_qty) : null,
        ],
      );
      return this.mapProductRow(
        { ...updRes.rows[0]!, location_code: nextLocationCode, tx_count: txCount },
        true,
      ) as Product;
    });

    this.cache.invalidateOnMutation({
      type: "product.updated",
      entityId: updated.id,
      entityKey: `product:${updated.id}`,
      prefixes: ["products", "nxt", "availability"],
      version: updated.version,
      updated_at: updated.updated_at,
    });
    return updated;
  }

  public async deleteProductGuard(
    actor: ActorContext,
    productId: string,
  ): Promise<{ deleted: true; product_id: string }> {
    const res = await pgDeleteProduct(this.makeCtx(actor), productId);
    this.cache.invalidateOnMutation({
      type: "product.deleted",
      entityId: productId,
      entityKey: `product:${productId}`,
      prefixes: ["products", "nxt", "availability"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return { deleted: true, product_id: res.product_id };
  }

  public async archiveProduct(actor: ActorContext, productId: string): Promise<Product> {
    const archived = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "products.manage_approve");
      const res = await client.query<Record<string, unknown>>(
        `UPDATE products SET status = 'ARCHIVED', version = version + 1, updated_at = NOW()
         WHERE id = $1::uuid RETURNING *`,
        [productId],
      );
      if (res.rows.length === 0) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy sản phẩm ${productId}.`, 404);
      }
      return this.mapProductRow(res.rows[0]!, true) as Product;
    });
    this.cache.invalidateOnMutation({
      type: "product.archived",
      entityId: archived.id,
      entityKey: `product:${archived.id}`,
      prefixes: ["products", "nxt", "availability"],
      version: archived.version,
      updated_at: archived.updated_at,
    });
    return archived;
  }

  public async listOrders(
    actor: ActorContext,
    filter: {
      q?: string;
      order_status?: string;
      fulfillment_status?: string;
      payment_status?: string;
      from?: string;
      to?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<OrderRecord[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "orders.view");
      const params: unknown[] = [];
      const clauses: string[] = [];
      if (filter.q && filter.q.trim()) {
        const q = filter.q.trim();
        params.push(`%${q}%`);
        const p1 = params.length;
        params.push(`%${q.replace(/\s+/g, "")}%`);
        const p2 = params.length;
        clauses.push(
          `(o.order_no ILIKE $${p1} OR o.customer_name ILIKE $${p1} OR regexp_replace(o.customer_phone, '\\s+', '', 'g') ILIKE $${p2} OR EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.sku_code ILIKE $${p1}))`,
        );
      }
      if (filter.order_status) {
        params.push(filter.order_status);
        clauses.push(`o.order_status = $${params.length}`);
      }
      if (filter.fulfillment_status) {
        params.push(filter.fulfillment_status);
        clauses.push(`o.fulfillment_status = $${params.length}`);
      }
      if (filter.payment_status) {
        params.push(filter.payment_status);
        clauses.push(`o.payment_status = $${params.length}`);
      }
      if (filter.from) {
        params.push(filter.from);
        clauses.push(`o.order_date >= $${params.length}::date`);
      }
      if (filter.to) {
        params.push(filter.to);
        clauses.push(`o.order_date <= $${params.length}::date`);
      }

      const limit = Math.min(Math.max(Math.trunc(Number(filter.limit ?? 100)) || 100, 1), 500);
      const offset = Math.max(Math.trunc(Number(filter.offset ?? 0)) || 0, 0);
      params.push(limit);
      const limitParam = params.length;
      params.push(offset);
      const offsetParam = params.length;

      const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const ordRes = await client.query<Record<string, unknown>>(
        `SELECT o.*,
                u_cr.full_name AS created_by_name,
                u_cf.full_name AS confirmed_by_name,
                lo.id AS linked_outbound_id,
                lo.document_no AS linked_outbound_no,
                (lo.id IS NOT NULL) AS has_outbound
         FROM orders o
         LEFT JOIN inventory_users u_cr ON u_cr.id = o.created_by
         LEFT JOIN inventory_users u_cf ON u_cf.id = o.confirmed_by
         LEFT JOIN LATERAL (
           SELECT d.id, d.document_no
           FROM inventory_documents d
           WHERE d.doc_type IN ('OUTBOUND', 'DISPOSAL')
             AND (d.source_order_id = o.id OR d.ref_order_code = o.order_no)
           ORDER BY (d.doc_status <> 'CANCELLED') DESC, d.created_at DESC
           LIMIT 1
         ) lo ON TRUE
         ${whereSql}
         ORDER BY o.order_date DESC, o.created_at DESC
         LIMIT $${limitParam} OFFSET $${offsetParam}`,
        params,
      );
      if (ordRes.rows.length === 0) return [];
      const orderIds = ordRes.rows.map((r) => String(r.id));
      const itemsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM order_items WHERE order_id = ANY($1::uuid[])`,
        [orderIds],
      );
      const byOrder = new Map<string, OrderItemSnapshot[]>();
      for (const it of itemsRes.rows) {
        const oid = String(it.order_id);
        const list = byOrder.get(oid) ?? [];
        list.push({
          id: String(it.id),
          product_id: String(it.product_id),
          sku_code: String(it.sku_code),
          product_name: String(it.product_name),
          color_name: String(it.color_name ?? ""),
          pack_spec: String(it.pack_spec),
          unit: String(it.unit),
          sets_qty: Number(it.sets_qty ?? 0),
          qty: Number(it.qty),
          unit_price: Number(it.unit_price),
          total_price: Number(it.total_price),
          note: (it.note as string | null) ?? null,
        });
        byOrder.set(oid, list);
      }
      return ordRes.rows.map((o) => this.mapOrderRow(o, byOrder.get(String(o.id)) ?? []));
    });
  }

  public async getOrderById(actor: ActorContext, idOrNo: string): Promise<OrderRecord> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "orders.view");
      const isUuid = UUID_RE.test(idOrNo);
      const ordRes = await client.query<Record<string, unknown>>(
        `SELECT o.*,
                u_cr.full_name AS created_by_name,
                u_cf.full_name AS confirmed_by_name,
                lo.id AS linked_outbound_id,
                lo.document_no AS linked_outbound_no,
                (lo.id IS NOT NULL) AS has_outbound
         FROM orders o
         LEFT JOIN inventory_users u_cr ON u_cr.id = o.created_by
         LEFT JOIN inventory_users u_cf ON u_cf.id = o.confirmed_by
         LEFT JOIN LATERAL (
           SELECT d.id, d.document_no
           FROM inventory_documents d
           WHERE d.doc_type IN ('OUTBOUND', 'DISPOSAL')
             AND (d.source_order_id = o.id OR d.ref_order_code = o.order_no)
           ORDER BY (d.doc_status <> 'CANCELLED') DESC, d.created_at DESC
           LIMIT 1
         ) lo ON TRUE
         WHERE ${isUuid ? "o.id = $1::uuid" : "o.order_no = $1"}
         LIMIT 1`,
        [idOrNo],
      );
      const ord = ordRes.rows[0];
      if (!ord) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${idOrNo}.`, 404);
      }
      const itemsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM order_items WHERE order_id = $1::uuid`,
        [ord.id],
      );
      const items: OrderItemSnapshot[] = itemsRes.rows.map((it) => ({
        id: String(it.id),
        product_id: String(it.product_id),
        sku_code: String(it.sku_code),
        product_name: String(it.product_name),
        color_name: String(it.color_name ?? ""),
        pack_spec: String(it.pack_spec),
        unit: String(it.unit),
        sets_qty: Number(it.sets_qty ?? 0),
        qty: Number(it.qty),
        unit_price: Number(it.unit_price),
        total_price: Number(it.total_price),
        note: (it.note as string | null) ?? null,
      }));
      return this.mapOrderRow(ord, items);
    });
  }

  public async createOrderSnapshot(actor: ActorContext, input: CreateOrderInput): Promise<OrderRecord> {
    const created = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "orders.create");
      const snapItems: Array<Omit<OrderItemSnapshot, "id">> = [];
      for (const item of input.items) {
        const byUuid = item.product_id && UUID_RE.test(item.product_id);
        const pRes = await client.query<Record<string, unknown>>(
          `SELECT id, sku_code, name, color_name, pack_spec, unit, sale_price
           FROM products WHERE ${byUuid ? "id = $1::uuid" : "sku_code = $1"} LIMIT 1`,
          [byUuid ? item.product_id : (item.sku_code ?? item.product_id)],
        );
        const prod = pRes.rows[0];
        if (!prod) {
          throw new InventoryError("PRODUCT_NOT_FOUND", "Không tìm thấy sản phẩm trong đơn hàng.", 404);
        }
        const qty = roundQty(item.qty);
        const unitPrice = roundMoney(item.unit_price ?? Number(prod.sale_price ?? 0));
        snapItems.push({
          product_id: String(prod.id),
          sku_code: String(prod.sku_code),
          product_name: String(prod.name),
          color_name: String(prod.color_name ?? ""),
          pack_spec: item.pack_spec?.trim() || String(prod.pack_spec),
          unit: item.unit?.trim() || String(prod.unit),
          sets_qty: item.sets_qty ?? 0,
          qty,
          unit_price: unitPrice,
          total_price: roundMoney(qty * unitPrice),
          note: item.note?.trim() || null,
        });
      }

      const totals = calcOrderTotals(
        snapItems,
        input.discount_pct ?? 0,
        input.vat_pct ?? 0,
        input.shipping_fee ?? 0,
      );
      const orderNo =
        input.order_no?.trim() ||
        `DH-${new Date().getFullYear()}-${String(Math.floor(10000 + Math.random() * 90000))}`;
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      const ordRes = await client.query<Record<string, unknown>>(
        `INSERT INTO orders (
           tenant_id, order_no, order_date, order_status, fulfillment_status, payment_status,
           customer_name, customer_phone, customer_email,
           delivery_address, pickup_address, salesperson_name, bank_account_info, payment_method,
           discount_pct, vat_pct, shipping_fee, subtotal_amount, discount_amount, vat_amount, total_amount, created_by
         ) VALUES ($1,$2,COALESCE($3::date, CURRENT_DATE),'DRAFT','UNFULFILLED','UNPAID',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
         RETURNING *`,
        [
          this.tenantId,
          orderNo,
          input.order_date ?? null,
          input.customer_name.trim(),
          input.customer_phone.trim(),
          input.customer_email ?? null,
          input.delivery_address ?? "",
          input.pickup_address ?? "199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM",
          input.salesperson_name ?? "NGUYỄN NGỌC ANH TUẤN",
          input.bank_account_info ?? "5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng",
          input.payment_method ?? "BANK_TRANSFER",
          totals.discountPct,
          totals.vatPct,
          totals.shippingFee,
          totals.subtotal,
          totals.discountAmount,
          totals.vatAmount,
          totals.total,
          actorUuid,
        ],
      );
      const ord = ordRes.rows[0]!;
      const savedItems: OrderItemSnapshot[] = [];
      for (const s of snapItems) {
        const itRes = await client.query<Record<string, unknown>>(
          `INSERT INTO order_items (
             tenant_id, order_id, product_id, sku_code, product_name, color_name, pack_spec, unit, sets_qty, qty, unit_price, note
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
          [
            this.tenantId,
            ord.id,
            s.product_id,
            s.sku_code,
            s.product_name,
            s.color_name,
            s.pack_spec,
            s.unit,
            s.sets_qty,
            s.qty,
            s.unit_price,
            s.note ?? null,
          ],
        );
        savedItems.push({ ...s, id: String(itRes.rows[0]!.id) });
      }
      return this.mapOrderRow({ ...ord, has_outbound: false, linked_outbound_id: null, linked_outbound_no: null }, savedItems);
    });

    this.cache.invalidateOnMutation({
      type: "order.created",
      entityId: created.id,
      entityKey: `order:${created.id}`,
      prefixes: ["orders", "nxt", "availability"],
      version: created.version,
      updated_at: created.updated_at,
    });
    void this.dispatchInAppNotificationSafe({
      eventType: "ORDER_CREATED",
      title: `Đơn hàng mới ${created.order_no}`,
      body: `Khách hàng ${created.customer_name} • Tổng ${created.total_amount.toLocaleString("vi-VN")} đ.`,
      entityType: "ORDER",
      entityId: created.order_no,
    });
    return created;
  }

  /**
   * FR-ORD-GIN Step 2 (PostgreSQL): Atomic Order Confirmation (DRAFT -> CONFIRMED),
   * FLOOR_METER availability validation, reserved_qty increment, and idempotent auto-creation
   * of 1 DRAFT SALE outbound slip linked via source_order_id.
   */
  public async confirmOrder(
    orderId: string,
    actor: ActorContext,
    options: { allow_overdraft?: boolean; override_reason?: string | null } = {},
  ): Promise<ConfirmOrderResult> {
    const result = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const canCreate = await this.hasDbPerm(client, "orders.create");
      const canApprove = await this.hasDbPerm(client, "orders.cancel_approve");
      if (!canCreate && !canApprove) {
        throw new InventoryError("FORBIDDEN", "Thiếu quyền xác nhận đơn hàng.", 403);
      }

      const isUuid = UUID_RE.test(orderId);
      const ordRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM orders WHERE ${isUuid ? "id = $1::uuid" : "order_no = $1"} FOR UPDATE`,
        [orderId],
      );
      const ord = ordRes.rows[0];
      if (!ord) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${orderId}.`, 404);
      }
      const ordId = String(ord.id);
      const ordNo = String(ord.order_no);

      const itemsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM order_items WHERE order_id = $1::uuid ORDER BY product_id ASC, id ASC`,
        [ordId],
      );
      const orderItems: OrderItemSnapshot[] = itemsRes.rows.map((it) => ({
        id: String(it.id),
        product_id: String(it.product_id),
        sku_code: String(it.sku_code),
        product_name: String(it.product_name),
        color_name: String(it.color_name ?? ""),
        pack_spec: String(it.pack_spec),
        unit: String(it.unit),
        sets_qty: Number(it.sets_qty ?? 0),
        qty: Number(it.qty),
        unit_price: Number(it.unit_price),
        total_price: Number(it.total_price),
        note: (it.note as string | null) ?? null,
      }));

      // Idempotency: if already CONFIRMED, return existing order & active SALE outbound slip
      if (String(ord.order_status) === "CONFIRMED") {
        const existingSlipRes = await client.query<{ id: string }>(
          `SELECT id FROM inventory_documents
           WHERE doc_type = 'OUTBOUND'
             AND outbound_reason = 'SALE'
             AND doc_status <> 'CANCELLED'
             AND (source_order_id = $1::uuid OR ref_order_code = $2)
           ORDER BY created_at DESC LIMIT 1`,
          [ordId, ordNo],
        );
        if (existingSlipRes.rows[0]) {
          const slip = (await this.loadDocumentWithItems(client, existingSlipRes.rows[0].id, false))!;
          return {
            order: this.mapOrderRow(
              { ...ord, has_outbound: true, linked_outbound_id: slip.id, linked_outbound_no: slip.document_no },
              orderItems,
            ),
            outbound_slip: slip,
            idempotent_replay: true,
          };
        }
      }

      if (String(ord.order_status) !== "DRAFT" && String(ord.order_status) !== "NEW") {
        throw new InventoryError(
          "INVALID_ORDER_STATUS",
          `Không thể xác nhận đơn hàng ${ordNo} đang ở trạng thái ${String(ord.order_status)}.`,
          409,
        );
      }

      const cfgRes = await client.query<{ config_value: string }>(
        `SELECT config_value FROM sys_config WHERE config_key = 'sellable_rounding_mode' LIMIT 1`,
      );
      const roundingMode = cfgRes.rows[0]?.config_value === "EXACT" ? "EXACT" : "FLOOR_METER";
      const { warehouseId, defaultLocationId } = await this.resolveDefaultWarehouseAndLocation(client);

      // Lock products & stock_balances in product_id ASC order
      const requiredByProduct = new Map<string, number>();
      for (const it of orderItems) {
        requiredByProduct.set(it.product_id, roundQty((requiredByProduct.get(it.product_id) ?? 0) + it.qty));
      }
      const sortedProductIds = Array.from(requiredByProduct.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

      const prodMeta = new Map<
        string,
        { sku_code: string; item_type: ItemType; unit: string; default_location_id: string; avg_cost_price: number }
      >();
      const shortages: string[] = [];

      for (const pid of sortedProductIds) {
        const pRes = await client.query<Record<string, unknown>>(
          `SELECT id, sku_code, item_type, unit, default_location_id, avg_cost_price
           FROM products WHERE id = $1::uuid FOR UPDATE`,
          [pid],
        );
        const prod = pRes.rows[0];
        if (!prod) {
          throw new InventoryError("PRODUCT_NOT_FOUND", `Không tìm thấy sản phẩm ${pid}.`, 404);
        }
        const itemType = (prod.item_type as ItemType) ?? "FABRIC";
        const locId = String(prod.default_location_id ?? defaultLocationId);
        prodMeta.set(pid, {
          sku_code: String(prod.sku_code),
          item_type: itemType,
          unit: String(prod.unit ?? "m"),
          default_location_id: locId,
          avg_cost_price: Number(prod.avg_cost_price ?? 0),
        });
        if (itemType === "SERVICE") continue;

        const balRes = await client.query<{ on_hand: number; reserved: number }>(
          `SELECT COALESCE(SUM(on_hand_qty), 0)::numeric AS on_hand,
                  COALESCE(SUM(reserved_qty), 0)::numeric AS reserved
           FROM stock_balances
           WHERE warehouse_id = $1::uuid AND product_id = $2::uuid`,
          [warehouseId, pid],
        );
        const onHand = Number(balRes.rows[0]?.on_hand ?? 0);
        const reserved = Number(balRes.rows[0]?.reserved ?? 0);
        const rawAvail = Math.max(0, roundQty(onHand - reserved));
        const sellableAvail = calcFloorSellableQty(rawAvail, itemType, roundingMode);
        const reqQty = requiredByProduct.get(pid)!;
        if (reqQty > sellableAvail) {
          const lack = roundQty(reqQty - sellableAvail);
          shortages.push(
            `${String(prod.sku_code)}: cần ${reqQty}${String(prod.unit)}, khả dụng (${roundingMode}) ${sellableAvail}${String(prod.unit)} (thiếu ${lack}${String(prod.unit)})`,
          );
        }
      }

      const allowOverdraft = Boolean(options.allow_overdraft);
      if (shortages.length > 0) {
        if (!allowOverdraft) {
          throw new InventoryError(
            "INSUFFICIENT_STOCK",
            `Không đủ tồn khả dụng để xác nhận đơn ${ordNo}: ${shortages.join("; ")}.`,
            409,
          );
        }
        const canOverride =
          canApprove ||
          (await this.hasDbPerm(client, "outbound.confirm")) ||
          (await this.hasDbPerm(client, "users.manage"));
        if (!canOverride) {
          throw new InventoryError(
            "FORBIDDEN_OVERDRAFT",
            "Bạn không có quyền duyệt xác nhận đơn vượt tồn khả dụng.",
            403,
          );
        }
        if (!options.override_reason || options.override_reason.trim().length < 3) {
          throw new InventoryError(
            "OVERRIDE_REASON_REQUIRED",
            "Bắt buộc nhập lý do tối thiểu 3 ký tự khi duyệt xác nhận đơn vượt tồn khả dụng.",
            400,
          );
        }
      }

      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;

      // 1. Increment reserved_qty atomically
      for (const pid of sortedProductIds) {
        const meta = prodMeta.get(pid)!;
        if (meta.item_type === "SERVICE") continue;
        const reqQty = requiredByProduct.get(pid)!;
        await client.query(
          `INSERT INTO stock_balances (tenant_id, warehouse_id, product_id, location_id, on_hand_qty, reserved_qty, damaged_qty)
           VALUES ($1, $2, $3, $4, 0, 0, 0)
           ON CONFLICT (warehouse_id, product_id, location_id) DO NOTHING`,
          [this.tenantId, warehouseId, pid, meta.default_location_id],
        );
        const balUpd = await client.query<{ reserved_qty: number }>(
          `UPDATE stock_balances
           SET reserved_qty = ROUND(reserved_qty + $4, 2),
               version = version + 1,
               updated_at = NOW()
           WHERE warehouse_id = $1::uuid AND product_id = $2::uuid AND location_id = $3::uuid
           RETURNING reserved_qty`,
          [warehouseId, pid, meta.default_location_id, reqQty],
        );
        await client.query(
          `INSERT INTO stock_movements (
             tenant_id, warehouse_id, location_id, product_id, order_id,
             movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
           ) VALUES ($1,$2,$3,$4,$5,'ORDER_CONFIRMED_RESERVE','RESERVED',$6,$7,$8,$9)`,
          [
            this.tenantId,
            warehouseId,
            meta.default_location_id,
            pid,
            ordId,
            reqQty,
            meta.avg_cost_price,
            Number(balUpd.rows[0]?.reserved_qty ?? reqQty),
            actorUuid,
          ],
        );
      }

      // 2. Auto-create exactly 1 DRAFT SALE outbound slip linked via source_order_id
      let slipId: string;
      const existingSlipRes = await client.query<{ id: string }>(
        `SELECT id FROM inventory_documents
         WHERE doc_type = 'OUTBOUND'
           AND outbound_reason = 'SALE'
           AND doc_status <> 'CANCELLED'
           AND (source_order_id = $1::uuid OR ref_order_code = $2)
         LIMIT 1`,
        [ordId, ordNo],
      );
      if (existingSlipRes.rows[0]) {
        slipId = existingSlipRes.rows[0].id;
      } else {
        const docNo = `PX-${new Date().getFullYear()}-${String(Math.floor(10000 + Math.random() * 90000))}`;
        const docIns = await client.query<{ id: string }>(
          `INSERT INTO inventory_documents (
             tenant_id, document_no, doc_type, doc_status, outbound_reason, warehouse_id,
             source_order_id, ref_order_code, receiver_name, pickup_address, doc_date, is_disposal, note, created_by
           ) VALUES ($1,$2,'OUTBOUND','DRAFT','SALE',$3,$4,$5,$6,$7,CURRENT_DATE,FALSE,$8,$9)
           RETURNING id`,
          [
            this.tenantId,
            docNo,
            warehouseId,
            ordId,
            ordNo,
            String(ord.customer_name),
            String(ord.pickup_address ?? "Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM"),
            `Phiếu xuất bán tự động sinh từ đơn hàng ${ordNo}`,
            actorUuid,
          ],
        );
        slipId = docIns.rows[0]!.id;
        for (const it of orderItems) {
          const meta = prodMeta.get(it.product_id)!;
          await client.query(
            `INSERT INTO inventory_document_items (
               tenant_id, document_id, product_id, location_id, qty, pack_spec, unit, note
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              this.tenantId,
              slipId,
              it.product_id,
              meta.default_location_id,
              roundQty(it.qty),
              it.pack_spec,
              it.unit,
              it.note ?? null,
            ],
          );
        }
      }

      // 3. Set order_status = CONFIRMED & record confirmed_by / confirmed_at (FR-ORD-AUDIT)
      await client.query("SELECT set_config('app.inv_rpc_bypass_guard', 'true', true)");
      const updOrdRes = await client.query<Record<string, unknown>>(
        `UPDATE orders
         SET order_status = 'CONFIRMED',
             confirmed_by = $2::uuid,
             confirmed_at = NOW()
         WHERE id = $1::uuid
         RETURNING *`,
        [ordId, actorUuid],
      );
      await client.query("SELECT set_config('app.inv_rpc_bypass_guard', 'false', true)");

      const slip = (await this.loadDocumentWithItems(client, slipId, false))!;
      const actorType = resolveAuditActorType(actor);
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address,
           action_type, entity_table, entity_id, old_values, new_values, reason
         ) VALUES ($1,$2,$3,$4,$5,$6,'orders',$7::uuid,$8::jsonb,$9::jsonb,$10)`,
        [
          this.tenantId,
          actorType === "SYSADMIN" ? null : actorUuid,
          actorType === "SYSADMIN" ? "SYSADMIN" : actor.role,
          actorType,
          actor.ipAddress ?? null,
          shortages.length > 0 && allowOverdraft ? "ORDER_CONFIRM_OVERDRAFT_APPROVED" : "ORDER_CONFIRMED",
          ordId,
          JSON.stringify({ order_status: ord.order_status }),
          JSON.stringify({
            order_status: "CONFIRMED",
            outbound_slip_id: slip.id,
            outbound_slip_no: slip.document_no,
            overdraft_override: shortages.length > 0 && allowOverdraft,
            shortages: shortages.length > 0 ? shortages : undefined,
          }),
          shortages.length > 0 && allowOverdraft
            ? options.override_reason!.trim()
            : `Xác nhận đơn ${ordNo} và tự động sinh phiếu xuất bán ${slip.document_no} (DRAFT)`,
        ],
      );

      return {
        order: this.mapOrderRow(
          { ...updOrdRes.rows[0]!, has_outbound: true, linked_outbound_id: slip.id, linked_outbound_no: slip.document_no },
          orderItems,
        ),
        outbound_slip: slip,
        idempotent_replay: false,
      };
    });

    this.cache.invalidateOnMutation({
      type: "order.confirmed",
      entityId: result.order.id,
      entityKey: `order:${result.order.id}`,
      prefixes: ["orders", "outbound", "products", "availability", "nxt"],
      version: result.order.version,
      updated_at: result.order.updated_at,
    });
    if (!result.idempotent_replay) {
      void this.dispatchInAppNotificationSafe({
        eventType: "ORDER_CONFIRMED",
        title: `Đơn hàng ${result.order.order_no} đã xác nhận`,
        body: `Tự động tạo phiếu xuất bán ${result.outbound_slip.document_no} (DRAFT) cho KH ${result.order.customer_name}.`,
        entityType: "ORDER",
        entityId: result.order.order_no,
      });
    }
    return result;
  }

  /**
   * FR-ORD-GIN Pre-dispatch Cancellation Sync (PostgreSQL):
   * Atomically releases reserved_qty (if CONFIRMED) and cancels linked DRAFT/NEW outbound slip.
   */
  public async cancelOrder(
    orderId: string,
    actor: ActorContext,
    options: { reason?: string | null } = {},
  ): Promise<CancelOrderResult> {
    const result = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const canCreate = await this.hasDbPerm(client, "orders.create");
      const canApprove = await this.hasDbPerm(client, "orders.cancel_approve");

      const isUuid = UUID_RE.test(orderId);
      const ordRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM orders WHERE ${isUuid ? "id = $1::uuid" : "order_no = $1"} FOR UPDATE`,
        [orderId],
      );
      const ord = ordRes.rows[0];
      if (!ord) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${orderId}.`, 404);
      }
      const ordId = String(ord.id);
      const ordNo = String(ord.order_no);
      const prevStatus = String(ord.order_status);
      const fulfillment = String(ord.fulfillment_status);

      const itemsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM order_items WHERE order_id = $1::uuid ORDER BY product_id ASC, id ASC`,
        [ordId],
      );
      const orderItems: OrderItemSnapshot[] = itemsRes.rows.map((it) => ({
        id: String(it.id),
        product_id: String(it.product_id),
        sku_code: String(it.sku_code),
        product_name: String(it.product_name),
        color_name: String(it.color_name ?? ""),
        pack_spec: String(it.pack_spec),
        unit: String(it.unit),
        sets_qty: Number(it.sets_qty ?? 0),
        qty: Number(it.qty),
        unit_price: Number(it.unit_price),
        total_price: Number(it.total_price),
        note: (it.note as string | null) ?? null,
      }));

      if (prevStatus === "CANCELLED") {
        const linkedRes = await client.query<{ id: string }>(
          `SELECT id FROM inventory_documents
           WHERE doc_type = 'OUTBOUND' AND (source_order_id = $1::uuid OR ref_order_code = $2)
           ORDER BY created_at DESC LIMIT 1`,
          [ordId, ordNo],
        );
        const linkedSlip = linkedRes.rows[0]
          ? await this.loadDocumentWithItems(client, linkedRes.rows[0].id, false)
          : null;
        return {
          order: this.mapOrderRow(
            {
              ...ord,
              has_outbound: Boolean(linkedSlip),
              linked_outbound_id: linkedSlip?.id ?? null,
              linked_outbound_no: linkedSlip?.document_no ?? null,
            },
            orderItems,
          ),
          cancelled_outbound_slip: linkedSlip,
          released_reserved: false,
          idempotent_replay: true,
        };
      }

      if (prevStatus === "DRAFT" || prevStatus === "NEW") {
        if (!canCreate && !canApprove) {
          throw new InventoryError("FORBIDDEN", "Thiếu quyền hủy đơn hàng ở trạng thái Mới/Nháp.", 403);
        }
      } else if (!canApprove) {
        throw new InventoryError(
          "STATE_GUARD_VIOLATION",
          `Đơn hàng ${ordNo} đã qua trạng thái Nháp (${prevStatus}) — yêu cầu quyền orders.cancel_approve để hủy.`,
          403,
        );
      }

      if (fulfillment !== "UNFULFILLED" && fulfillment !== "NOT_SHIPPED") {
        throw new InventoryError(
          "ORDER_ALREADY_DISPATCHED",
          `Đơn hàng ${ordNo} đang ở trạng thái vận chuyển ${fulfillment} — không thể hủy theo luồng trước xuất kho.`,
          409,
        );
      }

      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      const { warehouseId, defaultLocationId } = await this.resolveDefaultWarehouseAndLocation(client);
      let releasedReserved = false;

      if (prevStatus === "CONFIRMED") {
        const reservedByProduct = new Map<string, number>();
        for (const it of orderItems) {
          reservedByProduct.set(it.product_id, roundQty((reservedByProduct.get(it.product_id) ?? 0) + it.qty));
        }
        const sortedPids = Array.from(reservedByProduct.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const pid of sortedPids) {
          const pRes = await client.query<{ item_type: ItemType; default_location_id: string | null; avg_cost_price: number }>(
            `SELECT item_type, default_location_id, avg_cost_price FROM products WHERE id = $1::uuid FOR UPDATE`,
            [pid],
          );
          const prod = pRes.rows[0];
          if (!prod || prod.item_type === "SERVICE") continue;
          const relQty = reservedByProduct.get(pid)!;
          const locId = prod.default_location_id ?? defaultLocationId;
          const balUpd = await client.query<{ reserved_qty: number }>(
            `UPDATE stock_balances
             SET reserved_qty = GREATEST(0, ROUND(reserved_qty - $4, 2)),
                 version = version + 1,
                 updated_at = NOW()
             WHERE warehouse_id = $1::uuid AND product_id = $2::uuid AND location_id = $3::uuid
             RETURNING reserved_qty`,
            [warehouseId, pid, locId, relQty],
          );
          if (balUpd.rows[0]) {
            await client.query(
              `INSERT INTO stock_movements (
                 tenant_id, warehouse_id, location_id, product_id, order_id,
                 movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
               ) VALUES ($1,$2,$3,$4,$5,'ORDER_CANCELLED_RELEASE','RESERVED',$6,$7,$8,$9)`,
              [
                this.tenantId,
                warehouseId,
                locId,
                pid,
                ordId,
                -relQty,
                Number(prod.avg_cost_price ?? 0),
                Number(balUpd.rows[0].reserved_qty),
                actorUuid,
              ],
            );
            releasedReserved = true;
          }
        }
      }

      // Cancel linked DRAFT / NEW outbound slips
      await client.query("SELECT set_config('app.inv_rpc_bypass_guard', 'true', true)");
      const cancelSlipRes = await client.query<{ id: string }>(
        `UPDATE inventory_documents
         SET doc_status = 'CANCELLED',
             note = CASE WHEN note IS NULL OR btrim(note) = '' THEN $3 ELSE note || ' | ' || $3 END
         WHERE doc_type = 'OUTBOUND'
           AND (source_order_id = $1::uuid OR ref_order_code = $2)
           AND doc_status::text IN ('DRAFT', 'NEW')
         RETURNING id`,
        [ordId, ordNo, `Tự động hủy do hủy đơn ${ordNo}`],
      );
      const cancelReason = options.reason?.trim() || "Hủy đơn hàng trước khi xuất kho";
      const updOrdRes = await client.query<Record<string, unknown>>(
        `UPDATE orders
         SET order_status = 'CANCELLED',
             cancel_reason = $2,
             cancelled_by = $3
         WHERE id = $1::uuid
         RETURNING *`,
        [ordId, cancelReason, actorUuid],
      );
      await client.query("SELECT set_config('app.inv_rpc_bypass_guard', 'false', true)");

      const cancelledSlip = cancelSlipRes.rows[0]
        ? await this.loadDocumentWithItems(client, cancelSlipRes.rows[0].id, false)
        : null;

      const actorType = resolveAuditActorType(actor);
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address,
           action_type, entity_table, entity_id, old_values, new_values, reason
         ) VALUES ($1,$2,$3,$4,$5,'ORDER_CANCELLED_PRE_DISPATCH','orders',$6::uuid,$7::jsonb,$8::jsonb,$9)`,
        [
          this.tenantId,
          actorType === "SYSADMIN" ? null : actorUuid,
          actorType === "SYSADMIN" ? "SYSADMIN" : actor.role,
          actorType,
          actor.ipAddress ?? null,
          ordId,
          JSON.stringify({ order_status: prevStatus, fulfillment_status: fulfillment }),
          JSON.stringify({
            order_status: "CANCELLED",
            released_reserved: releasedReserved,
            cancelled_outbound_id: cancelledSlip?.id ?? null,
            cancelled_outbound_no: cancelledSlip?.document_no ?? null,
          }),
          cancelReason,
        ],
      );

      return {
        order: this.mapOrderRow(
          {
            ...updOrdRes.rows[0]!,
            has_outbound: Boolean(cancelledSlip),
            linked_outbound_id: cancelledSlip?.id ?? null,
            linked_outbound_no: cancelledSlip?.document_no ?? null,
          },
          orderItems,
        ),
        cancelled_outbound_slip: cancelledSlip,
        released_reserved: releasedReserved,
        idempotent_replay: false,
      };
    });

    this.cache.invalidateOnMutation({
      type: "order.cancelled",
      entityId: result.order.id,
      entityKey: `order:${result.order.id}`,
      prefixes: ["orders", "outbound", "products", "availability", "nxt"],
      version: result.order.version,
      updated_at: result.order.updated_at,
    });
    return result;
  }

  /**
   * FR-ORD-GIN Order Cloning (PostgreSQL):
   * Copies customer info, items, expected qty, and notes into a fresh DRAFT / UNFULFILLED / UNPAID order
   * and returns live real-time available_qty for each line.
   */
  public async cloneOrder(actor: ActorContext, sourceOrderId: string): Promise<CloneOrderResult> {
    const source = await this.getOrderById(actor, sourceOrderId);
    const cloned = await this.createOrderSnapshot(actor, {
      order_date: getVietnamTodayIso(),
      customer_name: source.customer_name,
      customer_phone: source.customer_phone,
      customer_email: source.customer_email,
      delivery_address: source.delivery_address,
      pickup_address: source.pickup_address,
      salesperson_name: source.salesperson_name,
      bank_account_info: source.bank_account_info,
      payment_method: source.payment_method,
      discount_pct: source.discount_pct,
      vat_pct: source.vat_pct,
      shipping_fee: source.shipping_fee,
      items: source.items.map((it) => ({
        product_id: it.product_id,
        sku_code: it.sku_code,
        pack_spec: it.pack_spec,
        unit: it.unit,
        sets_qty: it.sets_qty,
        qty: it.qty,
        unit_price: it.unit_price,
        note: it.note ?? null,
      })),
    });

    const lineAvailability = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const cfgRes = await client.query<{ config_value: string }>(
        `SELECT config_value FROM sys_config WHERE config_key = 'sellable_rounding_mode' LIMIT 1`,
      );
      const roundingMode = cfgRes.rows[0]?.config_value === "EXACT" ? "EXACT" : "FLOOR_METER";
      const { warehouseId } = await this.resolveDefaultWarehouseAndLocation(client);
      const pids = Array.from(new Set(cloned.items.map((i) => i.product_id)));
      const stockRes = await client.query<{
        id: string;
        sku_code: string;
        item_type: ItemType;
        unit: string;
        on_hand: number;
        reserved: number;
      }>(
        `SELECT p.id, p.sku_code, p.item_type, p.unit,
                COALESCE(SUM(sb.on_hand_qty), 0)::numeric AS on_hand,
                COALESCE(SUM(sb.reserved_qty), 0)::numeric AS reserved
         FROM products p
         LEFT JOIN stock_balances sb ON sb.product_id = p.id AND sb.warehouse_id = $2::uuid
         WHERE p.id = ANY($1::uuid[])
         GROUP BY p.id`,
        [pids, warehouseId],
      );
      const byPid = new Map(stockRes.rows.map((r) => [String(r.id), r]));

      const actorType = resolveAuditActorType(actor);
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address,
           action_type, entity_table, entity_id, new_values, reason
         ) VALUES ($1,$2,$3,$4,$5,'ORDER_CLONED','orders',$6::uuid,$7::jsonb,$8)`,
        [
          this.tenantId,
          actorType === "SYSADMIN" ? null : actorUuid,
          actorType === "SYSADMIN" ? "SYSADMIN" : actor.role,
          actorType,
          actor.ipAddress ?? null,
          cloned.id,
          JSON.stringify({
            order_no: cloned.order_no,
            cloned_from_order_id: source.id,
            cloned_from_order_no: source.order_no,
          }),
          `Nhân bản đơn hàng ${source.order_no} -> ${cloned.order_no} (DRAFT)`,
        ],
      );

      return cloned.items.map((it): OrderLineAvailability => {
        const st = byPid.get(it.product_id);
        const onHand = Number(st?.on_hand ?? 0);
        const reserved = Number(st?.reserved ?? 0);
        const rawAvail = Math.max(0, roundQty(onHand - reserved));
        const itemType = st?.item_type ?? "FABRIC";
        return {
          product_id: it.product_id,
          sku_code: it.sku_code,
          item_type: itemType,
          unit: st?.unit ?? it.unit,
          on_hand_qty: onHand,
          reserved_qty: reserved,
          available_qty: rawAvail,
          sellable_floor_qty: calcFloorSellableQty(rawAvail, itemType, roundingMode),
        };
      });
    });

    return {
      order: cloned,
      source_order_id: source.id,
      source_order_no: source.order_no,
      line_availability: lineAvailability,
    };
  }

  public async updateOrder(
    actor: ActorContext,
    orderId: string,
    patch: Record<string, unknown>,
  ): Promise<OrderRecord> {
    const updated = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const curRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM orders WHERE id = $1::uuid FOR UPDATE`,
        [orderId],
      );
      const cur = curRes.rows[0];
      if (!cur) throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn ${orderId}.`, 404);

      let nextSubtotal = Number(cur.subtotal_amount ?? 0);
      let nextDiscountPct =
        typeof patch.discount_pct === "number" ? patch.discount_pct : Number(cur.discount_pct ?? 0);
      let nextVatPct = typeof patch.vat_pct === "number" ? patch.vat_pct : Number(cur.vat_pct ?? 0);
      let nextShippingFee =
        typeof patch.shipping_fee === "number" ? patch.shipping_fee : Number(cur.shipping_fee ?? 0);
      let nextDiscountAmt = Number(cur.discount_amount ?? 0);
      let nextVatAmt = Number(cur.vat_amount ?? 0);
      let nextTotal = Number(cur.total_amount ?? 0);

      const rawItems = Array.isArray(patch.items) ? (patch.items as CreateOrderInput["items"]) : null;
      if (rawItems && rawItems.length > 0) {
        const snapItems: Array<Omit<OrderItemSnapshot, "id">> = [];
        for (const item of rawItems) {
          const byUuid = item.product_id && UUID_RE.test(item.product_id);
          const pRes = await client.query<Record<string, unknown>>(
            `SELECT id, sku_code, name, color_name, pack_spec, unit, sale_price
             FROM products WHERE ${byUuid ? "id = $1::uuid" : "sku_code = $1"} LIMIT 1`,
            [byUuid ? item.product_id : (item.sku_code ?? item.product_id)],
          );
          const prod = pRes.rows[0];
          if (!prod) {
            throw new InventoryError("PRODUCT_NOT_FOUND", "Không tìm thấy sản phẩm trong đơn hàng.", 404);
          }
          const qty = roundQty(item.qty);
          const unitPrice = roundMoney(item.unit_price ?? Number(prod.sale_price ?? 0));
          snapItems.push({
            product_id: String(prod.id),
            sku_code: String(prod.sku_code),
            product_name: String(prod.name),
            color_name: String(prod.color_name ?? ""),
            pack_spec: item.pack_spec?.trim() || String(prod.pack_spec),
            unit: item.unit?.trim() || String(prod.unit),
            sets_qty: item.sets_qty ?? 0,
            qty,
            unit_price: unitPrice,
            total_price: roundMoney(qty * unitPrice),
            note: item.note?.trim() || null,
          });
        }

        await client.query(`DELETE FROM order_items WHERE order_id = $1::uuid`, [orderId]);
        for (const s of snapItems) {
          await client.query(
            `INSERT INTO order_items (
               tenant_id, order_id, product_id, sku_code, product_name, color_name, pack_spec, unit, sets_qty, qty, unit_price, note
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
              this.tenantId,
              orderId,
              s.product_id,
              s.sku_code,
              s.product_name,
              s.color_name,
              s.pack_spec,
              s.unit,
              s.sets_qty,
              s.qty,
              s.unit_price,
              s.note ?? null,
            ],
          );
        }
        const totals = calcOrderTotals(snapItems, nextDiscountPct, nextVatPct, nextShippingFee);
        nextSubtotal = totals.subtotal;
        nextDiscountAmt = totals.discountAmount;
        nextVatAmt = totals.vatAmount;
        nextTotal = totals.total;
      } else if (
        patch.discount_pct !== undefined ||
        patch.vat_pct !== undefined ||
        patch.shipping_fee !== undefined
      ) {
        const curItems = await client.query<{ qty: number; unit_price: number }>(
          `SELECT qty, unit_price FROM order_items WHERE order_id = $1::uuid`,
          [orderId],
        );
        const totals = calcOrderTotals(
          curItems.rows.map((r) => ({ qty: Number(r.qty), unit_price: Number(r.unit_price) })),
          nextDiscountPct,
          nextVatPct,
          nextShippingFee,
        );
        nextSubtotal = totals.subtotal;
        nextDiscountAmt = totals.discountAmount;
        nextVatAmt = totals.vatAmount;
        nextTotal = totals.total;
      }

      const res = await client.query<Record<string, unknown>>(
        `UPDATE orders
         SET customer_name = COALESCE($2, customer_name),
             customer_phone = COALESCE($3, customer_phone),
             customer_email = COALESCE($4, customer_email),
             delivery_address = COALESCE($5, delivery_address),
             salesperson_name = COALESCE($6, salesperson_name),
             bank_account_info = COALESCE($7, bank_account_info),
             payment_method = COALESCE($8, payment_method),
             order_status = COALESCE($9::inv_order_status, order_status),
             fulfillment_status = COALESCE($10::inv_fulfillment_status, fulfillment_status),
             payment_status = COALESCE($11::inv_payment_status, payment_status),
             cancel_reason = COALESCE($12, cancel_reason),
             discount_pct = $13,
             vat_pct = $14,
             shipping_fee = $15,
             subtotal_amount = $16,
             discount_amount = $17,
             vat_amount = $18,
             total_amount = $19
         WHERE id = $1::uuid
         RETURNING *`,
        [
          orderId,
          patch.customer_name ?? null,
          patch.customer_phone ?? null,
          patch.customer_email ?? null,
          patch.delivery_address ?? null,
          patch.salesperson_name ?? null,
          patch.bank_account_info ?? null,
          patch.payment_method ?? null,
          patch.order_status ?? null,
          patch.fulfillment_status ?? null,
          patch.payment_status ?? null,
          patch.cancel_reason ?? null,
          nextDiscountPct,
          nextVatPct,
          nextShippingFee,
          nextSubtotal,
          nextDiscountAmt,
          nextVatAmt,
          nextTotal,
        ],
      );
      if (res.rows.length === 0) throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn ${orderId}.`, 404);
      const itemsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM order_items WHERE order_id = $1::uuid`,
        [orderId],
      );
      const items: OrderItemSnapshot[] = itemsRes.rows.map((it) => ({
        id: String(it.id),
        product_id: String(it.product_id),
        sku_code: String(it.sku_code),
        product_name: String(it.product_name),
        color_name: String(it.color_name ?? ""),
        pack_spec: String(it.pack_spec),
        unit: String(it.unit),
        sets_qty: Number(it.sets_qty ?? 0),
        qty: Number(it.qty),
        unit_price: Number(it.unit_price),
        total_price: Number(it.total_price),
        note: (it.note as string | null) ?? null,
      }));
      return this.mapOrderRow(res.rows[0]!, items);
    });
    this.cache.invalidateOnMutation({
      type: "order.updated",
      entityId: updated.id,
      entityKey: `order:${updated.id}`,
      prefixes: ["orders", "nxt", "availability"],
      version: updated.version,
      updated_at: updated.updated_at,
    });
    return updated;
  }

  public async deleteOrder(actor: ActorContext, orderId: string): Promise<{ deleted: true; order_id: string }> {
    await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const res = await client.query(`DELETE FROM orders WHERE id = $1::uuid`, [orderId]);
      if ((res.rowCount ?? 0) === 0) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${orderId}.`, 404);
      }
    });
    this.cache.invalidateOnMutation({
      type: "order.deleted",
      entityId: orderId,
      entityKey: `order:${orderId}`,
      prefixes: ["orders", "nxt"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return { deleted: true, order_id: orderId };
  }

  public async getProvisionalSlip(actor: ActorContext, orderId: string): Promise<ProvisionalSlipPayload> {
    await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "orders.slip_export");
    });
    const order = await this.getOrderById(actor, orderId);
    return {
      company_name: "CÔNG TY TNHH SẢN XUẤT KINH DOANH XUẤT NHẬP KHẨU BÌNH AN",
      company_address: "199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM",
      company_hotline: "0913.118.135 - 0912.581.838 - 0916.249.696",
      file_base: `PTT_${order.order_date.replace(/-/g, "")}_${order.order_no}`,
      order,
    };
  }

  public async executeRefund(
    actor: ActorContext,
    orderId: string,
    input: { amount: number; method: "BANK_TRANSFER" | "CASH"; transaction_ref?: string | null; proof_url?: string | null; note?: string | null },
  ): Promise<{ refund: RefundRecord; order: OrderRecord }> {
    const { refund_id } = await pgExecuteRefund(this.makeCtx(actor), {
      orderId,
      amount: input.amount,
      method: input.method,
      txRef: input.transaction_ref,
      proofUrl: input.proof_url,
      note: input.note,
    });
    const order = await this.getOrderById(actor, orderId);
    this.cache.invalidateOnMutation({
      type: "order.refunded",
      entityId: order.id,
      entityKey: `order:${order.id}`,
      prefixes: ["orders"],
      version: order.version,
      updated_at: order.updated_at,
    });
    return {
      refund: {
        id: refund_id,
        order_id: order.id,
        order_no: order.order_no,
        amount: roundMoney(input.amount),
        method: input.method,
        transaction_ref: input.transaction_ref ?? null,
        proof_url: input.proof_url ?? null,
        note: input.note ?? null,
        refunded_by: actor.userId,
        refunded_at: new Date().toISOString(),
      },
      order,
    };
  }

  public async listInboundReceipts(
    actor: ActorContext,
    filter: {
      q?: string;
      status?: string;
      from?: string;
      to?: string;
      limit?: number;
      offset?: number;
      include_items?: boolean;
    } = {},
  ): Promise<InventoryDocumentRecord[]> {
    return this.listDocuments(actor, ["INBOUND", "RETURN_IN"], "inbound.view", filter);
  }

  public async listOutboundSlips(
    actor: ActorContext,
    filter: {
      q?: string;
      reason?: string;
      status?: string;
      from?: string;
      to?: string;
      limit?: number;
      offset?: number;
      include_items?: boolean;
    } = {},
  ): Promise<InventoryDocumentRecord[]> {
    return this.listDocuments(actor, ["OUTBOUND", "DISPOSAL"], "outbound.view", filter);
  }

  private async listDocuments(
    actor: ActorContext,
    types: string[],
    requiredPerm: PermissionCode,
    filter: {
      q?: string;
      reason?: string;
      status?: string;
      from?: string;
      to?: string;
      limit?: number;
      offset?: number;
      include_items?: boolean;
    },
  ): Promise<InventoryDocumentRecord[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, requiredPerm);
      const includeItems = filter.include_items === true;
      const canCost = includeItems ? await this.hasDbPerm(client, "nxt.view_cost") : false;
      const params: unknown[] = [types];
      const clauses: string[] = [`d.doc_type = ANY($1::inv_doc_type[])`];
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`d.doc_status = $${params.length}::inv_doc_status`);
      }
      if (filter.reason) {
        params.push(filter.reason);
        clauses.push(`d.outbound_reason = $${params.length}::inv_outbound_reason`);
      }
      if (filter.from) {
        params.push(filter.from);
        clauses.push(`d.doc_date >= $${params.length}::date`);
      }
      if (filter.to) {
        params.push(filter.to);
        clauses.push(`d.doc_date <= $${params.length}::date`);
      }
      if (filter.q && filter.q.trim()) {
        params.push(`%${filter.q.trim()}%`);
        const idx = params.length;
        clauses.push(
          `(d.document_no ILIKE $${idx} OR COALESCE(d.supplier_code,'') ILIKE $${idx} OR COALESCE(d.supplier_name,'') ILIKE $${idx} OR COALESCE(so.order_no, d.ref_order_code, '') ILIKE $${idx} OR COALESCE(d.receiver_name,'') ILIKE $${idx} OR EXISTS (SELECT 1 FROM inventory_document_items di2 JOIN products p2 ON p2.id = di2.product_id WHERE di2.document_id = d.id AND p2.sku_code ILIKE $${idx}))`,
        );
      }

      const limit = Math.min(Math.max(Math.trunc(Number(filter.limit ?? 100)) || 100, 1), 500);
      const offset = Math.max(Math.trunc(Number(filter.offset ?? 0)) || 0, 0);
      params.push(limit);
      const limitParam = params.length;
      params.push(offset);
      const offsetParam = params.length;

      const docsRes = await client.query<Record<string, unknown>>(
        `SELECT d.*,
                COALESCE(so.order_no, d.ref_order_code) AS source_order_code,
                u_cr.full_name AS created_by_name,
                u_cf.full_name AS confirmed_by_name
         FROM inventory_documents d
         LEFT JOIN orders so ON so.id = d.source_order_id
         LEFT JOIN inventory_users u_cr ON u_cr.id = d.created_by
         LEFT JOIN inventory_users u_cf ON u_cf.id = COALESCE(d.confirmed_by, d.approved_by)
         WHERE ${clauses.join(" AND ")}
         ORDER BY d.doc_date DESC, d.created_at DESC
         LIMIT $${limitParam} OFFSET $${offsetParam}`,
        params,
      );
      if (docsRes.rows.length === 0) return [];
      if (!includeItems) {
        return docsRes.rows.map((d) => this.mapDocRow(d, []));
      }
      const docIds = docsRes.rows.map((r) => String(r.id));
      const itemsRes = await client.query<Record<string, unknown>>(
        `SELECT di.*, p.sku_code, p.name AS product_name, p.color_name, p.supports_odd_lot_disposal,
                COALESCE(di.pack_spec, p.pack_spec) AS eff_pack_spec, COALESCE(di.unit, p.unit) AS eff_unit
         FROM inventory_document_items di
         JOIN products p ON p.id = di.product_id
         WHERE di.document_id = ANY($1::uuid[])`,
        [docIds],
      );
      const itemsByDoc = new Map<string, InventoryDocumentRecord["items"]>();
      for (const it of itemsRes.rows) {
        const did = String(it.document_id);
        const arr = itemsByDoc.get(did) ?? [];
        arr.push({
          id: String(it.id),
          product_id: String(it.product_id),
          sku_code: String(it.sku_code),
          product_name: String(it.product_name),
          color_name: String(it.color_name ?? ""),
          pack_spec: String(it.eff_pack_spec),
          unit: String(it.eff_unit),
          qty: Number(it.qty),
          ...(canCost && it.unit_cost !== null ? { unit_cost: Number(it.unit_cost) } : {}),
          condition: (it.condition as "GOOD" | "DAMAGED") ?? "GOOD",
          supports_odd_lot_disposal: Boolean(it.supports_odd_lot_disposal),
          note: (it.note as string | null) ?? null,
        });
        itemsByDoc.set(did, arr);
      }
      return docsRes.rows.map((d) => this.mapDocRow(d, itemsByDoc.get(String(d.id)) ?? []));
    });
  }

  public async createInboundReceipt(
    actor: ActorContext,
    input: CreateInboundInput,
  ): Promise<InventoryDocumentRecord> {
    const created = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "inbound.create");
      const { warehouseId, defaultLocationId } = await this.resolveDefaultWarehouseAndLocation(client);
      const isLeftover = Boolean(input.is_leftover_return);
      const docNo =
        input.document_no?.trim() ||
        `${isLeftover ? "NL" : "PN"}-${new Date().getFullYear()}-${String(Math.floor(1000 + Math.random() * 9000))}`;
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;

      const docRes = await client.query<Record<string, unknown>>(
        `INSERT INTO inventory_documents (
           tenant_id, document_no, doc_type, doc_status, warehouse_id, supplier_code, supplier_name,
           external_doc_no, doc_date, is_leftover_return, note, created_by
         ) VALUES ($1,$2,$3,'NEW',$4,$5,$6,$7,COALESCE($8::date, CURRENT_DATE),$9,$10,$11)
         RETURNING *`,
        [
          this.tenantId,
          docNo,
          isLeftover ? "RETURN_IN" : "INBOUND",
          warehouseId,
          input.supplier_code ?? null,
          input.supplier_name ?? null,
          input.external_doc_no ?? null,
          input.doc_date ?? null,
          isLeftover,
          input.note ?? null,
          actorUuid,
        ],
      );
      const doc = docRes.rows[0]!;
      const savedItems: InventoryDocumentRecord["items"] = [];
      for (const item of input.items) {
        const byUuid = item.product_id && UUID_RE.test(item.product_id);
        const pRes = await client.query<Record<string, unknown>>(
          `SELECT id, sku_code, name, color_name, pack_spec, unit, default_cost, default_location_id
           FROM products WHERE ${byUuid ? "id = $1::uuid" : "sku_code = $1"} LIMIT 1`,
          [byUuid ? item.product_id : (item.sku_code ?? item.product_id)],
        );
        const prod = pRes.rows[0];
        if (!prod) throw new InventoryError("PRODUCT_NOT_FOUND", "Không tìm thấy SKU.", 404);
        const effCost = isLeftover
          ? calcLeftoverReturnCost({ default_cost: Number(prod.default_cost) })
          : item.unit_cost !== undefined && item.unit_cost !== null
            ? roundMoney(item.unit_cost)
            : Number(prod.default_cost);
        const locId = String(prod.default_location_id ?? defaultLocationId);
        const itRes = await client.query<{ id: string }>(
          `INSERT INTO inventory_document_items (
             tenant_id, document_id, product_id, location_id, qty, unit_cost, condition, pack_spec, unit, note
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
          [
            this.tenantId,
            doc.id,
            prod.id,
            locId,
            roundQty(item.qty),
            effCost,
            item.condition ?? "GOOD",
            prod.pack_spec,
            prod.unit,
            item.note ?? null,
          ],
        );
        savedItems.push({
          id: itRes.rows[0]!.id,
          product_id: String(prod.id),
          sku_code: String(prod.sku_code),
          product_name: String(prod.name),
          color_name: String(prod.color_name ?? ""),
          pack_spec: String(prod.pack_spec),
          unit: String(prod.unit),
          qty: roundQty(item.qty),
          unit_cost: effCost,
          condition: item.condition ?? "GOOD",
          note: item.note ?? null,
        });
      }
      return this.mapDocRow(doc, savedItems);
    });

    this.cache.invalidateOnMutation({
      type: "inbound.created",
      entityId: created.id,
      entityKey: `doc:${created.id}`,
      prefixes: ["inbound", "nxt"],
      version: created.version,
      updated_at: created.updated_at,
    });
    void this.dispatchInAppNotificationSafe({
      eventType: "GRN_CREATED",
      title: `Phiếu nhập kho mới ${created.document_no}`,
      body: `${created.is_leftover_return ? "Vải dư nhập lại" : "Nhập NCC"} (${created.items.length} dòng) — chờ xác nhận nhập kho.`,
      entityType: "INBOUND",
      entityId: created.id,
    });
    return created;
  }

  private async loadDocumentWithItems(
    client: PoolClient,
    docId: string,
    canCost: boolean,
  ): Promise<InventoryDocumentRecord | null> {
    const isUuid = UUID_RE.test(docId);
    const docRes = await client.query<Record<string, unknown>>(
      `SELECT d.*,
              COALESCE(so.order_no, d.ref_order_code) AS source_order_code,
              u_cr.full_name AS created_by_name,
              u_cf.full_name AS confirmed_by_name
       FROM inventory_documents d
       LEFT JOIN orders so ON so.id = d.source_order_id
       LEFT JOIN inventory_users u_cr ON u_cr.id = d.created_by
       LEFT JOIN inventory_users u_cf ON u_cf.id = COALESCE(d.confirmed_by, d.approved_by)
       WHERE ${isUuid ? "d.id = $1::uuid" : "d.document_no = $1"}
       LIMIT 1`,
      [docId],
    );
    const row = docRes.rows[0];
    if (!row) return null;
    const itemsRes = await client.query<Record<string, unknown>>(
      `SELECT i.*, p.sku_code, p.name AS product_name, p.color_name,
              COALESCE(i.pack_spec, p.pack_spec) AS eff_pack_spec,
              COALESCE(i.unit, p.unit) AS eff_unit,
              p.supports_odd_lot_disposal
       FROM inventory_document_items i
       JOIN products p ON p.id = i.product_id
       WHERE i.document_id = $1::uuid
       ORDER BY i.id ASC`,
      [row.id],
    );
    const items = itemsRes.rows.map((it) => ({
      id: String(it.id),
      product_id: String(it.product_id),
      sku_code: String(it.sku_code),
      product_name: String(it.product_name),
      color_name: String(it.color_name ?? ""),
      pack_spec: String(it.eff_pack_spec ?? ""),
      unit: String(it.eff_unit ?? "m"),
      qty: Number(it.qty),
      ...(canCost && it.unit_cost !== null && it.unit_cost !== undefined
        ? { unit_cost: Number(it.unit_cost) }
        : {}),
      condition: (it.condition as "GOOD" | "DAMAGED") ?? "GOOD",
      supports_odd_lot_disposal: Boolean(it.supports_odd_lot_disposal),
      note: (it.note as string | null) ?? null,
    }));
    return this.mapDocRow(row, items);
  }

  public async getInboundReceiptById(actor: ActorContext, receiptId: string): Promise<InventoryDocumentRecord> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "inbound.view");
      const canCost = await this.hasDbPerm(client, "nxt.view_cost");
      const doc = await this.loadDocumentWithItems(client, receiptId, canCost);
      if (!doc || (doc.doc_type !== "INBOUND" && doc.doc_type !== "RETURN_IN")) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu nhập ${receiptId}.`, 404);
      }
      return doc;
    });
  }

  public async getOutboundSlipById(actor: ActorContext, slipId: string): Promise<InventoryDocumentRecord> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "outbound.view");
      const canCost = await this.hasDbPerm(client, "nxt.view_cost");
      const doc = await this.loadDocumentWithItems(client, slipId, canCost);
      if (!doc || (doc.doc_type !== "OUTBOUND" && doc.doc_type !== "DISPOSAL" && doc.doc_type !== "DISPOSAL_REQ")) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu xuất ${slipId}.`, 404);
      }
      return doc;
    });
  }

  public async updateInboundReceipt(
    actor: ActorContext,
    receiptId: string,
    patch: { note?: string | null; doc_date?: string; qty?: number; unit_cost?: number },
  ): Promise<InventoryDocumentRecord> {
    const updated = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const permsRes = await client.query<{ code: PermissionCode }>(
        `SELECT p.code FROM permissions p WHERE inv_has_permission(p.code) = TRUE`,
      );
      const perms = new Set<PermissionCode>(permsRes.rows.map((r) => r.code));
      const cur = await this.loadDocumentWithItems(client, receiptId, perms.has("nxt.view_cost"));
      if (!cur || (cur.doc_type !== "INBOUND" && cur.doc_type !== "RETURN_IN")) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu nhập ${receiptId}.`, 404);
      }
      assertGrnGinMutationGuard(
        { kind: "inbound", status: cur.doc_status, doc_date: cur.doc_date },
        perms,
        "UPDATE",
      );

      await client.query(
        `UPDATE inventory_documents
         SET note = COALESCE($2, note),
             doc_date = COALESCE($3::date, doc_date),
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1::uuid`,
        [cur.id, patch.note ?? null, patch.doc_date ?? null],
      );
      if (cur.items[0] && (patch.qty !== undefined || patch.unit_cost !== undefined)) {
        await client.query(
          `UPDATE inventory_document_items
           SET qty = COALESCE($2, qty),
               unit_cost = COALESCE($3, unit_cost)
           WHERE id = $1::uuid`,
          [
            cur.items[0].id,
            patch.qty !== undefined ? roundQty(patch.qty) : null,
            patch.unit_cost !== undefined ? roundMoney(patch.unit_cost) : null,
          ],
        );
      }

      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address,
           action_type, entity_table, entity_id, old_values, new_values, reason
         ) VALUES ($1, $2, $3, $4, $5, 'INBOUND_UPDATED', 'inventory_documents', $6::uuid, $7::jsonb, $8::jsonb, $9)`,
        [
          this.tenantId,
          actorUuid,
          actor.isSysAdmin ? "SYSADMIN" : actor.role,
          resolveAuditActorType(actor),
          actor.ipAddress ?? null,
          cur.id,
          JSON.stringify({ doc_date: cur.doc_date, note: cur.note, qty: cur.items[0]?.qty }),
          JSON.stringify(patch),
          `Cập nhật phiếu nhập ${cur.document_no} (${cur.doc_status})`,
        ],
      );

      return (await this.loadDocumentWithItems(client, cur.id, perms.has("nxt.view_cost")))!;
    });
    this.cache.invalidateOnMutation({
      type: "inbound.updated",
      entityId: updated.id,
      entityKey: `doc:${updated.id}`,
      prefixes: ["inbound", "nxt"],
      version: updated.version,
      updated_at: updated.updated_at,
    });
    return updated;
  }

  public async deleteInboundReceipt(actor: ActorContext, receiptId: string): Promise<{ deleted: true; document_id: string }> {
    const deletedId = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const permsRes = await client.query<{ code: PermissionCode }>(
        `SELECT p.code FROM permissions p WHERE inv_has_permission(p.code) = TRUE`,
      );
      const perms = new Set<PermissionCode>(permsRes.rows.map((r) => r.code));
      const cur = await this.loadDocumentWithItems(client, receiptId, false);
      if (!cur) throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu ${receiptId}.`, 404);
      const kind = cur.doc_type === "INBOUND" || cur.doc_type === "RETURN_IN" ? "inbound" : "outbound";
      assertGrnGinMutationGuard(
        { kind, status: cur.doc_status, doc_date: cur.doc_date },
        perms,
        "DELETE",
      );

      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address,
           action_type, entity_table, entity_id, old_values, reason
         ) VALUES ($1, $2, $3, $4, $5, $6, 'inventory_documents', $7::uuid, $8::jsonb, $9)`,
        [
          this.tenantId,
          actorUuid,
          actor.isSysAdmin ? "SYSADMIN" : actor.role,
          resolveAuditActorType(actor),
          actor.ipAddress ?? null,
          kind === "inbound" ? "INBOUND_DELETED" : "OUTBOUND_DELETED",
          cur.id,
          JSON.stringify({ document_no: cur.document_no, doc_status: cur.doc_status, doc_date: cur.doc_date }),
          `Xóa phiếu ${cur.document_no} (${cur.doc_status})`,
        ],
      );

      await client.query(`DELETE FROM inventory_documents WHERE id = $1::uuid`, [cur.id]);
      return cur.id;
    });
    this.cache.invalidateOnMutation({
      type: "inbound.deleted",
      entityId: deletedId,
      entityKey: `doc:${deletedId}`,
      prefixes: ["inbound", "outbound", "nxt"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return { deleted: true, document_id: deletedId };
  }

  public async confirmInboundReceipt(
    receiptId: string,
    actor: ActorContext,
  ): Promise<{ document_id: string; status: string; idempotent_replay: boolean }> {
    const res = await pgConfirmInboundReceipt(this.makeCtx(actor), receiptId);
    if (!res.idempotent_replay && UUID_RE.test(actor.userId)) {
      await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
        await client.query("SELECT set_config('app.inv_rpc_bypass_guard', 'true', true)");
        await client.query(
          `UPDATE inventory_documents SET confirmed_by = COALESCE(confirmed_by, $2::uuid) WHERE id = $1::uuid`,
          [res.document_id, actor.userId],
        );
        await client.query("SELECT set_config('app.inv_rpc_bypass_guard', 'false', true)");
      }).catch(() => undefined);
    }
    this.cache.invalidateOnMutation({
      type: "inbound.confirmed",
      entityId: receiptId,
      entityKey: `doc:${receiptId}`,
      prefixes: ["inbound", "products", "nxt", "availability"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return res;
  }

  public async recalculateFromRetroactiveEdit(
    effectiveDate: string,
    actor: ActorContext,
    options: { documentId?: string | null; reason?: string | null } = {},
  ): Promise<{ job: RecalcJob; queuedAsync: true }> {
    const { job_id } = await pgEnqueueRetroactiveRecalc(this.makeCtx(actor), {
      docId: options.documentId ?? null,
      effectiveDate,
      reason: options.reason ?? null,
    });
    const now = new Date().toISOString();
    this.cache.invalidateOnMutation({
      type: "inbound.retroactive_recalc_queued",
      entityId: job_id,
      entityKey: `recalc_job:${job_id}`,
      prefixes: ["nxt"],
      version: 1,
      updated_at: now,
    });
    return {
      job: {
        id: job_id,
        trigger_document_id: options.documentId ?? null,
        effective_from_date: effectiveDate,
        status: "QUEUED",
        requested_by: actor.userId,
        reason: options.reason ?? null,
        created_at: now,
        completed_at: null,
      },
      queuedAsync: true,
    };
  }

  public async createOutboundSlip(
    actor: ActorContext,
    input: CreateOutboundInput,
  ): Promise<InventoryDocumentRecord> {
    const created = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "outbound.create");
      const { warehouseId, defaultLocationId } = await this.resolveDefaultWarehouseAndLocation(client);
      const isDisposal = Boolean(input.is_disposal || input.outbound_reason === "DISPOSAL");
      const docNo =
        input.document_no?.trim() ||
        `${isDisposal ? "PXH" : "PX"}-${new Date().getFullYear()}-${String(Math.floor(1000 + Math.random() * 9000))}`;
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      const docRes = await client.query<Record<string, unknown>>(
        `INSERT INTO inventory_documents (
           tenant_id, document_no, doc_type, doc_status, outbound_reason, warehouse_id,
           ref_order_code, receiver_name, pickup_address, doc_date, is_disposal, note, created_by
         ) VALUES ($1,$2,'OUTBOUND','NEW',$3,$4,$5,$6,$7,COALESCE($8::date, CURRENT_DATE),$9,$10,$11)
         RETURNING *`,
        [
          this.tenantId,
          docNo,
          isDisposal ? "DISPOSAL" : (input.outbound_reason ?? "SALE"),
          warehouseId,
          input.ref_order_code ?? null,
          input.receiver_name.trim(),
          input.pickup_address ?? "Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM",
          input.doc_date ?? null,
          isDisposal,
          input.note ?? null,
          actorUuid,
        ],
      );
      const doc = docRes.rows[0]!;
      const savedItems: InventoryDocumentRecord["items"] = [];
      for (const item of input.items) {
        const byUuid = item.product_id && UUID_RE.test(item.product_id);
        const pRes = await client.query<Record<string, unknown>>(
          `SELECT id, sku_code, name, color_name, pack_spec, unit, default_location_id
           FROM products WHERE ${byUuid ? "id = $1::uuid" : "sku_code = $1"} LIMIT 1`,
          [byUuid ? item.product_id : (item.sku_code ?? item.product_id)],
        );
        const prod = pRes.rows[0];
        if (!prod) throw new InventoryError("PRODUCT_NOT_FOUND", "Không tìm thấy SKU.", 404);
        const locId = String(prod.default_location_id ?? defaultLocationId);
        const itRes = await client.query<{ id: string }>(
          `INSERT INTO inventory_document_items (
             tenant_id, document_id, product_id, location_id, qty, pack_spec, unit, note
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
          [this.tenantId, doc.id, prod.id, locId, roundQty(item.qty), prod.pack_spec, prod.unit, item.note ?? null],
        );
        savedItems.push({
          id: itRes.rows[0]!.id,
          product_id: String(prod.id),
          sku_code: String(prod.sku_code),
          product_name: String(prod.name),
          color_name: String(prod.color_name ?? ""),
          pack_spec: String(prod.pack_spec),
          unit: String(prod.unit),
          qty: roundQty(item.qty),
          condition: "GOOD",
          note: item.note ?? null,
        });
      }
      return this.mapDocRow(doc, savedItems);
    });

    this.cache.invalidateOnMutation({
      type: "outbound.created",
      entityId: created.id,
      entityKey: `doc:${created.id}`,
      prefixes: ["outbound", "orders", "nxt"],
      version: created.version,
      updated_at: created.updated_at,
    });
    const isDisp = Boolean(created.is_disposal || created.outbound_reason === "DISPOSAL");
    void this.dispatchInAppNotificationSafe({
      eventType: isDisp ? "DISPOSAL_REQUESTED" : "GIN_CREATED",
      title: isDisp ? `Đề xuất xuất hủy ${created.document_no}` : `Phiếu xuất kho mới ${created.document_no}`,
      body: `Người nhận: ${created.receiver_name ?? "—"} • ${created.items.length} dòng hàng — chờ xác nhận.`,
      entityType: isDisp ? "DISPOSAL" : "OUTBOUND",
      entityId: created.id,
    });
    return created;
  }

  public async confirmOutboundSlip(
    slipId: string,
    actor: ActorContext,
    options: {
      allow_overdraft?: boolean;
      override_reason?: string | null;
      disposal_holds?: DisposalHoldInput[];
    } = {},
  ): Promise<{
    document_id: string;
    status: string;
    idempotent_replay: boolean;
    disposal_holds_created?: Array<Record<string, unknown>>;
  }> {
    const res = await pgConfirmOutboundSlip(
      this.makeCtx(actor),
      slipId,
      Boolean(options.allow_overdraft),
      options.override_reason ?? null,
      options.disposal_holds ?? [],
    );
    if (!res.idempotent_replay && UUID_RE.test(actor.userId)) {
      await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
        await client.query("SELECT set_config('app.inv_rpc_bypass_guard', 'true', true)");
        await client.query(
          `UPDATE inventory_documents SET confirmed_by = COALESCE(confirmed_by, $2::uuid) WHERE id = $1::uuid`,
          [res.document_id, actor.userId],
        );
        await client.query("SELECT set_config('app.inv_rpc_bypass_guard', 'false', true)");
      }).catch(() => undefined);
    }
    this.cache.invalidateOnMutation({
      type: "outbound.confirmed",
      entityId: slipId,
      entityKey: `doc:${slipId}`,
      prefixes: ["outbound", "orders", "products", "nxt", "availability", "disposals"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return res;
  }

  public async updateOutboundSlip(
    actor: ActorContext,
    slipId: string,
    patch: {
      doc_date?: string;
      receiver_name?: string;
      ref_order_code?: string | null;
      note?: string | null;
      qty?: number;
    },
  ): Promise<InventoryDocumentRecord> {
    const updated = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const permsRes = await client.query<{ code: PermissionCode }>(
        `SELECT p.code FROM permissions p WHERE inv_has_permission(p.code) = TRUE`,
      );
      const perms = new Set<PermissionCode>(permsRes.rows.map((r) => r.code));
      const cur = await this.loadDocumentWithItems(client, slipId, perms.has("nxt.view_cost"));
      if (!cur || (cur.doc_type !== "OUTBOUND" && cur.doc_type !== "DISPOSAL" && cur.doc_type !== "DISPOSAL_REQ")) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu xuất ${slipId}.`, 404);
      }
      assertGrnGinMutationGuard(
        { kind: "outbound", status: cur.doc_status, doc_date: cur.doc_date },
        perms,
        "UPDATE",
      );

      await client.query(
        `UPDATE inventory_documents
         SET doc_date = COALESCE($2::date, doc_date),
             receiver_name = COALESCE($3, receiver_name),
             ref_order_code = CASE WHEN $4::boolean THEN $5::varchar ELSE ref_order_code END,
             note = COALESCE($6, note),
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1::uuid`,
        [
          cur.id,
          patch.doc_date ?? null,
          patch.receiver_name !== undefined ? patch.receiver_name.trim() : null,
          patch.ref_order_code !== undefined,
          patch.ref_order_code ?? null,
          patch.note ?? null,
        ],
      );
      if (cur.items[0] && patch.qty !== undefined) {
        await client.query(
          `UPDATE inventory_document_items SET qty = $2 WHERE id = $1::uuid`,
          [cur.items[0].id, roundQty(patch.qty)],
        );
      }

      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address,
           action_type, entity_table, entity_id, old_values, new_values, reason
         ) VALUES ($1, $2, $3, $4, $5, 'OUTBOUND_UPDATED', 'inventory_documents', $6::uuid, $7::jsonb, $8::jsonb, $9)`,
        [
          this.tenantId,
          actorUuid,
          actor.isSysAdmin ? "SYSADMIN" : actor.role,
          resolveAuditActorType(actor),
          actor.ipAddress ?? null,
          cur.id,
          JSON.stringify({ doc_date: cur.doc_date, receiver_name: cur.receiver_name, note: cur.note, qty: cur.items[0]?.qty }),
          JSON.stringify(patch),
          `Cập nhật phiếu xuất ${cur.document_no} (${cur.doc_status})`,
        ],
      );

      return (await this.loadDocumentWithItems(client, cur.id, perms.has("nxt.view_cost")))!;
    });

    this.cache.invalidateOnMutation({
      type: "outbound.updated",
      entityId: updated.id,
      entityKey: `doc:${updated.id}`,
      prefixes: ["outbound", "nxt"],
      version: updated.version,
      updated_at: updated.updated_at,
    });
    return updated;
  }

  public async deleteOutboundSlip(actor: ActorContext, slipId: string): Promise<{ deleted: true; document_id: string }> {
    return this.deleteInboundReceipt(actor, slipId);
  }

  public async getOddLotDisposalOverview(actor: ActorContext): Promise<OddLotDisposalOverview> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const canCost = await this.hasDbPerm(client, "nxt.view_cost");
      const [sugRes, sumRes] = await Promise.all([
        client.query<Record<string, unknown>>("SELECT * FROM rpc_get_odd_lot_disposal_suggestions()"),
        client.query<{ summary: Record<string, unknown> }>("SELECT rpc_get_disposal_summary() AS summary"),
      ]);
      const rawSum = sumRes.rows[0]?.summary ?? {};
      const roundingMode = rawSum.rounding_mode === "EXACT" ? "EXACT" : "FLOOR_METER";
      const summary: DisposalSummary = {
        rounding_mode: roundingMode,
        confirmed_slip_count: Number(rawSum.confirmed_slip_count ?? 0),
        pending_slip_count: Number(rawSum.pending_slip_count ?? 0),
        total_disposed_qty: Number(rawSum.total_disposed_qty ?? 0),
        ...(canCost && rawSum.total_disposed_value !== null && rawSum.total_disposed_value !== undefined
          ? { total_disposed_value: Number(rawSum.total_disposed_value) }
          : {}),
      };
      const suggestions: OddLotDisposalSuggestion[] = sugRes.rows.map((r) => ({
        product_id: String(r.product_id),
        sku_code: String(r.sku_code),
        width_cm: r.width_cm !== null && r.width_cm !== undefined ? Number(r.width_cm) : null,
        product_name: String(r.product_name),
        color_hex: String(r.color_hex ?? "#64748b"),
        pack_spec: String(r.pack_spec ?? ""),
        unit: String(r.unit ?? "m"),
        location_code: (r.location_code as string | null) ?? "DEFAULT",
        on_hand_qty: Number(r.on_hand_qty ?? 0),
        reserved_qty: Number(r.reserved_qty ?? 0),
        sellable_floor_qty: Number(r.sellable_floor_qty ?? 0),
        odd_lot_qty: Number(r.odd_lot_qty ?? 0),
        ...(canCost && r.unit_cost !== null && r.unit_cost !== undefined
          ? {
              unit_cost: Number(r.unit_cost),
              estimated_disposal_value: Number(r.estimated_disposal_value ?? 0),
            }
          : {}),
        has_pending_disposal_slip: Boolean(r.has_pending_disposal_slip),
      }));
      return { rounding_mode: roundingMode, suggestions, summary };
    });
  }

  public async createOddLotDisposalSlip(
    actor: ActorContext,
    input: { product_id: string; qty?: number; receiver_name?: string; note?: string | null },
  ): Promise<InventoryDocumentRecord> {
    const prod = await this.getProductById(actor, input.product_id);
    const oddLot = calcOddLotRemainder(prod.on_hand_qty, prod.item_type);
    const qty = input.qty !== undefined ? roundQty(input.qty) : oddLot;
    if (qty <= 0 || qty >= 1) {
      throw new InventoryError(
        "INVALID_ODD_LOT_QTY",
        `SKU ${prod.sku_code} không có phần vải lẻ (< 1m) hợp lệ để đề xuất xuất hủy (SL lẻ hiện tại: ${oddLot}m).`,
        400,
      );
    }
    return this.createOutboundSlip(actor, {
      outbound_reason: "DISPOSAL",
      is_disposal: true,
      receiver_name: input.receiver_name?.trim() || "Hội đồng xuất hủy vải lẻ — Kho Xưởng Bình An",
      note:
        input.note?.trim() ||
        `Đề xuất xuất hủy vải lẻ (< 1m) theo quy tắc FLOOR_METER (${prod.sku_code}: ${qty}${prod.unit})`,
      items: [{ product_id: prod.id, qty, note: "Vải lẻ < 1m (Bước 1/2 chờ xác nhận hủy)" }],
    });
  }

  public async getDisposalHoldReport(
    actor: ActorContext,
    filter: { from?: string; to?: string; status?: string } = {},
  ): Promise<DisposalHoldReport> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const canCost = await this.hasDbPerm(client, "nxt.view_cost");
      const res = await client.query<{ report: Record<string, unknown> }>(
        "SELECT rpc_get_disposal_hold_report($1::date, $2::date, $3::varchar) AS report",
        [filter.from || null, filter.to || null, filter.status || null],
      );
      const raw = res.rows[0]?.report ?? {};
      const rawItems = (Array.isArray(raw.items) ? raw.items : []) as Array<Record<string, unknown>>;
      const rawSum = (raw.summary ?? {}) as Record<string, unknown>;

      const items: DisposalHoldLot[] = rawItems.map((h) => ({
        id: String(h.id),
        label_code: String(h.label_code),
        source_outbound_id: String(h.source_outbound_id),
        source_outbound_no: String(h.source_outbound_no),
        product_id: String(h.product_id),
        sku_code: String(h.sku_code),
        width_cm: h.width_cm !== null && h.width_cm !== undefined ? Number(h.width_cm) : null,
        product_name: String(h.product_name),
        color_hex: String(h.color_hex ?? "#64748b"),
        unit: String(h.unit ?? "m"),
        location_code: String(h.location_code ?? "DEFAULT"),
        qty: Number(h.qty ?? 0),
        reason: h.reason as DisposalHoldLot["reason"],
        photo_url: (h.photo_url as string | null) ?? null,
        note: (h.note as string | null) ?? null,
        status: h.status as DisposalHoldLot["status"],
        disposal_document_id: (h.disposal_document_id as string | null) ?? null,
        disposal_document_no: (h.disposal_document_no as string | null) ?? null,
        created_at: new Date(String(h.created_at ?? new Date().toISOString())).toISOString(),
        ...(canCost && h.unit_cost !== null && h.unit_cost !== undefined
          ? { unit_cost: Number(h.unit_cost), hold_value: Number(h.hold_value ?? 0) }
          : {}),
      }));

      return {
        items,
        summary: {
          pending_hold_count: Number(rawSum.pending_hold_count ?? 0),
          pending_hold_qty: Number(rawSum.pending_hold_qty ?? 0),
          ...(canCost && rawSum.pending_hold_value !== null && rawSum.pending_hold_value !== undefined
            ? { pending_hold_value: Number(rawSum.pending_hold_value) }
            : {}),
          in_slip_count: Number(rawSum.in_slip_count ?? 0),
          in_slip_qty: Number(rawSum.in_slip_qty ?? 0),
          ...(canCost && rawSum.in_slip_value !== null && rawSum.in_slip_value !== undefined
            ? { in_slip_value: Number(rawSum.in_slip_value) }
            : {}),
          disposed_count: Number(rawSum.disposed_count ?? 0),
          disposed_qty: Number(rawSum.disposed_qty ?? 0),
          ...(canCost && rawSum.disposed_value !== null && rawSum.disposed_value !== undefined
            ? { disposed_value: Number(rawSum.disposed_value) }
            : {}),
        },
      };
    });
  }

  public async createBatchDisposalSlipFromHolds(
    actor: ActorContext,
    input: { hold_ids: string[]; receiver_name?: string; note?: string | null },
  ): Promise<{ document_id: string; document_no: string; lot_count: number; status: string }> {
    const out = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      const res = await client.query<{
        result: { document_id: string; document_no: string; lot_count: number; status: string };
      }>(
        "SELECT rpc_create_batch_disposal_slip_from_holds($1::uuid[], $2::uuid, $3::varchar, $4::text) AS result",
        [
          input.hold_ids,
          actorUuid,
          input.receiver_name?.trim() || "Hội đồng xuất hủy — Kho Xưởng Bình An",
          input.note ?? null,
        ],
      );
      return res.rows[0]!.result;
    });
    this.cache.invalidateOnMutation({
      type: "outbound.created",
      entityId: out.document_id,
      entityKey: `doc:${out.document_id}`,
      prefixes: ["outbound", "disposals", "nxt"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    void this.dispatchInAppNotificationSafe({
      eventType: "DISPOSAL_REQUESTED",
      title: `Phiếu xuất hủy gộp ${out.document_no}`,
      body: `Gộp ${out.lot_count} khúc từ khu chờ hủy — chờ xác nhận bước 2.`,
      entityType: "DISPOSAL",
      entityId: out.document_id,
    });
    return out;
  }

  public async exportProductsCsv(
    actor: ActorContext,
    filter: { q?: string; item_type?: string; format?: ExportFormat } = {},
  ): Promise<string> {
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "products.view");
      const limits = await this.readExportLimitsTx(client);
      const maxRows = getExportMaxRowsForFormat(limits, format);
      const params: unknown[] = [];
      const clauses: string[] = [`p.status <> 'ARCHIVED'`];
      if (filter.item_type) {
        params.push(filter.item_type);
        clauses.push(`p.item_type = $${params.length}`);
      }
      if (filter.q && filter.q.trim()) {
        params.push(`%${filter.q.trim()}%`);
        const idx = params.length;
        clauses.push(`(p.sku_code ILIKE $${idx} OR p.name ILIKE $${idx} OR COALESCE(p.color_name,'') ILIKE $${idx})`);
      }
      params.push(maxRows + 1);
      const res = await client.query<Record<string, unknown>>(
        `SELECT p.sku_code, p.name, p.width_cm, p.item_type, p.unit,
                COALESCE(sl.location_code, 'DEFAULT') AS location_code,
                COALESCE(bal.on_hand_qty, 0) AS on_hand_qty,
                COALESCE(bal.reserved_qty, 0) AS reserved_qty
         FROM products p
         LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id
         LEFT JOIN (
           SELECT product_id, SUM(on_hand_qty) AS on_hand_qty, SUM(reserved_qty) AS reserved_qty
           FROM stock_balances GROUP BY product_id
         ) bal ON bal.product_id = p.id
         WHERE ${clauses.join(" AND ")}
         ORDER BY p.sku_code ASC, COALESCE(p.width_cm, 0) ASC
         LIMIT $${params.length}`,
        params,
      );
      assertExportRowLimit({
        fetchedCount: res.rows.length,
        maxRows,
        format,
        resourceLabel: "Sản phẩm",
      });
      await this.recordExportAuditTx(
        client,
        actor,
        "EXPORT_PRODUCTS",
        "products",
        { format, row_count: res.rows.length, q: filter.q ?? null, item_type: filter.item_type ?? null },
        `Xuất danh mục sản phẩm trực tiếp từ DB (${format.toUpperCase()}, ${res.rows.length} dòng)`,
      );
      const headers = [
        "Ma_SP",
        "Ten_San_Pham",
        "Kho_cm",
        "Vi_Tri_Kho",
        "Ton_Thuc_Te",
        "Ton_Tam_Giu",
        "Kha_Dung_Ban_FLOOR",
        "Vai_Le_Duoi_1m",
        "DVT",
      ];
      return [
        headers.join(","),
        ...res.rows.map((r) => {
          const onHand = roundQty(Number(r.on_hand_qty ?? 0));
          const reserved = roundQty(Number(r.reserved_qty ?? 0));
          const itemType = String(r.item_type ?? "FABRIC") as ItemType;
          const sellable = calcFloorSellableQty(Math.max(0, onHand - reserved), itemType, "FLOOR_METER");
          const oddLot = calcOddLotRemainder(onHand, itemType);
          return [
            String(r.sku_code),
            String(r.name),
            r.width_cm ?? "",
            String(r.location_code ?? "DEFAULT"),
            onHand,
            reserved,
            sellable,
            oddLot,
            String(r.unit ?? "m"),
          ]
            .map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`)
            .join(",");
        }),
      ].join("\n");
    });
  }

  public async getNxtReport(
    actor: ActorContext,
    filter: { sku_q?: string; order_q?: string; from?: string; to?: string } = {},
  ): Promise<NxtRow[]> {
    return pgGetNxtReport(this.makeCtx(actor), {
      from: filter.from || null,
      to: filter.to || null,
      skuQ: filter.sku_q || null,
    });
  }

  public async exportNxtCsv(
    actor: ActorContext,
    filter: { sku_q?: string; order_q?: string; from?: string; to?: string; format?: ExportFormat } = {},
  ): Promise<string> {
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    const { canCost, limits } = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "nxt.data_export");
      const [hasCost, lim] = await Promise.all([
        this.hasDbPerm(client, "nxt.view_cost"),
        this.readExportLimitsTx(client),
      ]);
      return { canCost: hasCost, limits: lim };
    });
    validateExportDateRange({
      from: filter.from,
      to: filter.to,
      maxDays: limits.export_max_days,
      resourceLabel: "Báo cáo Nhập – Xuất – Tồn",
    });
    const maxRows = getExportMaxRowsForFormat(limits, format);
    const rows = await this.getNxtReport(actor, filter);
    assertExportRowLimit({
      fetchedCount: rows.length,
      maxRows,
      format,
      resourceLabel: "Báo cáo Nhập – Xuất – Tồn",
    });
    await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.recordExportAuditTx(
        client,
        actor,
        "EXPORT_NXT",
        "stock_movements",
        {
          format,
          row_count: rows.length,
          can_view_cost: canCost,
          from: filter.from ?? null,
          to: filter.to ?? null,
          sku_q: filter.sku_q ?? null,
        },
        `Xuất báo cáo NXT trực tiếp từ DB (${format.toUpperCase()}, ${rows.length} dòng)`,
      );
    });
    const headers = canCost
      ? ["Ma_SP", "Ten_San_Pham", "Quy_Cach", "DVT_Chinh", "Gia_Von", "SL_Dau_Ky", "Gia_Tri_Dau_Ky", "SL_Nhap", "Gia_Tri_Nhap", "SL_Xuat", "Gia_Tri_Xuat", "SL_Cuoi_Ky", "Gia_Tri_Cuoi_Ky"]
      : ["Ma_SP", "Ten_San_Pham", "Quy_Cach", "DVT_Chinh", "SL_Dau_Ky", "SL_Nhap", "SL_Xuat", "SL_Cuoi_Ky"];
    return [
      headers.join(","),
      ...rows.map((r) => {
        const vals = canCost
          ? [r.sku_code, r.product_name, r.pack_spec, r.unit, (r as NxtRowFull).unit_cost, r.opening_qty, (r as NxtRowFull).opening_val, r.inbound_qty, (r as NxtRowFull).inbound_val, r.outbound_qty, (r as NxtRowFull).outbound_val, r.closing_qty, (r as NxtRowFull).closing_val]
          : [r.sku_code, r.product_name, r.pack_spec, r.unit, r.opening_qty, r.inbound_qty, r.outbound_qty, r.closing_qty];
        return vals.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",");
      }),
    ].join("\n");
  }

  public async exportOrdersCsv(
    actor: ActorContext,
    filter: {
      q?: string;
      order_status?: string;
      fulfillment_status?: string;
      payment_status?: string;
      from?: string;
      to?: string;
      format?: ExportFormat;
    } = {},
  ): Promise<string> {
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "orders.view");
      const limits = await this.readExportLimitsTx(client);
      validateExportDateRange({
        from: filter.from,
        to: filter.to,
        maxDays: limits.export_max_days,
        resourceLabel: "Đơn hàng",
      });
      const maxRows = getExportMaxRowsForFormat(limits, format);

      const params: unknown[] = [];
      const clauses: string[] = [];
      if (filter.q && filter.q.trim()) {
        const q = filter.q.trim();
        params.push(`%${q}%`);
        const p1 = params.length;
        params.push(`%${q.replace(/\s+/g, "")}%`);
        const p2 = params.length;
        clauses.push(
          `(o.order_no ILIKE $${p1} OR o.customer_name ILIKE $${p1} OR regexp_replace(o.customer_phone, '\\s+', '', 'g') ILIKE $${p2})`,
        );
      }
      if (filter.order_status) {
        params.push(filter.order_status);
        clauses.push(`o.order_status = $${params.length}`);
      }
      if (filter.fulfillment_status) {
        params.push(filter.fulfillment_status);
        clauses.push(`o.fulfillment_status = $${params.length}`);
      }
      if (filter.payment_status) {
        params.push(filter.payment_status);
        clauses.push(`o.payment_status = $${params.length}`);
      }
      if (filter.from) {
        params.push(filter.from);
        clauses.push(`o.order_date >= $${params.length}::date`);
      }
      if (filter.to) {
        params.push(filter.to);
        clauses.push(`o.order_date <= $${params.length}::date`);
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(maxRows + 1);

      const res = await client.query<Record<string, unknown>>(
        `SELECT o.order_no, to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
                o.customer_name, o.customer_phone,
                COALESCE(u_cr.full_name, o.salesperson_name, '') AS created_by_name,
                o.order_status, o.fulfillment_status, o.payment_status, o.total_amount
         FROM orders o
         LEFT JOIN inventory_users u_cr ON u_cr.id = o.created_by
         ${whereSql}
         ORDER BY o.order_date DESC, o.created_at DESC
         LIMIT $${params.length}`,
        params,
      );
      assertExportRowLimit({
        fetchedCount: res.rows.length,
        maxRows,
        format,
        resourceLabel: "Đơn hàng",
      });
      await this.recordExportAuditTx(
        client,
        actor,
        "EXPORT_ORDERS",
        "orders",
        { format, row_count: res.rows.length, from: filter.from ?? null, to: filter.to ?? null },
        `Xuất danh sách đơn hàng trực tiếp từ DB (${format.toUpperCase()}, ${res.rows.length} dòng)`,
      );
      const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const headers = [
        "Mã đơn",
        "Ngày đơn",
        "Khách hàng",
        "Số điện thoại",
        "Người tạo",
        "Trạng thái đơn",
        "Vận chuyển",
        "Thanh toán",
        "Tổng thanh toán",
      ];
      return (
        "\uFEFF" +
        [
          headers.map(esc).join(","),
          ...res.rows.map((o) =>
            [
              o.order_no,
              o.order_date,
              o.customer_name,
              o.customer_phone,
              o.created_by_name,
              o.order_status,
              o.fulfillment_status,
              o.payment_status,
              Number(o.total_amount ?? 0),
            ]
              .map(esc)
              .join(","),
          ),
        ].join("\n")
      );
    });
  }

  public async exportInboundCsv(
    actor: ActorContext,
    filter: { q?: string; status?: string; from?: string; to?: string; format?: ExportFormat } = {},
  ): Promise<string> {
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "inbound.view");
      const limits = await this.readExportLimitsTx(client);
      validateExportDateRange({
        from: filter.from,
        to: filter.to,
        maxDays: limits.export_max_days,
        resourceLabel: "Phiếu nhập kho",
      });
      const maxRows = getExportMaxRowsForFormat(limits, format);
      const params: unknown[] = [];
      const clauses: string[] = [`d.doc_type = 'INBOUND'`];
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`d.doc_status = $${params.length}`);
      }
      if (filter.from) {
        params.push(filter.from);
        clauses.push(`d.doc_date >= $${params.length}::date`);
      }
      if (filter.to) {
        params.push(filter.to);
        clauses.push(`d.doc_date <= $${params.length}::date`);
      }
      if (filter.q && filter.q.trim()) {
        params.push(`%${filter.q.trim()}%`);
        const idx = params.length;
        clauses.push(`(d.document_no ILIKE $${idx} OR COALESCE(d.supplier_code,'') ILIKE $${idx} OR COALESCE(d.supplier_name,'') ILIKE $${idx})`);
      }
      params.push(maxRows + 1);
      const res = await client.query<Record<string, unknown>>(
        `SELECT d.document_no, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date,
                d.is_leftover_return, COALESCE(d.supplier_name, d.supplier_code, '') AS supplier_label,
                d.doc_status, COALESCE(d.note, '') AS note
         FROM inventory_documents d
         WHERE ${clauses.join(" AND ")}
         ORDER BY d.doc_date DESC, d.created_at DESC
         LIMIT $${params.length}`,
        params,
      );
      assertExportRowLimit({
        fetchedCount: res.rows.length,
        maxRows,
        format,
        resourceLabel: "Phiếu nhập kho",
      });
      await this.recordExportAuditTx(
        client,
        actor,
        "EXPORT_INBOUND",
        "inventory_documents",
        { format, row_count: res.rows.length, from: filter.from ?? null, to: filter.to ?? null },
        `Xuất danh sách phiếu nhập kho trực tiếp từ DB (${format.toUpperCase()}, ${res.rows.length} dòng)`,
      );
      const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const headers = ["Mã phiếu", "Ngày nhập", "Loại nhập", "Nhà cung cấp", "Trạng thái", "Ghi chú"];
      return (
        "\uFEFF" +
        [
          headers.map(esc).join(","),
          ...res.rows.map((d) =>
            [
              d.document_no,
              d.doc_date,
              Boolean(d.is_leftover_return) ? "Vải dư nhập lại" : "Nhập NCC",
              d.supplier_label,
              d.doc_status,
              d.note,
            ]
              .map(esc)
              .join(","),
          ),
        ].join("\n")
      );
    });
  }

  public async exportOutboundCsv(
    actor: ActorContext,
    filter: { q?: string; reason?: string; status?: string; from?: string; to?: string; format?: ExportFormat } = {},
  ): Promise<string> {
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "outbound.view");
      const limits = await this.readExportLimitsTx(client);
      validateExportDateRange({
        from: filter.from,
        to: filter.to,
        maxDays: limits.export_max_days,
        resourceLabel: "Phiếu xuất kho",
      });
      const maxRows = getExportMaxRowsForFormat(limits, format);
      const params: unknown[] = [];
      const clauses: string[] = [`d.doc_type IN ('OUTBOUND', 'DISPOSAL')`];
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`d.doc_status = $${params.length}`);
      }
      if (filter.reason) {
        params.push(filter.reason);
        clauses.push(`COALESCE(d.outbound_reason, CASE WHEN d.is_disposal THEN 'DISPOSAL' ELSE 'SALE' END) = $${params.length}`);
      }
      if (filter.from) {
        params.push(filter.from);
        clauses.push(`d.doc_date >= $${params.length}::date`);
      }
      if (filter.to) {
        params.push(filter.to);
        clauses.push(`d.doc_date <= $${params.length}::date`);
      }
      if (filter.q && filter.q.trim()) {
        params.push(`%${filter.q.trim()}%`);
        const idx = params.length;
        clauses.push(`(d.document_no ILIKE $${idx} OR COALESCE(d.ref_order_code,'') ILIKE $${idx} OR COALESCE(d.receiver_name,'') ILIKE $${idx})`);
      }
      params.push(maxRows + 1);
      const res = await client.query<Record<string, unknown>>(
        `SELECT d.document_no, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date,
                COALESCE(d.outbound_reason, CASE WHEN d.is_disposal THEN 'DISPOSAL' ELSE 'SALE' END) AS outbound_reason,
                COALESCE(so.order_no, d.ref_order_code, '') AS ref_order_code,
                COALESCE(d.receiver_name, '') AS receiver_name,
                d.doc_status, COALESCE(d.note, '') AS note
         FROM inventory_documents d
         LEFT JOIN orders so ON so.id = d.source_order_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY d.doc_date DESC, d.created_at DESC
         LIMIT $${params.length}`,
        params,
      );
      assertExportRowLimit({
        fetchedCount: res.rows.length,
        maxRows,
        format,
        resourceLabel: "Phiếu xuất kho",
      });
      await this.recordExportAuditTx(
        client,
        actor,
        "EXPORT_OUTBOUND",
        "inventory_documents",
        { format, row_count: res.rows.length, from: filter.from ?? null, to: filter.to ?? null },
        `Xuất danh sách phiếu xuất kho trực tiếp từ DB (${format.toUpperCase()}, ${res.rows.length} dòng)`,
      );
      const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const headers = ["Mã phiếu", "Ngày xuất", "Lý do xuất", "Đơn tham chiếu", "Người nhận", "Trạng thái", "Ghi chú"];
      return (
        "\uFEFF" +
        [
          headers.map(esc).join(","),
          ...res.rows.map((d) =>
            [
              d.document_no,
              d.doc_date,
              d.outbound_reason,
              d.ref_order_code,
              d.receiver_name,
              d.doc_status,
              d.note,
            ]
              .map(esc)
              .join(","),
          ),
        ].join("\n")
      );
    });
  }

  public async getAvailability(skuCode: string): Promise<{
    sku: string;
    warehouse_code: string;
    available_qty: number;
    unit: string;
    timestamp: string;
  }> {
    return withInventoryActorTransaction(
      this.makeCtx({ userId: randomUUID(), role: "SALES" }),
      async (client) => {
        const res = await client.query<{ sku_code: string; unit: string; avail: string }>(
          `SELECT p.sku_code, p.unit, COALESCE(SUM(GREATEST(0, sb.available_qty)), 0) AS avail
           FROM v_products_public p
           LEFT JOIN stock_balances sb ON sb.product_id = p.id
           WHERE lower(p.sku_code) = lower($1) AND p.status = 'ACTIVE'
           GROUP BY p.sku_code, p.unit LIMIT 1`,
          [skuCode.trim()],
        );
        if (res.rows.length === 0) {
          throw new InventoryError("NOT_FOUND", `SKU ${skuCode} không tồn tại.`, 404);
        }
        return {
          sku: res.rows[0]!.sku_code,
          warehouse_code: "KHO_BINH_AN",
          available_qty: Number(res.rows[0]!.avail),
          unit: res.rows[0]!.unit,
          timestamp: new Date().toISOString(),
        };
      },
    );
  }

  public async listWarehouses(actor: ActorContext): Promise<WarehouseSummary[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const res = await client.query<WarehouseSummary>(
        `SELECT id, code, name, is_default FROM warehouses WHERE is_active = TRUE ORDER BY is_default DESC, code ASC`,
      );
      return res.rows;
    });
  }

  public async upsertOAuthPendingUser(input: {
    auth_user_id: string;
    email: string;
    full_name?: string;
    avatar_url?: string | null;
  }): Promise<{ user: StaffUser; is_new: boolean }> {
    const out = await withTenantTransaction(
      this.pool,
      this.tenantId,
      async (client) => {
        const res = await client.query<{ result: Record<string, unknown> }>(
          `SELECT rpc_upsert_oauth_pending_user($1::uuid, $2::varchar, $3::varchar, $4::text) AS result`,
          [input.auth_user_id, input.email.trim(), input.full_name ?? "", input.avatar_url ?? null],
        );
        const r = res.rows[0]!.result;
        const user: StaffUser = {
          id: String(r.id),
          auth_user_id: (r.auth_user_id as string | null) ?? null,
          email: (r.email as string | null) ?? null,
          avatar_url: (r.avatar_url as string | null) ?? null,
          full_name: String(r.full_name ?? ""),
          account_identifier: String(r.email ?? ""),
          role: (r.role as RoleKey | null) ?? null,
          status: r.status as UserStatus,
          default_warehouse_id: (r.default_warehouse_id as string | null) ?? null,
          session_version: Number(r.session_version ?? 1),
          rejection_reason: (r.rejection_reason as string | null) ?? null,
          version: 1,
          updated_at: new Date().toISOString(),
        };
        return { user, is_new: Boolean(r.is_new) };
      },
      { enforceAppRole: this.enforceAppRole },
    );

    if (out.is_new) {
      this.cache.invalidateOnMutation({
        type: "user.oauth_pending",
        entityId: out.user.id,
        entityKey: `user:${out.user.id}`,
        prefixes: ["users"],
        version: 1,
        updated_at: out.user.updated_at,
      });
      void this.dispatchInAppNotificationSafe({
        eventType: "USER_PENDING_APPROVAL",
        title: `Tài khoản Gmail mới chờ duyệt: ${out.user.full_name}`,
        body: `${out.user.email ?? input.email} vừa đăng nhập lần đầu và đang chờ Admin phê duyệt cấp quyền.`,
        entityType: "USER",
        entityId: out.user.id,
      });
    }
    return out;
  }

  public async getUserSessionProfile(userIdOrAuthId: string): Promise<StaffUser | null> {
    if (!UUID_RE.test(userIdOrAuthId)) return null;
    return withTenantTransaction(
      this.pool,
      this.tenantId,
      async (client) => {
        await client.query("SELECT set_config('app.current_user_id', $1, true)", [userIdOrAuthId]);
        const res = await client.query<Record<string, unknown>>(
          `SELECT u.id, u.auth_user_id, u.email, u.avatar_url, u.full_name, u.account_identifier,
                  r.code AS role, u.status, u.default_warehouse_id, u.session_version,
                  u.approved_at, u.rejection_reason, u.version, u.updated_at
           FROM inventory_users u
           LEFT JOIN roles r ON r.id = u.role_id
           WHERE u.id = $1::uuid OR u.auth_user_id = $1::uuid
           LIMIT 1`,
          [userIdOrAuthId],
        );
        const u = res.rows[0];
        if (!u) return null;
        return this.mapUserRow(u);
      },
      { enforceAppRole: this.enforceAppRole },
    );
  }

  public async approveUser(
    actor: ActorContext,
    userId: string,
    input: { role: RoleKey; warehouse_id: string; note?: string | null },
  ): Promise<StaffUser> {
    const approved = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      await client.query(
        `SELECT rpc_approve_inventory_user($1::uuid, $2::varchar, $3::uuid, $4::uuid, $5::text)`,
        [userId, input.role, input.warehouse_id, actorUuid, input.note ?? null],
      );
      const uRes = await client.query<Record<string, unknown>>(
        `SELECT u.id, u.auth_user_id, u.email, u.avatar_url, u.full_name, u.account_identifier,
                r.code AS role, u.status, u.default_warehouse_id, u.session_version,
                u.approved_at, u.rejection_reason, u.version, u.updated_at
         FROM inventory_users u
         LEFT JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1::uuid`,
        [userId],
      );
      return this.mapUserRow(uRes.rows[0]!);
    });
    this.cache.invalidateOnMutation({
      type: "user.approved",
      entityId: approved.id,
      entityKey: `user:${approved.id}`,
      prefixes: ["users", "rbac", `session:${approved.id}`],
      version: approved.session_version,
      updated_at: approved.updated_at,
    });
    void this.dispatchInAppNotificationSafe({
      eventType: "USER_APPROVED",
      title: "Tài khoản của bạn đã được phê duyệt",
      body: `Quản trị viên đã phê duyệt tài khoản với vai trò ${approved.role}. Bạn có thể bắt đầu sử dụng hệ thống Kho Xưởng Bình An.`,
      entityType: "USER",
      entityId: approved.id,
      directRecipientUserId: approved.id,
    });
    return approved;
  }

  public async rejectUser(
    actor: ActorContext,
    userId: string,
    input: { reason?: string | null } = {},
  ): Promise<StaffUser> {
    const rejected = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      await client.query(
        `SELECT rpc_reject_inventory_user($1::uuid, $2::text, $3::uuid)`,
        [userId, input.reason ?? null, actorUuid],
      );
      const uRes = await client.query<Record<string, unknown>>(
        `SELECT u.id, u.auth_user_id, u.email, u.avatar_url, u.full_name, u.account_identifier,
                r.code AS role, u.status, u.default_warehouse_id, u.session_version,
                u.approved_at, u.rejection_reason, u.version, u.updated_at
         FROM inventory_users u
         LEFT JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1::uuid`,
        [userId],
      );
      return this.mapUserRow(uRes.rows[0]!);
    });
    this.cache.invalidateOnMutation({
      type: "user.rejected",
      entityId: rejected.id,
      entityKey: `user:${rejected.id}`,
      prefixes: ["users", "rbac", `session:${rejected.id}`],
      version: rejected.session_version,
      updated_at: rejected.updated_at,
    });
    return rejected;
  }

  public async getRbacMetadata(actor: ActorContext): Promise<{
    roles: RoleDefinition[];
    permissions: typeof RBAC_PERMISSIONS;
    role_permissions: Record<string, PermissionCode[]>;
    users: StaffUser[];
    pending_users: StaffUser[];
    warehouses: WarehouseSummary[];
  }> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const rolesRes = await client.query<{
        id: string;
        code: string;
        display_name_vi: string;
        display_name_en: string;
        description: string | null;
        is_system: boolean;
        user_count: string;
      }>(
        `SELECT r.id, r.code, r.display_name_vi, r.display_name_en, r.description, r.is_system,
                COUNT(u.id)::text AS user_count
         FROM roles r
         LEFT JOIN inventory_users u ON u.role_id = r.id
         GROUP BY r.id
         ORDER BY r.is_system DESC, r.created_at ASC, r.code ASC`,
      );
      const rpRes = await client.query<{ role_code: string; permission_code: PermissionCode }>(
        `SELECT r.code AS role_code, rp.permission_code
         FROM roles r
         LEFT JOIN role_permissions rp ON rp.role_id = r.id
         ORDER BY r.code, rp.permission_code`,
      );
      const rolePerm: Record<string, PermissionCode[]> = {};
      for (const r of rolesRes.rows) {
        rolePerm[r.code] = [];
      }
      for (const row of rpRes.rows) {
        if (row.permission_code) {
          if (!rolePerm[row.role_code]) rolePerm[row.role_code] = [];
          rolePerm[row.role_code]!.push(row.permission_code);
        }
      }
      const userRes = await client.query<Record<string, unknown>>(
        `SELECT u.id, u.auth_user_id, u.email, u.avatar_url, u.full_name, u.account_identifier,
                r.code AS role, u.status, u.default_warehouse_id, u.session_version,
                u.approved_at, u.rejection_reason, u.version, u.updated_at
         FROM inventory_users u
         LEFT JOIN roles r ON r.id = u.role_id
         ORDER BY u.created_at DESC`,
      );
      const whRes = await client.query<WarehouseSummary>(
        `SELECT id, code, name, is_default FROM warehouses WHERE is_active = TRUE ORDER BY is_default DESC, code ASC`,
      );
      const allUsers = userRes.rows.map((u) => this.mapUserRow(u));
      const roles: RoleDefinition[] = rolesRes.rows.map((r) => ({
        key: r.code,
        labelVi: r.display_name_vi,
        labelEn: r.display_name_en,
        description: r.description ?? null,
        isSystem: Boolean(r.is_system),
        userCount: Number(r.user_count ?? 0),
      }));
      return {
        roles,
        permissions: RBAC_PERMISSIONS,
        role_permissions: rolePerm,
        users: allUsers.filter((u) => u.status !== "PENDING_APPROVAL"),
        pending_users: allUsers.filter((u) => u.status === "PENDING_APPROVAL"),
        warehouses: whRes.rows,
      };
    });
  }

  public async createRole(
    actor: ActorContext,
    input: CreateRoleInput,
  ): Promise<RoleDefinition & { permissions: PermissionCode[] }> {
    const code = input.role_code.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{1,49}$/.test(code) || code.toLowerCase() === "sysadmin") {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "Mã vai trò không hợp lệ (chỉ gồm A-Z, 0-9, _ và không được đặt là SYSADMIN).",
        400,
      );
    }
    const validPermSet = new Set(RBAC_PERMISSIONS.map((p) => p.code));
    const granted = Array.from(new Set(input.permissions)).filter((p) => validPermSet.has(p));

    const created = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const dup = await client.query(`SELECT id FROM roles WHERE code = $1`, [code]);
      if (dup.rows.length > 0) {
        throw new InventoryError("ROLE_ALREADY_EXISTS", `Mã vai trò ${code} đã tồn tại.`, 409);
      }
      const rRes = await client.query<{ id: string }>(
        `INSERT INTO roles (tenant_id, code, display_name_vi, display_name_en, description, is_system)
         VALUES ($1::uuid, $2::varchar, $3::varchar, $4::varchar, $5::text, FALSE)
         RETURNING id`,
        [
          this.tenantId,
          code,
          input.display_name_vi.trim(),
          input.display_name_en?.trim() || input.display_name_vi.trim(),
          input.description?.trim() || null,
        ],
      );
      const roleId = rRes.rows[0]!.id;
      for (const perm of granted) {
        await client.query(
          `INSERT INTO role_permissions (tenant_id, role_id, permission_code) VALUES ($1::uuid, $2::uuid, $3::varchar) ON CONFLICT DO NOTHING`,
          [this.tenantId, roleId, perm],
        );
      }

      const actorType = resolveAuditActorType(actor);
      const actorUuid = actorType === "SYSADMIN" ? null : (UUID_RE.test(actor.userId) ? actor.userId : null);
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address, action_type, entity_table, entity_id,
           old_values, new_values, reason
         ) VALUES ($1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, 'ROLE_CREATED', 'roles', $6::uuid, NULL, $7::jsonb, $8::text)`,
        [
          this.tenantId,
          actorUuid,
          actorType === "SYSADMIN" ? "SYSADMIN" : actor.role,
          actorType,
          actor.ipAddress ?? null,
          roleId,
          JSON.stringify({
            role_code: code,
            display_name_vi: input.display_name_vi.trim(),
            description: input.description?.trim() || null,
            permissions: granted,
          }),
          `Tạo vai trò tùy chỉnh ${code}`,
        ],
      );

      return {
        key: code,
        labelVi: input.display_name_vi.trim(),
        labelEn: input.display_name_en?.trim() || input.display_name_vi.trim(),
        description: input.description?.trim() || null,
        isSystem: false,
        userCount: 0,
        permissions: granted,
      };
    });

    this.cache.invalidateOnMutation({
      type: "role.created",
      entityId: code,
      entityKey: `rbac:${code}`,
      prefixes: ["rbac", "users"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return created;
  }

  public async updateRole(
    actor: ActorContext,
    roleCode: RoleKey,
    input: UpdateRoleInput,
  ): Promise<RoleDefinition & { permissions: PermissionCode[] }> {
    const code = roleCode.trim().toUpperCase();
    const validPermSet = new Set(RBAC_PERMISSIONS.map((p) => p.code));
    const updated = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const rRes = await client.query<{
        id: string;
        code: string;
        display_name_vi: string;
        display_name_en: string;
        description: string | null;
        is_system: boolean;
      }>(`SELECT id, code, display_name_vi, display_name_en, description, is_system FROM roles WHERE code = $1 FOR UPDATE`, [code]);
      const roleRow = rRes.rows[0];
      if (!roleRow) throw new InventoryError("NOT_FOUND", `Không tìm thấy vai trò ${code}.`, 404);

      const oldPermsRes = await client.query<{ permission_code: PermissionCode }>(
        `SELECT permission_code FROM role_permissions WHERE role_id = $1 ORDER BY permission_code`,
        [roleRow.id],
      );
      const oldPerms = oldPermsRes.rows.map((r) => r.permission_code);

      if (!roleRow.is_system) {
        await client.query(
          `UPDATE roles
           SET display_name_vi = COALESCE($2, display_name_vi),
               display_name_en = COALESCE($3, display_name_en),
               description = COALESCE($4, description),
               updated_at = NOW()
           WHERE id = $1::uuid`,
          [
            roleRow.id,
            input.display_name_vi?.trim() ?? null,
            input.display_name_en?.trim() ?? null,
            input.description !== undefined ? (input.description?.trim() || null) : roleRow.description,
          ],
        );
      }

      let nextPerms = oldPerms;
      if (input.permissions !== undefined) {
        nextPerms = Array.from(new Set(input.permissions)).filter((p) => validPermSet.has(p));
        if (code === "OWNER" && !nextPerms.includes("users.manage")) {
          throw new InventoryError("OWNER_LOCKOUT_PREVENTED", "Không thể gỡ quyền users.manage của OWNER.", 400);
        }
        await client.query(`DELETE FROM role_permissions WHERE role_id = $1`, [roleRow.id]);
        for (const perm of nextPerms) {
          await client.query(
            `INSERT INTO role_permissions (tenant_id, role_id, permission_code) VALUES ($1::uuid, $2::uuid, $3::varchar) ON CONFLICT DO NOTHING`,
            [this.tenantId, roleRow.id, perm],
          );
        }
      }

      const bumpRes = await client.query(
        `UPDATE inventory_users SET session_version = session_version + 1, updated_at = NOW() WHERE role_id = $1`,
        [roleRow.id],
      );

      const actorType = resolveAuditActorType(actor);
      const actorUuid = actorType === "SYSADMIN" ? null : (UUID_RE.test(actor.userId) ? actor.userId : null);
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address, action_type, entity_table, entity_id,
           old_values, new_values, reason
         ) VALUES ($1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, 'ROLE_UPDATED', 'roles', $6::uuid, $7::jsonb, $8::jsonb, $9::text)`,
        [
          this.tenantId,
          actorUuid,
          actorType === "SYSADMIN" ? "SYSADMIN" : actor.role,
          actorType,
          actor.ipAddress ?? null,
          roleRow.id,
          JSON.stringify({ permissions: oldPerms }),
          JSON.stringify({
            role_code: code,
            permissions: nextPerms,
            affected_users_session_bumped: bumpRes.rowCount ?? 0,
          }),
          `Cập nhật vai trò ${code}`,
        ],
      );

      return {
        key: code,
        labelVi: !roleRow.is_system && input.display_name_vi?.trim() ? input.display_name_vi.trim() : roleRow.display_name_vi,
        labelEn: !roleRow.is_system && input.display_name_en?.trim() ? input.display_name_en.trim() : roleRow.display_name_en,
        description: !roleRow.is_system && input.description !== undefined ? (input.description?.trim() || null) : roleRow.description,
        isSystem: Boolean(roleRow.is_system),
        permissions: nextPerms,
      };
    });

    this.cache.invalidateOnMutation({
      type: "role.updated",
      entityId: code,
      entityKey: `rbac:${code}`,
      prefixes: ["rbac", "users", "nxt", "products", "orders", "inbound", "outbound"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return updated;
  }

  public async deleteRole(actor: ActorContext, roleCode: RoleKey): Promise<{ deleted: true; role_code: string }> {
    const code = roleCode.trim().toUpperCase();
    await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const rRes = await client.query<{ id: string; display_name_vi: string; is_system: boolean }>(
        `SELECT id, display_name_vi, is_system FROM roles WHERE code = $1 FOR UPDATE`,
        [code],
      );
      const roleRow = rRes.rows[0];
      if (!roleRow) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy vai trò ${code}.`, 404);
      }
      if (roleRow.is_system) {
        throw new InventoryError(
          "CANNOT_DELETE_SYSTEM_ROLE",
          `Không thể xóa vai trò hệ thống mặc định (${code}).`,
          400,
        );
      }
      const inUseRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM inventory_users WHERE role_id = $1`,
        [roleRow.id],
      );
      const inUse = Number(inUseRes.rows[0]?.cnt ?? 0);
      if (inUse > 0) {
        throw new InventoryError(
          "ROLE_IN_USE",
          `Không thể xóa vai trò ${code} vì đang có ${inUse} tài khoản sử dụng.`,
          409,
        );
      }

      const actorType = resolveAuditActorType(actor);
      const actorUuid = actorType === "SYSADMIN" ? null : (UUID_RE.test(actor.userId) ? actor.userId : null);
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address, action_type, entity_table, entity_id,
           old_values, new_values, reason
         ) VALUES ($1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, 'ROLE_DELETED', 'roles', $6::uuid, $7::jsonb, NULL, $8::text)`,
        [
          this.tenantId,
          actorUuid,
          actorType === "SYSADMIN" ? "SYSADMIN" : actor.role,
          actorType,
          actor.ipAddress ?? null,
          roleRow.id,
          JSON.stringify({ role_code: code, display_name_vi: roleRow.display_name_vi }),
          `Xóa vai trò tùy chỉnh ${code}`,
        ],
      );

      await client.query(`DELETE FROM role_permissions WHERE role_id = $1`, [roleRow.id]);
      await client.query(`DELETE FROM roles WHERE id = $1`, [roleRow.id]);
    });

    this.cache.invalidateOnMutation({
      type: "role.deleted",
      entityId: code,
      entityKey: `rbac:${code}`,
      prefixes: ["rbac", "users"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return { deleted: true, role_code: code };
  }

  public async recordSysAdminAccessLog(
    actor: ActorContext,
    input: {
      action_type: string;
      entity_table: string;
      entity_id?: string;
      target?: string | null;
      filters?: Record<string, unknown> | null;
      old_values?: Record<string, unknown> | null;
      new_values?: Record<string, unknown> | null;
      reason?: string | null;
    },
  ): Promise<AuditLogEntry> {
    const nowIso = new Date().toISOString();
    const nowVn = formatVietnamTimestamp(nowIso);
    const entityUuid = input.entity_id && UUID_RE.test(input.entity_id) ? input.entity_id : this.tenantId;
    const oldPayload = input.old_values ?? null;
    const newPayload = {
      actor_type: "SYSADMIN",
      username: actor.sysAdminUsername ?? "sysadmin",
      target: input.target ?? input.entity_table,
      ...(input.filters ? { filters: input.filters } : {}),
      ...(input.new_values ?? {}),
      ip_address: actor.ipAddress ?? null,
      occurred_at_utc7: nowVn,
    };
    const reason = input.reason ?? `SysAdmin thực hiện ${input.action_type} trên ${input.entity_table}`;

    const insertedId = await withInventoryActorTransaction(
      this.makeCtx({ userId: "sysadmin", role: "OWNER" }),
      async (client) => {
        const res = await client.query<{ id: string }>(
          `INSERT INTO inventory_audit_logs (
             tenant_id, user_id, user_role, actor_type, ip_address, action_type, entity_table, entity_id,
             old_values, new_values, reason
           ) VALUES ($1::uuid, NULL, 'SYSADMIN', 'SYSADMIN', $2::varchar, $3::varchar, $4::varchar, $5::uuid, $6::jsonb, $7::jsonb, $8::text)
           RETURNING id`,
          [
            this.tenantId,
            actor.ipAddress ?? null,
            input.action_type,
            input.entity_table,
            entityUuid,
            oldPayload ? JSON.stringify(oldPayload) : null,
            JSON.stringify(newPayload),
            reason,
          ],
        );
        return res.rows[0]!.id;
      },
    );

    return {
      id: insertedId,
      occurred_at: nowIso,
      occurred_at_vn: nowVn,
      actor_type: "SYSADMIN",
      user_id: null,
      user_role: "SYSADMIN",
      ip_address: actor.ipAddress ?? null,
      action_type: input.action_type,
      entity_table: input.entity_table,
      entity_id: entityUuid,
      old_values: oldPayload,
      new_values: newPayload,
      reason,
    };
  }

  public async createUser(
    actor: ActorContext,
    input: {
      full_name: string;
      account_identifier: string;
      email?: string | null;
      role: RoleKey;
      default_warehouse_id?: string | null;
    },
  ): Promise<StaffUser> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const rRes = await client.query<{ id: string }>(`SELECT id FROM roles WHERE code = $1`, [input.role]);
      if (rRes.rows.length === 0) throw new InventoryError("NOT_FOUND", `Vai trò ${input.role} không tồn tại.`, 404);
      const { warehouseId } = await this.resolveDefaultWarehouseAndLocation(client);
      const email =
        input.email?.trim().toLowerCase() ||
        (input.account_identifier.includes("@") ? input.account_identifier.trim().toLowerCase() : null);
      const uRes = await client.query<Record<string, unknown>>(
        `INSERT INTO inventory_users (tenant_id, full_name, account_identifier, email, role_id, default_warehouse_id, status, approved_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', NOW()) RETURNING *`,
        [
          this.tenantId,
          input.full_name.trim(),
          input.account_identifier.trim(),
          email,
          rRes.rows[0]!.id,
          input.default_warehouse_id ?? warehouseId,
        ],
      );
      return this.mapUserRow({ ...uRes.rows[0]!, role: input.role });
    });
  }

  public async updateUserRole(actor: ActorContext, userId: string, newRole: RoleKey): Promise<StaffUser> {
    const user = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      await client.query(
        `SELECT rpc_update_inventory_user_access($1::uuid, $2::varchar, NULL, NULL, $3::uuid, 'Đổi vai trò nhân sự')`,
        [userId, newRole, actorUuid],
      );
      const uRes = await client.query<Record<string, unknown>>(
        `SELECT u.id, u.auth_user_id, u.email, u.avatar_url, u.full_name, u.account_identifier,
                r.code AS role, u.status, u.default_warehouse_id, u.session_version,
                u.approved_at, u.rejection_reason, u.version, u.updated_at
         FROM inventory_users u
         LEFT JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1::uuid`,
        [userId],
      );
      return this.mapUserRow(uRes.rows[0]!);
    });
    this.cache.invalidateOnMutation({
      type: "user.role_changed",
      entityId: user.id,
      entityKey: `user:${user.id}`,
      prefixes: ["users", "rbac", `session:${user.id}`],
      version: user.session_version,
      updated_at: user.updated_at,
    });
    return user;
  }

  public async setUserStatus(
    actor: ActorContext,
    userId: string,
    status: "ACTIVE" | "SUSPENDED" | "LOCKED",
  ): Promise<StaffUser> {
    const normalized: "ACTIVE" | "SUSPENDED" = status === "LOCKED" ? "SUSPENDED" : status;
    const user = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      await client.query(
        `SELECT rpc_update_inventory_user_access($1::uuid, NULL, $2::varchar, NULL, $3::uuid, $4::text)`,
        [
          userId,
          normalized,
          actorUuid,
          normalized === "SUSPENDED" ? "Tạm khóa tài khoản" : "Mở khóa tài khoản",
        ],
      );
      const uRes = await client.query<Record<string, unknown>>(
        `SELECT u.id, u.auth_user_id, u.email, u.avatar_url, u.full_name, u.account_identifier,
                r.code AS role, u.status, u.default_warehouse_id, u.session_version,
                u.approved_at, u.rejection_reason, u.version, u.updated_at
         FROM inventory_users u
         LEFT JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1::uuid`,
        [userId],
      );
      return this.mapUserRow(uRes.rows[0]!);
    });
    this.cache.invalidateOnMutation({
      type: "user.status_changed",
      entityId: user.id,
      entityKey: `user:${user.id}`,
      prefixes: ["users", "rbac", `session:${user.id}`],
      version: user.session_version,
      updated_at: user.updated_at,
    });
    return user;
  }

  public async updateUserWarehouse(
    actor: ActorContext,
    userId: string,
    warehouseId: string,
  ): Promise<StaffUser> {
    const user = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      await client.query(
        `SELECT rpc_update_inventory_user_access($1::uuid, NULL, NULL, $2::uuid, $3::uuid, 'Cập nhật kho mặc định từ cổng /sysadmin')`,
        [userId, warehouseId, actorUuid],
      );
      const uRes = await client.query<Record<string, unknown>>(
        `SELECT u.id, u.auth_user_id, u.email, u.avatar_url, u.full_name, u.account_identifier,
                r.code AS role, u.status, u.default_warehouse_id, u.session_version,
                u.approved_at, u.rejection_reason, u.version, u.updated_at
         FROM inventory_users u
         LEFT JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1::uuid`,
        [userId],
      );
      return this.mapUserRow(uRes.rows[0]!);
    });
    this.cache.invalidateOnMutation({
      type: "user.warehouse_changed",
      entityId: user.id,
      entityKey: `user:${user.id}`,
      prefixes: ["users", "rbac", `session:${user.id}`],
      version: user.session_version,
      updated_at: user.updated_at,
    });
    return user;
  }

  public async revokeUserSession(
    actor: ActorContext,
    userId: string,
    reason?: string | null,
  ): Promise<StaffUser> {
    const user = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      const prevRes = await client.query<{ session_version: number; status: string }>(
        `SELECT session_version, status FROM inventory_users WHERE id = $1::uuid FOR UPDATE`,
        [userId],
      );
      const prev = prevRes.rows[0];
      if (!prev) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy nhân sự ${userId}.`, 404);
      }
      await client.query(
        `UPDATE inventory_users
         SET session_version = session_version + 1,
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1::uuid`,
        [userId],
      );
      const uRes = await client.query<Record<string, unknown>>(
        `SELECT u.id, u.auth_user_id, u.email, u.avatar_url, u.full_name, u.account_identifier,
                r.code AS role, u.status, u.default_warehouse_id, u.session_version,
                u.approved_at, u.rejection_reason, u.version, u.updated_at
         FROM inventory_users u
         LEFT JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1::uuid`,
        [userId],
      );
      const mapped = this.mapUserRow(uRes.rows[0]!);
      const actorType = resolveAuditActorType(actor);
      const effectiveUuid = actorType === "SYSADMIN" ? null : actorUuid;
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address, action_type, entity_table, entity_id,
           old_values, new_values, reason
         ) VALUES ($1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, 'USER_SESSION_REVOKED', 'inventory_users', $6::uuid, $7::jsonb, $8::jsonb, $9::text)`,
        [
          this.tenantId,
          effectiveUuid,
          actorType === "SYSADMIN" ? "SYSADMIN" : actor.role,
          actorType,
          actor.ipAddress ?? null,
          userId,
          JSON.stringify({ session_version: Number(prev.session_version), status: prev.status }),
          JSON.stringify({ session_version: mapped.session_version, status: mapped.status }),
          reason?.trim() || "Thu hồi phiên đăng nhập real-time từ cổng /sysadmin",
        ],
      );
      return mapped;
    });
    this.cache.invalidateOnMutation({
      type: "user.session_revoked",
      entityId: user.id,
      entityKey: `user:${user.id}`,
      prefixes: ["users", "rbac", `session:${user.id}`],
      version: user.session_version,
      updated_at: user.updated_at,
    });
    return user;
  }

  public async listSysConfig(actor: ActorContext): Promise<SysConfigEntry[]> {
    const cacheKey = `sys_config:${this.tenantId}`;
    const isStrictSysAdmin =
      Boolean(actor.isSysAdmin) ||
      actor.userId === "sysadmin" ||
      String(actor.role).toUpperCase() === "SYSADMIN";

    // Short-TTL (20s) cache for low-churn sys_config ONLY after verifying strict SysAdmin;
    // business users still run live RBAC check inside transaction (and all writes invalidate immediately).
    if (isStrictSysAdmin) {
      const cached = this.cache.get<SysConfigEntry[]>(cacheKey);
      if (cached) {
        return structuredClone(cached.data);
      }
    }

    const entries = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const res = await client.query<{
        config_key: string;
        config_value: string;
        description: string | null;
        updated_at: Date | string;
      }>(
        `SELECT config_key, config_value, description, updated_at
         FROM sys_config
         ORDER BY config_key ASC`,
      );
      const byKey = new Map<string, SysConfigEntry>();
      const fallbackNow = new Date().toISOString();
      for (const def of DEFAULT_SYS_CONFIG_ENTRIES) {
        byKey.set(def.config_key, { ...def, updated_at: fallbackNow });
      }
      for (const r of res.rows) {
        byKey.set(r.config_key, {
          config_key: r.config_key,
          config_value: r.config_value,
          description: r.description ?? byKey.get(r.config_key)?.description ?? null,
          updated_at: new Date(String(r.updated_at)).toISOString(),
        });
      }
      return Array.from(byKey.values()).sort((a, b) => a.config_key.localeCompare(b.config_key));
    });

    this.cache.set(cacheKey, structuredClone(entries), {
      version: Date.now(),
      updated_at: new Date().toISOString(),
      ttlMs: 20_000,
    });
    return entries;
  }

  public async updateSysConfig(
    actor: ActorContext,
    input: SysConfigUpdateInput,
  ): Promise<SysConfigEntry[]> {
    const updated = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const curRes = await client.query<{ config_key: string; config_value: string; description: string | null }>(
        `SELECT config_key, config_value, description FROM sys_config`,
      );
      const currentMap: Record<string, string> = {};
      const descMap = new Map<string, string | null>();
      for (const d of DEFAULT_SYS_CONFIG_ENTRIES) {
        currentMap[d.config_key] = d.config_value;
        descMap.set(d.config_key, d.description);
      }
      for (const r of curRes.rows) {
        currentMap[r.config_key] = r.config_value;
        if (r.description) descMap.set(r.config_key, r.description);
      }

      const changes = normalizeAndValidateSysConfigUpdates(input, currentMap);
      const oldValues: Record<string, string | null> = {};
      const newValues: Record<string, string> = {};

      for (const { key, value } of changes) {
        oldValues[key] = currentMap[key] ?? null;
        newValues[key] = value;
        await client.query(
          `INSERT INTO sys_config (tenant_id, config_key, config_value, description, updated_at)
           VALUES ($1::uuid, $2::varchar, $3::varchar, $4::text, NOW())
           ON CONFLICT (tenant_id, config_key) DO UPDATE
             SET config_value = EXCLUDED.config_value,
                 updated_at = NOW()`,
          [this.tenantId, key, value, descMap.get(key) ?? null],
        );
      }

      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      const actorType = resolveAuditActorType(actor);
      const effectiveUuid = actorType === "SYSADMIN" ? null : actorUuid;
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address, action_type, entity_table, entity_id,
           old_values, new_values, reason
         ) VALUES ($1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, 'UPDATE_SYS_CONFIG', 'sys_config', $1::uuid, $6::jsonb, $7::jsonb, $8::text)`,
        [
          this.tenantId,
          effectiveUuid,
          actorType === "SYSADMIN" ? "SYSADMIN" : actor.role,
          actorType,
          actor.ipAddress ?? null,
          JSON.stringify(oldValues),
          JSON.stringify(newValues),
          input.reason?.trim() || "Cập nhật tham số hệ thống sys_config",
        ],
      );

      const finalRes = await client.query<{
        config_key: string;
        config_value: string;
        description: string | null;
        updated_at: Date | string;
      }>(
        `SELECT config_key, config_value, description, updated_at
         FROM sys_config
         ORDER BY config_key ASC`,
      );
      return finalRes.rows.map((r) => ({
        config_key: r.config_key,
        config_value: r.config_value,
        description: r.description ?? null,
        updated_at: new Date(String(r.updated_at)).toISOString(),
      }));
    });

    this.cache.invalidateOnMutation({
      type: "sys_config.updated",
      entityId: "sys_config",
      entityKey: "sys_config",
      prefixes: ["sys_config", "products", "nxt"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return updated;
  }

  public async getMenuVisibilityConfig(): Promise<{
    map: MenuVisibilityMap;
    items: MenuVisibilityItem[];
  }> {
    const cacheKey = `menu_visibility:${this.tenantId}`;
    const cached = this.cache.get<{ map: MenuVisibilityMap; items: MenuVisibilityItem[] }>(cacheKey);
    if (cached) {
      return structuredClone(cached.data);
    }

    const nowIso = new Date().toISOString();
    try {
      const payload = await withTenantTransaction(
        this.pool,
        this.tenantId,
        async (client) => {
          const res = await client.query<{
            menu_key: string;
            is_visible: boolean;
            updated_by: string | null;
            updated_at: Date | string;
          }>(
            `SELECT menu_key, is_visible, updated_by, updated_at
             FROM menu_visibility_config
             ORDER BY menu_key ASC`,
          );
          const byKey = new Map(res.rows.map((r) => [r.menu_key, r]));
          const raw: Partial<Record<MenuKey, boolean>> = {};
          const items: MenuVisibilityItem[] = MENU_DEFINITIONS.map((def) => {
            const row = byKey.get(def.key);
            const isVisible = def.locked ? true : (row ? Boolean(row.is_visible) : true);
            raw[def.key] = isVisible;
            return {
              menu_key: def.key,
              label_vi: def.labelVi,
              label_en: def.labelEn,
              is_visible: isVisible,
              locked: def.locked,
              updated_by: row?.updated_by ?? null,
              updated_at: row ? new Date(String(row.updated_at)).toISOString() : nowIso,
            };
          });
          return {
            map: normalizeMenuVisibilityMap(raw),
            items,
          };
        },
        { enforceAppRole: this.enforceAppRole },
      );
      this.cache.set(cacheKey, structuredClone(payload), {
        version: Date.now(),
        updated_at: nowIso,
        ttlMs: 20_000,
      });
      return payload;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "42P01") {
        // Fallback if migration 0016 has not been applied yet on DB
        const raw: Partial<Record<MenuKey, boolean>> = {};
        const items: MenuVisibilityItem[] = MENU_DEFINITIONS.map((def) => {
          raw[def.key] = true;
          return {
            menu_key: def.key,
            label_vi: def.labelVi,
            label_en: def.labelEn,
            is_visible: true,
            locked: def.locked,
            updated_by: null,
            updated_at: nowIso,
          };
        });
        return { map: normalizeMenuVisibilityMap(raw), items };
      }
      mapPgError(err);
    }
  }

  public async updateMenuVisibilityConfig(
    actor: ActorContext,
    input: MenuVisibilityUpdateInput,
  ): Promise<{ map: MenuVisibilityMap; items: MenuVisibilityItem[] }> {
    const isSysAdmin =
      Boolean(actor.isSysAdmin) ||
      actor.userId === "sysadmin" ||
      String(actor.role).toUpperCase() === "SYSADMIN";
    if (!isSysAdmin) {
      throw new InventoryError(
        "FORBIDDEN",
        "Chỉ tài khoản sysadmin mới được cấu hình hiển thị menu trái.",
        403,
      );
    }

    const keys = Object.keys(input.updates ?? {}) as MenuKey[];
    if (keys.length === 0) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "Vui lòng chọn ít nhất một mục menu để cập nhật.",
        400,
      );
    }

    const validKeys = new Set<MenuKey>(MENU_DEFINITIONS.map((d) => d.key));
    for (const k of keys) {
      if (String(k).toLowerCase() === "sysadmin" && input.updates[k] === false) {
        throw new InventoryError(
          "MENU_LOCKED",
          "Không thể tắt cổng quản trị /sysadmin.",
          400,
        );
      }
      if (!validKeys.has(k)) {
        throw new InventoryError("VALIDATION_ERROR", `Mã menu không hợp lệ: ${k}.`, 400);
      }
      if (LOCKED_MENU_KEYS.has(k) && input.updates[k] === false) {
        throw new InventoryError(
          "MENU_LOCKED",
          "Không thể tắt menu quản trị hệ thống / tài khoản (users).",
          400,
        );
      }
    }

    const updated = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const curRes = await client.query<{ menu_key: string; is_visible: boolean }>(
        `SELECT menu_key, is_visible FROM menu_visibility_config`,
      );
      const curMap = new Map(curRes.rows.map((r) => [r.menu_key, Boolean(r.is_visible)]));

      const oldValues: Record<string, boolean> = {};
      const newValues: Record<string, boolean> = {};
      const updatedBy = actor.sysAdminUsername ?? actor.userId ?? "sysadmin";

      for (const k of keys) {
        const nextVal = LOCKED_MENU_KEYS.has(k) ? true : Boolean(input.updates[k]);
        oldValues[k] = curMap.get(k) ?? true;
        newValues[k] = nextVal;
        await client.query(
          `INSERT INTO menu_visibility_config (tenant_id, menu_key, is_visible, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (tenant_id, menu_key)
           DO UPDATE SET is_visible = EXCLUDED.is_visible, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
          [this.tenantId, k, nextVal, updatedBy],
        );
      }

      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address,
           action_type, entity_table, entity_id, old_values, new_values, reason
         ) VALUES ($1, $2, $3, $4, $5, 'MENU_VISIBILITY_UPDATED', 'menu_visibility_config', $1, $6::jsonb, $7::jsonb, $8)`,
        [
          this.tenantId,
          actorUuid,
          "SYSADMIN",
          resolveAuditActorType(actor),
          actor.ipAddress ?? null,
          JSON.stringify(oldValues),
          JSON.stringify(newValues),
          input.reason?.trim() || "SysAdmin cập nhật cấu hình hiển thị menu trái",
        ],
      );

      const finalRes = await client.query<{
        menu_key: string;
        is_visible: boolean;
        updated_by: string | null;
        updated_at: Date | string;
      }>(`SELECT menu_key, is_visible, updated_by, updated_at FROM menu_visibility_config`);
      const byKey = new Map(finalRes.rows.map((r) => [r.menu_key, r]));
      const nowIso = new Date().toISOString();
      const raw: Partial<Record<MenuKey, boolean>> = {};
      const items: MenuVisibilityItem[] = MENU_DEFINITIONS.map((def) => {
        const row = byKey.get(def.key);
        const isVisible = def.locked ? true : (row ? Boolean(row.is_visible) : true);
        raw[def.key] = isVisible;
        return {
          menu_key: def.key,
          label_vi: def.labelVi,
          label_en: def.labelEn,
          is_visible: isVisible,
          locked: def.locked,
          updated_by: row?.updated_by ?? null,
          updated_at: row ? new Date(String(row.updated_at)).toISOString() : nowIso,
        };
      });
      return { map: normalizeMenuVisibilityMap(raw), items };
    });

    this.cache.invalidateOnMutation({
      type: "menu_visibility.updated",
      entityId: "menu_visibility_config",
      entityKey: "menu_visibility_config",
      prefixes: ["menu_visibility", "sys_config"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return updated;
  }

  public async listAuditLogs(
    actor: ActorContext,
    filter: AuditLogFilter = {},
  ): Promise<AuditLogEntry[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const limit = Math.min(Math.max(Number(filter.limit ?? 100) || 100, 1), 500);
      const redact = filter.redact_business_data === true;
      const params: unknown[] = [];
      const clauses: string[] = [];

      if (filter.actor_type) {
        params.push(filter.actor_type);
        clauses.push(`actor_type = $${params.length}`);
      }
      if (filter.action_type?.trim()) {
        params.push(filter.action_type.trim());
        clauses.push(`action_type = $${params.length}`);
      }
      if (filter.entity_table?.trim()) {
        params.push(filter.entity_table.trim());
        clauses.push(`entity_table = $${params.length}`);
      }
      if (filter.q?.trim()) {
        params.push(`%${filter.q.trim()}%`);
        const idx = params.length;
        clauses.push(
          `(action_type ILIKE $${idx} OR entity_table ILIKE $${idx} OR COALESCE(user_role, '') ILIKE $${idx} OR COALESCE(actor_type, '') ILIKE $${idx} OR COALESCE(ip_address, '') ILIKE $${idx} OR COALESCE(reason, '') ILIKE $${idx} OR entity_id::text ILIKE $${idx})`,
        );
      }

      params.push(limit);
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, occurred_at, user_id, user_role, actor_type, ip_address, action_type, entity_table, entity_id,
                old_values, new_values, reason
         FROM inventory_audit_logs
         ${where}
         ORDER BY occurred_at DESC
         LIMIT $${params.length}`,
        params,
      );

      return res.rows.map((r) => {
        const rawOld = (r.old_values as Record<string, unknown> | null) ?? null;
        const rawNew = (r.new_values as Record<string, unknown> | null) ?? null;
        const occurredIso = new Date(String(r.occurred_at)).toISOString();
        const roleStr = String(r.user_role ?? "SYSTEM");
        const actorType = (r.actor_type as AuditLogEntry["actor_type"]) ?? (roleStr === "SYSADMIN" ? "SYSADMIN" : "BUSINESS_USER");
        return {
          id: String(r.id),
          occurred_at: occurredIso,
          occurred_at_vn: formatVietnamTimestamp(occurredIso),
          actor_type: actorType,
          user_id: (r.user_id as string | null) ?? null,
          user_role: roleStr,
          ip_address: (r.ip_address as string | null) ?? null,
          action_type: String(r.action_type),
          entity_table: String(r.entity_table),
          entity_id: String(r.entity_id),
          old_values: redact ? redactBusinessDataFromAuditPayload(rawOld) : rawOld,
          new_values: redact ? redactBusinessDataFromAuditPayload(rawNew) : rawNew,
          reason: (r.reason as string | null) ?? null,
        };
      });
    });
  }

  private mapSysAdminAccountRow(r: Record<string, unknown>): SysAdminAccountPublic {
    return {
      id: String(r.id),
      username: String(r.username),
      display_name: String(r.display_name ?? "Quản trị Hệ thống"),
      must_change_password: Boolean(r.must_change_password),
      status: (r.status === "SUSPENDED" ? "SUSPENDED" : "ACTIVE") as "ACTIVE" | "SUSPENDED",
      session_version: Number(r.session_version ?? 1),
      last_login_at: r.last_login_at ? new Date(String(r.last_login_at)).toISOString() : null,
      password_changed_at: r.password_changed_at ? new Date(String(r.password_changed_at)).toISOString() : null,
      updated_at: new Date(String(r.updated_at ?? new Date().toISOString())).toISOString(),
    };
  }

  public async authenticateSysAdmin(
    username: string,
    password: string,
    ipAddress?: string | null,
  ): Promise<SysAdminAccountPublic> {
    const cleanUser = username.trim().toLowerCase();
    try {
      return await withTenantTransaction(
        this.pool,
        this.tenantId,
        async (client) => {
          const res = await client.query<Record<string, unknown>>(
            `SELECT id, username, display_name, password_hash, must_change_password, status,
                    session_version, last_login_at, password_changed_at, updated_at
             FROM inventory_sysadmin_accounts
             WHERE LOWER(username) = $1
             LIMIT 1
             FOR UPDATE`,
            [cleanUser],
          );
          const row = res.rows[0];
          if (!row || !verifySysAdminPassword(password, String(row.password_hash ?? ""))) {
            throw new InventoryError(
              "INVALID_CREDENTIALS",
              "Tên đăng nhập hoặc mật khẩu SysAdmin không chính xác.",
              401,
            );
          }
          if (row.status !== "ACTIVE") {
            throw new InventoryError("ACCOUNT_SUSPENDED", "Tài khoản SysAdmin đang bị tạm khóa.", 403);
          }
          const upd = await client.query<Record<string, unknown>>(
            `UPDATE inventory_sysadmin_accounts
             SET last_login_at = NOW(), updated_at = NOW()
             WHERE id = $1::uuid
             RETURNING id, username, display_name, must_change_password, status,
                       session_version, last_login_at, password_changed_at, updated_at`,
            [row.id],
          );
          const mapped = this.mapSysAdminAccountRow(upd.rows[0]!);
          return mapped;
        },
        { enforceAppRole: this.enforceAppRole },
      ).then(async (mapped) => {
        await this.recordSysAdminAccessLog(
          { userId: "sysadmin", role: "OWNER", isSysAdmin: true, sysAdminUsername: mapped.username, ipAddress: ipAddress ?? undefined },
          {
            action_type: "SYSADMIN_LOGIN",
            entity_table: "inventory_sysadmin_accounts",
            entity_id: mapped.id,
            target: mapped.username,
            reason: "Đăng nhập cổng quản trị /sysadmin",
          },
        );
        return mapped;
      });
    } catch (error) {
      mapPgError(error);
    }
  }

  public async getSysAdminAccountById(sysadminId: string): Promise<SysAdminAccountPublic | null> {
    if (!UUID_RE.test(sysadminId)) return null;
    try {
      return await withTenantTransaction(
        this.pool,
        this.tenantId,
        async (client) => {
          const res = await client.query<Record<string, unknown>>(
            `SELECT id, username, display_name, must_change_password, status,
                    session_version, last_login_at, password_changed_at, updated_at
             FROM inventory_sysadmin_accounts
             WHERE id = $1::uuid
             LIMIT 1`,
            [sysadminId],
          );
          const row = res.rows[0];
          return row ? this.mapSysAdminAccountRow(row) : null;
        },
        { enforceAppRole: this.enforceAppRole },
      );
    } catch (error) {
      mapPgError(error);
    }
  }

  public async changeSysAdminPassword(
    sysadminId: string,
    input: ChangeSysAdminPasswordInput,
    ipAddress?: string | null,
  ): Promise<SysAdminAccountPublic> {
    if (!UUID_RE.test(sysadminId)) {
      throw new InventoryError("UNAUTHORIZED", "Phiên SysAdmin không hợp lệ.", 401);
    }
    if (input.new_password.length < 8) {
      throw new InventoryError("VALIDATION_ERROR", "Mật khẩu mới phải có tối thiểu 8 ký tự.", 400);
    }
    if (input.new_password !== input.confirm_password) {
      throw new InventoryError("VALIDATION_ERROR", "Xác nhận mật khẩu mới không khớp.", 400);
    }
    if (input.new_password === input.current_password) {
      throw new InventoryError("VALIDATION_ERROR", "Mật khẩu mới phải khác mật khẩu hiện tại.", 400);
    }

    const updated = await withInventoryActorTransaction(
      this.makeCtx({ userId: "sysadmin", role: "OWNER" }),
      async (client) => {
        const curRes = await client.query<Record<string, unknown>>(
          `SELECT id, username, display_name, password_hash, must_change_password, status, session_version
           FROM inventory_sysadmin_accounts
           WHERE id = $1::uuid
           FOR UPDATE`,
          [sysadminId],
        );
        const cur = curRes.rows[0];
        if (!cur || cur.status !== "ACTIVE") {
          throw new InventoryError("UNAUTHORIZED", "Phiên SysAdmin không hợp lệ.", 401);
        }
        if (!verifySysAdminPassword(input.current_password, String(cur.password_hash ?? ""))) {
          throw new InventoryError(
            "INVALID_CURRENT_PASSWORD",
            "Mật khẩu hiện tại không chính xác.",
            400,
          );
        }

        const nextHash = hashSysAdminPassword(input.new_password);
        const updRes = await client.query<Record<string, unknown>>(
          `UPDATE inventory_sysadmin_accounts
           SET password_hash = $2,
               must_change_password = FALSE,
               session_version = session_version + 1,
               password_changed_at = NOW(),
               updated_at = NOW()
           WHERE id = $1::uuid
           RETURNING id, username, display_name, must_change_password, status,
                     session_version, last_login_at, password_changed_at, updated_at`,
          [sysadminId, nextHash],
        );
        const mapped = this.mapSysAdminAccountRow(updRes.rows[0]!);

        await client.query(
          `INSERT INTO inventory_audit_logs (
             tenant_id, user_id, user_role, actor_type, ip_address, action_type, entity_table, entity_id,
             old_values, new_values, reason
           ) VALUES ($1::uuid, NULL, 'SYSADMIN', 'SYSADMIN', $2::varchar, 'SYSADMIN_PASSWORD_CHANGED', 'inventory_sysadmin_accounts', $3::uuid, $4::jsonb, $5::jsonb, $6::text)`,
          [
            this.tenantId,
            ipAddress ?? null,
            mapped.id,
            JSON.stringify({
              must_change_password: Boolean(cur.must_change_password),
              session_version: Number(cur.session_version ?? 1),
            }),
            JSON.stringify({
              must_change_password: false,
              session_version: mapped.session_version,
              occurred_at_utc7: formatVietnamTimestamp(),
            }),
            "Đổi mật khẩu tài khoản quản trị /sysadmin",
          ],
        );

        return mapped;
      },
    );

    this.cache.invalidateOnMutation({
      type: "sysadmin.password_changed",
      entityId: updated.id,
      entityKey: `sysadmin:${updated.id}`,
      prefixes: [`sysadmin_session:${updated.id}`],
      version: updated.session_version,
      updated_at: updated.updated_at,
    });
    return updated;
  }

  private mapUserRow(u: Record<string, unknown>): StaffUser {
    return {
      id: String(u.id),
      auth_user_id: (u.auth_user_id as string | null) ?? null,
      email: (u.email as string | null) ?? null,
      avatar_url: (u.avatar_url as string | null) ?? null,
      full_name: String(u.full_name),
      account_identifier: String(u.account_identifier),
      role: (u.role as RoleKey | null) ?? null,
      status: u.status as UserStatus,
      default_warehouse_id: (u.default_warehouse_id as string | null) ?? null,
      session_version: Number(u.session_version ?? 1),
      approved_at: u.approved_at ? new Date(String(u.approved_at)).toISOString() : null,
      rejection_reason: (u.rejection_reason as string | null) ?? null,
      version: Number(u.version ?? 1),
      updated_at: new Date(String(u.updated_at ?? new Date().toISOString())).toISOString(),
    };
  }

  public async toggleRolePermission(
    actor: ActorContext,
    role: RoleKey,
    permCode: PermissionCode,
    granted: boolean,
  ): Promise<PermissionCode[]> {
    if (role === "OWNER" && permCode === "users.manage" && !granted) {
      throw new InventoryError("OWNER_LOCKOUT_PREVENTED", "Không thể gỡ quyền users.manage của OWNER.", 400);
    }
    const perms = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      await this.assertDbPerm(client, "users.manage");
      const rRes = await client.query<{ id: string }>(`SELECT id FROM roles WHERE code = $1`, [role]);
      const roleId = rRes.rows[0]?.id;
      if (!roleId) throw new InventoryError("NOT_FOUND", `Không tìm thấy vai trò ${role}.`, 404);
      if (granted) {
        await client.query(
          `INSERT INTO role_permissions (tenant_id, role_id, permission_code) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
          [this.tenantId, roleId, permCode],
        );
      } else {
        await client.query(`DELETE FROM role_permissions WHERE role_id = $1 AND permission_code = $2`, [roleId, permCode]);
      }
      // Real-time session refresh for all users holding this role
      const bumpRes = await client.query(
        `UPDATE inventory_users SET session_version = session_version + 1 WHERE role_id = $1`,
        [roleId],
      );
      const actorType = resolveAuditActorType(actor);
      const actorUuid = actorType === "SYSADMIN" ? null : (UUID_RE.test(actor.userId) ? actor.userId : null);
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address, action_type, entity_table, entity_id,
           old_values, new_values, reason
         ) VALUES ($1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, 'ROLE_PERMISSION_TOGGLED', 'role_permissions', $6::uuid, $7::jsonb, $8::jsonb, $9::text)`,
        [
          this.tenantId,
          actorUuid,
          actorType === "SYSADMIN" ? "SYSADMIN" : actor.role,
          actorType,
          actor.ipAddress ?? null,
          roleId,
          JSON.stringify({ role, permission_code: permCode, granted: !granted }),
          JSON.stringify({ role, permission_code: permCode, granted, affected_users_session_bumped: bumpRes.rowCount ?? 0 }),
          `${granted ? "Cấp" : "Gỡ"} quyền ${permCode} cho vai trò ${role}`,
        ],
      );
      const out = await client.query<{ permission_code: PermissionCode }>(
        `SELECT permission_code FROM role_permissions WHERE role_id = $1 ORDER BY permission_code`,
        [roleId],
      );
      return out.rows.map((r) => r.permission_code);
    });
    this.cache.invalidateOnMutation({
      type: "rbac.updated",
      entityId: role,
      entityKey: `rbac:${role}`,
      prefixes: ["rbac", "nxt", "products", "orders", "inbound", "outbound"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return perms;
  }

  // ---------------------------------------------------------------------------
  // EOD WAC & NXT Daily Snapshot Job (22:00-23:59 UTC+7) + <= 1-Month Retroactive Approval
  // ---------------------------------------------------------------------------
  public getEodScheduleConfig(): EodJobScheduleConfig {
    return { ...EOD_JOB_SCHEDULE };
  }

  public async runEodWacAndSnapshotJob(
    actor: ActorContext,
    options: { target_date?: string; from_date?: string } = {},
  ): Promise<EodJobRunResult> {
    const res = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      const out = await client.query<{ result: EodJobRunResult }>(
        "SELECT rpc_run_eod_wac_and_snapshot($1::date, $2::date, $3::uuid) AS result",
        [options.target_date ?? null, options.from_date ?? null, actorUuid],
      );
      return out.rows[0]!.result;
    });
    this.cache.invalidateOnMutation({
      type: "inbound.retroactive_recalc_queued",
      entityId: res.job_run_id,
      entityKey: `eod_job:${res.job_run_id}`,
      prefixes: ["nxt", "products"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return res;
  }

  public async listDailySnapshots(
    actor: ActorContext,
    filter: { from?: string; to?: string; sku_q?: string } = {},
  ): Promise<DailyInventorySnapshot[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const res = await client.query<Record<string, unknown>>(
        "SELECT * FROM rpc_get_daily_snapshots($1::date, $2::date, $3::text)",
        [filter.from || null, filter.to || null, filter.sku_q || null],
      );
      return res.rows.map((r) => {
        const base: DailyInventorySnapshot = {
          id: String(r.id),
          snapshot_date: formatPgDate(r.snapshot_date),
          warehouse_id: String(r.warehouse_id),
          product_id: String(r.product_id),
          sku_code: String(r.sku_code),
          width_cm: r.width_cm !== null && r.width_cm !== undefined ? Number(r.width_cm) : null,
          product_name: String(r.product_name),
          unit: String(r.unit ?? "m"),
          opening_qty: Number(r.opening_qty ?? 0),
          inbound_qty: Number(r.inbound_qty ?? 0),
          outbound_qty: Number(r.outbound_qty ?? 0),
          closing_qty: Number(r.closing_qty ?? 0),
          is_dirty: Boolean(r.is_dirty),
          computed_at: new Date(String(r.computed_at ?? new Date().toISOString())).toISOString(),
        };
        if (r.unit_cost !== null && r.unit_cost !== undefined) {
          base.unit_cost = Number(r.unit_cost);
          base.opening_value = Number(r.opening_value ?? 0);
          base.inbound_value = Number(r.inbound_value ?? 0);
          base.outbound_value = Number(r.outbound_value ?? 0);
          base.closing_value = Number(r.closing_value ?? 0);
        }
        return base;
      });
    });
  }

  public async listJobRuns(actor: ActorContext): Promise<InventoryJobRun[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const canView =
        (await this.hasDbPerm(client, "nxt.view_qty")) || (await this.hasDbPerm(client, "users.manage"));
      if (!canView) {
        throw new InventoryError("FORBIDDEN", "Không có quyền xem lịch sử job cuối ngày.", 403);
      }
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM inventory_job_runs ORDER BY started_at DESC LIMIT 30`,
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        warehouse_id: (r.warehouse_id as string | null) ?? null,
        job_name: String(r.job_name),
        schedule_window_tz: String(r.schedule_window_tz),
        start_date: formatPgDate(r.start_date),
        end_date: formatPgDate(r.end_date),
        status: r.status as InventoryJobRun["status"],
        products_recalculated: Number(r.products_recalculated ?? 0),
        snapshots_upserted: Number(r.snapshots_upserted ?? 0),
        triggered_by: (r.triggered_by as string | null) ?? null,
        error_message: (r.error_message as string | null) ?? null,
        details: (r.details as Record<string, unknown>) ?? {},
        started_at: new Date(String(r.started_at)).toISOString(),
        finished_at: r.finished_at ? new Date(String(r.finished_at)).toISOString() : null,
      }));
    });
  }

  public async createRetroactiveApprovalRequest(
    actor: ActorContext,
    input: {
      entity_type: RetroactiveEntityType;
      entity_id: string;
      action_type: RetroactiveActionType;
      new_values?: Record<string, unknown>;
      reason: string;
      approver_email?: string;
    },
  ): Promise<{ request: RetroactiveApprovalRequest; email_dispatch: RetroactiveEmailDispatch; one_time_token: string }> {
    const { rawToken, tokenHash, expiresAt } = generateOneTimeApprovalToken(24);
    const created = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      let approverEmail = input.approver_email?.trim() || null;
      if (!approverEmail) {
        const ownerRes = await client.query<{ email: string }>(
          `SELECT COALESCE(u.email, u.account_identifier) AS email
           FROM inventory_users u JOIN roles r ON r.id = u.role_id
           WHERE r.code = 'OWNER' AND u.status = 'ACTIVE'
           ORDER BY u.created_at ASC LIMIT 1`,
        );
        approverEmail = ownerRes.rows[0]?.email ?? "owner@binhan.vn";
      }

      // Allow lookup by document_no / order_no as well as UUID
      let targetUuid = input.entity_id;
      if (!UUID_RE.test(targetUuid)) {
        if (input.entity_type === "ORDER") {
          const r = await client.query<{ id: string }>(`SELECT id FROM orders WHERE order_no = $1 LIMIT 1`, [input.entity_id]);
          if (r.rows[0]?.id) targetUuid = r.rows[0].id;
        } else {
          const r = await client.query<{ id: string }>(`SELECT id FROM inventory_documents WHERE document_no = $1 LIMIT 1`, [input.entity_id]);
          if (r.rows[0]?.id) targetUuid = r.rows[0].id;
        }
      }
      if (!UUID_RE.test(targetUuid)) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy chứng từ ${input.entity_id}.`, 404);
      }

      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      const res = await client.query<{ result: Record<string, unknown> }>(
        `SELECT rpc_create_retroactive_approval_request(
           $1::varchar, $2::uuid, $3::varchar, $4::jsonb, $5::text,
           $6::varchar, $7::timestamptz, $8::varchar, $9::uuid
         ) AS result`,
        [
          input.entity_type,
          targetUuid,
          input.action_type,
          JSON.stringify(input.new_values ?? {}),
          input.reason,
          tokenHash,
          expiresAt,
          approverEmail,
          actorUuid,
        ],
      );
      const r = res.rows[0]!.result;
      const nowIso = new Date().toISOString();
      const reqObj: RetroactiveApprovalRequest = {
        id: String(r.id),
        entity_type: r.entity_type as RetroactiveEntityType,
        entity_id: String(r.entity_id),
        entity_no: String(r.entity_no),
        document_date: String(r.document_date).slice(0, 10),
        action_type: r.action_type as RetroactiveActionType,
        status: "PENDING_APPROVAL",
        old_values: (r.old_values as Record<string, unknown>) ?? {},
        new_values: (r.new_values as Record<string, unknown>) ?? {},
        reason: String(r.reason),
        approver_email: (r.approver_email as string | null) ?? approverEmail,
        requested_by: actorUuid,
        approved_by: null,
        approved_at: null,
        rejection_reason: null,
        token_expires_at: expiresAt,
        token_used_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      return reqObj;
    });

    const emailDispatch = await dispatchRetroactiveApprovalEmail({
      requestId: created.id,
      entityNo: created.entity_no,
      entityType: created.entity_type,
      actionType: created.action_type,
      documentDate: created.document_date,
      reason: created.reason,
      toEmail: created.approver_email || "owner@binhan.vn",
      rawToken,
    });

    void this.dispatchInAppNotificationSafe({
      eventType: "RETROACTIVE_APPROVAL_REQUESTED",
      title: `Yêu cầu sửa/hủy hồi tố ${created.entity_no}`,
      body: `Chứng từ ngày ${created.document_date} • Hành động: ${created.action_type} • Lý do: ${created.reason}`,
      entityType: "RETROACTIVE_REQUEST",
      entityId: created.id,
    });

    return { request: created, email_dispatch: emailDispatch, one_time_token: rawToken };
  }

  public async listRetroactiveApprovalRequests(
    actor: ActorContext,
    filter: { status?: string } = {},
  ): Promise<RetroactiveApprovalRequest[]> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const params: unknown[] = [];
      let where = "";
      if (filter.status) {
        params.push(filter.status);
        where = `WHERE status = $1`;
      }
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, entity_type, entity_id, entity_no, document_date, action_type, status,
                old_values, new_values, reason, approver_email, requested_by, approved_by,
                approved_at, rejection_reason, token_expires_at, token_used_at, created_at, updated_at
         FROM retroactive_approval_requests ${where}
         ORDER BY created_at DESC LIMIT 100`,
        params,
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        entity_type: r.entity_type as RetroactiveEntityType,
        entity_id: String(r.entity_id),
        entity_no: String(r.entity_no),
        document_date: formatPgDate(r.document_date),
        action_type: r.action_type as RetroactiveActionType,
        status: r.status as RetroactiveApprovalRequest["status"],
        old_values: (r.old_values as Record<string, unknown>) ?? {},
        new_values: (r.new_values as Record<string, unknown>) ?? {},
        reason: String(r.reason),
        approver_email: (r.approver_email as string | null) ?? null,
        requested_by: (r.requested_by as string | null) ?? null,
        approved_by: (r.approved_by as string | null) ?? null,
        approved_at: r.approved_at ? new Date(String(r.approved_at)).toISOString() : null,
        rejection_reason: (r.rejection_reason as string | null) ?? null,
        token_expires_at: new Date(String(r.token_expires_at)).toISOString(),
        token_used_at: r.token_used_at ? new Date(String(r.token_used_at)).toISOString() : null,
        created_at: new Date(String(r.created_at)).toISOString(),
        updated_at: new Date(String(r.updated_at)).toISOString(),
      }));
    });
  }

  public async reviewRetroactiveApprovalRequest(
    actor: ActorContext,
    requestId: string,
    input: { decision: "APPROVE" | "REJECT"; token?: string | null; note?: string | null },
  ): Promise<{
    id: string;
    status: string;
    entity_no: string;
    compensating_document_no: string | null;
    dirty_from_date: string | null;
  }> {
    const out = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const actorUuid = UUID_RE.test(actor.userId) ? actor.userId : null;
      const tokenHash = input.token ? hashApprovalToken(input.token) : null;
      const res = await client.query<{
        result: {
          id: string;
          status: string;
          entity_no: string;
          compensating_document_no?: string | null;
          dirty_from_date?: string | null;
        };
      }>(
        `SELECT rpc_review_retroactive_approval_request($1::uuid, $2::varchar, $3::uuid, $4::varchar, $5::text) AS result`,
        [requestId, input.decision, actorUuid, tokenHash, input.note ?? null],
      );
      const r = res.rows[0]!.result;
      return {
        id: String(r.id),
        status: String(r.status),
        entity_no: String(r.entity_no),
        compensating_document_no: r.compensating_document_no ?? null,
        dirty_from_date: r.dirty_from_date ?? null,
      };
    });
    this.cache.invalidateOnMutation({
      type: "inbound.retroactive_recalc_queued",
      entityId: requestId,
      entityKey: `retro:${requestId}`,
      prefixes: ["nxt", "products", "inbound", "outbound", "orders"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });
    return out;
  }

  private mapProductRow(r: Record<string, unknown>, includeCost: boolean): PublicProduct {
    const base: PublicProduct = {
      id: String(r.id),
      sku_code: String(r.sku_code),
      width_cm: r.width_cm !== null && r.width_cm !== undefined ? Number(r.width_cm) : null,
      raw_spec_label: (r.raw_spec_label as string | null) ?? null,
      name: String(r.name),
      item_type: (r.item_type as Product["item_type"]) ?? "FABRIC",
      category: String(r.category ?? ""),
      color_code: (r.color_code as string | null) ?? null,
      color_name: String(r.color_name ?? ""),
      color_hex: String(r.color_hex ?? "#64748b"),
      composition: (r.composition as string | null) ?? null,
      description: String(r.description ?? ""),
      pack_spec: String(r.pack_spec ?? ""),
      unit: String(r.unit ?? "m"),
      conversion_factor: Number(r.conversion_factor ?? 1),
      default_location_id: (r.default_location_id as string | null) ?? null,
      location_code: (r.location_code as string | null) ?? "DEFAULT",
      min_stock_qty: Number(r.min_stock_qty ?? 0),
      sale_price: Number(r.sale_price ?? 0),
      on_hand_qty: Number(r.on_hand_qty ?? 0),
      reserved_qty: Number(r.reserved_qty ?? 0),
      damaged_qty: Number(r.damaged_qty ?? 0),
      sellable_qty: calcFloorSellableQty(
        Math.max(0, roundQty(Number(r.on_hand_qty ?? 0) - Number(r.reserved_qty ?? 0))),
        (r.item_type as Product["item_type"]) ?? "FABRIC",
        "FLOOR_METER",
      ),
      odd_lot_qty: calcOddLotRemainder(
        Number(r.on_hand_qty ?? 0),
        (r.item_type as Product["item_type"]) ?? "FABRIC",
      ),
      unit_conversions: [],
      attributes: (r.attributes as Record<string, unknown>) ?? {},
      supports_odd_lot_disposal:
        r.supports_odd_lot_disposal !== undefined
          ? Boolean(r.supports_odd_lot_disposal)
          : ((r.item_type as Product["item_type"]) ?? "FABRIC") === "FABRIC",
      status: (r.status as Product["status"]) ?? "ACTIVE",
      tx_count: r.tx_count !== undefined && r.tx_count !== null ? Number(r.tx_count) : 0,
      version: Number(r.version ?? 1),
      updated_at: new Date(String(r.updated_at ?? new Date().toISOString())).toISOString(),
    };
    if (includeCost) {
      base.default_cost = Number(r.default_cost ?? 0);
      base.avg_cost_price = Number(r.avg_cost_price ?? 0);
    }
    return base;
  }

  private mapOrderRow(o: Record<string, unknown>, items: OrderItemSnapshot[]): OrderRecord {
    const toDateStr = (v: unknown): string | null =>
      v ? formatPgDate(v) : null;
    return {
      id: String(o.id),
      order_no: String(o.order_no),
      order_date: toDateStr(o.order_date) ?? formatPgDate(new Date()),
      delivery_date: toDateStr(o.delivery_date),
      payment_date: toDateStr(o.payment_date),
      order_status: o.order_status as OrderRecord["order_status"],
      fulfillment_status: o.fulfillment_status as OrderRecord["fulfillment_status"],
      payment_status: o.payment_status as OrderRecord["payment_status"],
      customer_name: String(o.customer_name),
      customer_phone: String(o.customer_phone),
      customer_email: (o.customer_email as string | null) ?? null,
      delivery_address: String(o.delivery_address ?? ""),
      pickup_address: String(o.pickup_address ?? ""),
      salesperson_name: String(o.salesperson_name ?? ""),
      bank_account_info: String(o.bank_account_info ?? ""),
      payment_method: (o.payment_method as OrderRecord["payment_method"]) ?? "BANK_TRANSFER",
      discount_pct: Number(o.discount_pct ?? 0),
      vat_pct: Number(o.vat_pct ?? 0),
      shipping_fee: Number(o.shipping_fee ?? 0),
      subtotal_amount: Number(o.subtotal_amount ?? 0),
      discount_amount: Number(o.discount_amount ?? 0),
      vat_amount: Number(o.vat_amount ?? 0),
      total_amount: Number(o.total_amount ?? 0),
      cancel_reason: (o.cancel_reason as string | null) ?? null,
      has_outbound: Boolean(o.has_outbound),
      linked_outbound_id: (o.linked_outbound_id as string | null) ?? null,
      linked_outbound_no: (o.linked_outbound_no as string | null) ?? null,
      items,
      created_by: (o.created_by as string | null) ?? null,
      created_by_name: (o.created_by_name as string | null) ?? null,
      confirmed_by: (o.confirmed_by as string | null) ?? null,
      confirmed_by_name: (o.confirmed_by_name as string | null) ?? null,
      confirmed_at: o.confirmed_at ? new Date(String(o.confirmed_at)).toISOString() : null,
      version: Number(o.version ?? 1),
      updated_at: new Date(String(o.updated_at ?? new Date().toISOString())).toISOString(),
    };
  }

  private mapDocRow(
    d: Record<string, unknown>,
    items: InventoryDocumentRecord["items"],
  ): InventoryDocumentRecord {
    return {
      id: String(d.id),
      document_no: String(d.document_no),
      doc_type: d.doc_type as InventoryDocumentRecord["doc_type"],
      doc_status: d.doc_status as InventoryDocumentRecord["doc_status"],
      outbound_reason: (d.outbound_reason as InventoryDocumentRecord["outbound_reason"]) ?? null,
      doc_date: d.doc_date ? formatPgDate(d.doc_date) : "",
      source_order_id: (d.source_order_id as string | null) ?? null,
      source_order_code: (d.source_order_code as string | null) ?? (d.ref_order_code as string | null) ?? null,
      ref_order_code: (d.ref_order_code as string | null) ?? null,
      supplier_code: (d.supplier_code as string | null) ?? null,
      supplier_name: (d.supplier_name as string | null) ?? null,
      external_doc_no: (d.external_doc_no as string | null) ?? null,
      receiver_name: (d.receiver_name as string | null) ?? null,
      pickup_address: (d.pickup_address as string | null) ?? null,
      is_disposal: Boolean(d.is_disposal || d.outbound_reason === "DISPOSAL"),
      is_leftover_return: Boolean(d.is_leftover_return),
      allow_overdraft: Boolean(d.allow_overdraft),
      override_reason: (d.override_reason as string | null) ?? null,
      note: (d.note as string | null) ?? null,
      items,
      created_by: (d.created_by as string | null) ?? null,
      created_by_name: (d.created_by_name as string | null) ?? null,
      confirmed_by: (d.confirmed_by as string | null) ?? (d.approved_by as string | null) ?? null,
      confirmed_by_name: (d.confirmed_by_name as string | null) ?? null,
      approved_by: (d.approved_by as string | null) ?? null,
      approved_at: d.approved_at ? new Date(String(d.approved_at)).toISOString() : null,
      version: Number(d.version ?? 1),
      updated_at: new Date(String(d.updated_at ?? new Date().toISOString())).toISOString(),
    };
  }

  // ---------------------------------------------------------------------------
  // FR-NOTI: In-App Notification Center & Role Recipient Matrix (PostgreSQL)
  // ---------------------------------------------------------------------------
  public async listNotifications(
    actor: ActorContext,
    filter: { unread_only?: boolean; limit?: number } = {},
  ): Promise<NotificationListPayload> {
    const limit = Math.min(Math.max(Number(filter.limit ?? 50) || 50, 1), 200);
    try {
      return await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
        const isSys = Boolean(actor.isSysAdmin) || !UUID_RE.test(actor.userId);
        const whereUser = isSys ? "TRUE" : "recipient_user_id = $1::uuid";
        const baseParams = isSys ? [] : [actor.userId];

        const unreadRes = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM notifications WHERE ${whereUser} AND is_read = FALSE`,
          baseParams,
        );
        const listParams = [...baseParams, limit];
        const limitPlaceholder = `$${listParams.length}`;
        const readClause = filter.unread_only ? " AND is_read = FALSE" : "";
        const rowsRes = await client.query<Record<string, unknown>>(
          `SELECT id, recipient_user_id, event_type, title, body, entity_type, entity_id,
                  is_read, read_at, created_at
           FROM notifications
           WHERE ${whereUser}${readClause}
           ORDER BY created_at DESC
           LIMIT ${limitPlaceholder}`,
          listParams,
        );

        const items: NotificationRecord[] = rowsRes.rows.map((r) => ({
          id: String(r.id),
          recipient_user_id: String(r.recipient_user_id),
          event_type: r.event_type as NotificationEventType,
          title: String(r.title),
          body: String(r.body),
          entity_type: (r.entity_type as NotificationEntityType | null) ?? null,
          entity_id: (r.entity_id as string | null) ?? null,
          is_read: Boolean(r.is_read),
          read_at: r.read_at ? new Date(String(r.read_at)).toISOString() : null,
          created_at: new Date(String(r.created_at)).toISOString(),
        }));

        return {
          items,
          unread_count: Number(unreadRes.rows[0]?.cnt ?? 0),
        };
      });
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "42P01") {
        return { items: [], unread_count: 0 };
      }
      mapPgError(err);
    }
  }

  public async markNotificationRead(
    actor: ActorContext,
    notificationId: string,
  ): Promise<NotificationRecord> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const isSys = Boolean(actor.isSysAdmin) || !UUID_RE.test(actor.userId);
      const res = await client.query<Record<string, unknown>>(
        `UPDATE notifications
         SET is_read = TRUE, read_at = COALESCE(read_at, NOW())
         WHERE id = $1::uuid ${isSys ? "" : "AND recipient_user_id = $2::uuid"}
         RETURNING id, recipient_user_id, event_type, title, body, entity_type, entity_id,
                   is_read, read_at, created_at`,
        isSys ? [notificationId] : [notificationId, actor.userId],
      );
      const r = res.rows[0];
      if (!r) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy thông báo ${notificationId}.`, 404);
      }
      return {
        id: String(r.id),
        recipient_user_id: String(r.recipient_user_id),
        event_type: r.event_type as NotificationEventType,
        title: String(r.title),
        body: String(r.body),
        entity_type: (r.entity_type as NotificationEntityType | null) ?? null,
        entity_id: (r.entity_id as string | null) ?? null,
        is_read: Boolean(r.is_read),
        read_at: r.read_at ? new Date(String(r.read_at)).toISOString() : null,
        created_at: new Date(String(r.created_at)).toISOString(),
      };
    });
  }

  public async markAllNotificationsRead(actor: ActorContext): Promise<{ updated_count: number }> {
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const isSys = Boolean(actor.isSysAdmin) || !UUID_RE.test(actor.userId);
      const res = await client.query(
        `UPDATE notifications
         SET is_read = TRUE, read_at = NOW()
         WHERE is_read = FALSE ${isSys ? "" : "AND recipient_user_id = $1::uuid"}`,
        isSys ? [] : [actor.userId],
      );
      return { updated_count: res.rowCount ?? 0 };
    });
  }

  public async getNotificationRules(): Promise<NotificationRulesPayload> {
    try {
      return await withTenantTransaction(
        this.pool,
        this.tenantId,
        async (client) => {
          const [rolesRes, rulesRes] = await Promise.all([
            client.query<{ code: RoleKey; display_name_vi: string; display_name_en: string }>(
              `SELECT code, display_name_vi, display_name_en FROM roles ORDER BY is_system DESC, code ASC`,
            ),
            client.query<{
              event_type: string;
              role_code: string;
              enabled: boolean;
              updated_by: string | null;
              updated_at: Date | string;
            }>(
              `SELECT event_type, role_code, enabled, updated_by, updated_at
               FROM notification_role_rules
               ORDER BY updated_at DESC`,
            ),
          ]);

          const raw: Partial<Record<string, string[]>> = {};
          let latestAt: string | null = null;
          let latestBy: string | null = null;

          if (rulesRes.rows.length > 0) {
            for (const def of NOTIFICATION_EVENT_DEFINITIONS) {
              raw[def.event_type] = [];
            }
            for (const row of rulesRes.rows) {
              if (!latestAt) {
                latestAt = new Date(String(row.updated_at)).toISOString();
                latestBy = row.updated_by ?? null;
              }
              if (row.enabled) {
                const list = raw[row.event_type] ?? [];
                list.push(row.role_code);
                raw[row.event_type] = list;
              }
            }
          }

          return {
            events: NOTIFICATION_EVENT_DEFINITIONS.map((e) => ({ ...e, default_roles: [...e.default_roles] })),
            roles: rolesRes.rows.map((r) => ({
              key: r.code,
              labelVi: r.display_name_vi,
              labelEn: r.display_name_en,
            })),
            matrix:
              rulesRes.rows.length > 0
                ? normalizeNotificationRoleMatrix(raw)
                : createDefaultNotificationRoleMatrix(),
            updated_at: latestAt,
            updated_by: latestBy,
          };
        },
        { enforceAppRole: this.enforceAppRole },
      );
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "42P01") {
        return {
          events: NOTIFICATION_EVENT_DEFINITIONS.map((e) => ({ ...e, default_roles: [...e.default_roles] })),
          roles: [
            { key: "OWNER", labelVi: "Chủ doanh nghiệp", labelEn: "Owner" },
            { key: "ADMIN", labelVi: "Quản trị viên (Admin)", labelEn: "Admin" },
            { key: "ACCOUNTANT", labelVi: "Kế toán", labelEn: "Accountant" },
            { key: "WAREHOUSE_MANAGER", labelVi: "Quản lý kho", labelEn: "Warehouse Manager" },
            { key: "WAREHOUSE_STAFF", labelVi: "Nhân viên kho", labelEn: "Warehouse Staff" },
            { key: "SALES", labelVi: "Nhân viên bán hàng", labelEn: "Sales" },
          ],
          matrix: createDefaultNotificationRoleMatrix(),
          updated_at: null,
          updated_by: null,
        };
      }
      mapPgError(err);
    }
  }

  public async updateNotificationRules(
    actor: ActorContext,
    input: UpdateNotificationRulesInput,
  ): Promise<NotificationRulesPayload> {
    const isSysAdmin =
      Boolean(actor.isSysAdmin) ||
      actor.userId === "sysadmin" ||
      String(actor.role).toUpperCase() === "SYSADMIN";

    const current = await this.getNotificationRules();
    const merged: Partial<Record<string, readonly string[]>> = {
      ...current.matrix,
      ...input.matrix,
    };
    const normalized = normalizeNotificationRoleMatrix(merged);
    const updatedBy = actor.sysAdminUsername ?? actor.userId ?? "sysadmin";

    await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      if (!isSysAdmin) {
        await this.assertDbPerm(client, "users.manage");
      }

      const rolesRes = await client.query<{ code: string }>(`SELECT code FROM roles`);
      const allRoleCodes = rolesRes.rows.map((r) => r.code);

      for (const def of NOTIFICATION_EVENT_DEFINITIONS) {
        const enabledSet = new Set<string>(
          def.direct_recipient_only ? [] : (normalized[def.event_type] ?? []),
        );
        for (const roleCode of allRoleCodes) {
          const enabled = enabledSet.has(roleCode);
          await client.query(
            `INSERT INTO notification_role_rules (tenant_id, event_type, role_code, enabled, updated_by, updated_at)
             VALUES ($1::uuid, $2::varchar, $3::varchar, $4::boolean, $5::varchar, NOW())
             ON CONFLICT (tenant_id, event_type, role_code)
             DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
            [this.tenantId, def.event_type, roleCode, enabled, updatedBy],
          );
        }
      }

      const actorType = resolveAuditActorType(actor);
      const actorUuid = actorType === "SYSADMIN" ? null : (UUID_RE.test(actor.userId) ? actor.userId : null);
      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address,
           action_type, entity_table, entity_id, old_values, new_values, reason
         ) VALUES ($1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, 'NOTIFICATION_RULES_UPDATED', 'notification_role_rules', $1::uuid, $6::jsonb, $7::jsonb, $8::text)`,
        [
          this.tenantId,
          actorUuid,
          actorType === "SYSADMIN" ? "SYSADMIN" : actor.role,
          actorType,
          actor.ipAddress ?? null,
          JSON.stringify(current.matrix),
          JSON.stringify(normalized),
          input.reason?.trim() || "Cập nhật ma trận người nhận thông báo theo vai trò",
        ],
      );
    });

    this.cache.invalidateOnMutation({
      type: "notification_rules.updated",
      entityId: "notification_role_rules",
      entityKey: "notification_role_rules",
      prefixes: ["notifications", "sys_config"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });

    return this.getNotificationRules();
  }

  // ---------------------------------------------------------------------------
  // BRD Section 14.2 (FR-SYS-DEMO): Demo Data Management & Safe Cleanup (PostgreSQL RPCs)
  // ---------------------------------------------------------------------------
  private assertStrictSysAdmin(actor: ActorContext): void {
    const isSysAdmin =
      Boolean(actor.isSysAdmin) ||
      actor.userId === "sysadmin" ||
      String(actor.role).toUpperCase() === "SYSADMIN";
    if (!isSysAdmin) {
      throw new InventoryError(
        "FORBIDDEN",
        "Chỉ tài khoản sysadmin mới được thao tác công cụ quản lý dữ liệu Demo.",
        403,
      );
    }
  }

  public async previewDemoData(actor: ActorContext): Promise<DemoDataPreview> {
    this.assertStrictSysAdmin(actor);
    return withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const res = await client.query<{ payload: DemoDataPreview }>(
        `SELECT rpc_preview_demo_data($1::uuid) AS payload`,
        [this.tenantId],
      );
      const payload = res.rows[0]?.payload;
      if (!payload) {
        throw new InventoryError("DATABASE_ERROR", "Không thể đọc thống kê dữ liệu Demo.", 500);
      }
      return payload;
    });
  }

  public async setDemoToolsLocked(
    actor: ActorContext,
    locked: boolean,
    reason?: string | null,
  ): Promise<DemoLockUpdateResult> {
    this.assertStrictSysAdmin(actor);
    const nowIso = new Date().toISOString();

    await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const prevRes = await client.query<{ config_value: string }>(
        `SELECT config_value FROM sys_config WHERE tenant_id = $1::uuid AND config_key = 'demo_tools_locked' LIMIT 1`,
        [this.tenantId],
      );
      const prevLocked = (prevRes.rows[0]?.config_value ?? "false").trim().toLowerCase() === "true";

      await client.query(
        `INSERT INTO sys_config (tenant_id, config_key, config_value, description, updated_at)
         VALUES ($1::uuid, 'demo_tools_locked', $2::varchar, 'Khóa công cụ khởi tạo & xóa dữ liệu demo sau khi Go-live (true/false)', NOW())
         ON CONFLICT (tenant_id, config_key)
         DO UPDATE SET config_value = EXCLUDED.config_value, updated_at = NOW()`,
        [this.tenantId, locked ? "true" : "false"],
      );

      await client.query(
        `INSERT INTO inventory_audit_logs (
           tenant_id, user_id, user_role, actor_type, ip_address,
           action_type, entity_table, entity_id, old_values, new_values, reason
         ) VALUES ($1::uuid, NULL, 'SYSADMIN', 'SYSADMIN', $2::varchar, $3::varchar, 'sys_config', $1::uuid, $4::jsonb, $5::jsonb, $6::text)`,
        [
          this.tenantId,
          actor.ipAddress ?? null,
          locked ? "DEMO_TOOLS_LOCKED" : "DEMO_TOOLS_UNLOCKED",
          JSON.stringify({ demo_tools_locked: prevLocked }),
          JSON.stringify({ demo_tools_locked: locked, tenant_id: this.tenantId }),
          reason?.trim() ||
            (locked
              ? "Khóa công cụ dữ liệu Demo sau Go-live (FR-SYS-DEMO)"
              : "Mở khóa công cụ dữ liệu Demo (FR-SYS-DEMO)"),
        ],
      );
    });

    this.cache.invalidateOnMutation({
      type: "demo.lock_updated",
      entityId: "demo_tools_locked",
      entityKey: "sys_config:demo_tools_locked",
      prefixes: ["sys_config"],
      version: Date.now(),
      updated_at: nowIso,
    });

    return {
      tenant_id: this.tenantId,
      demo_tools_locked: locked,
      updated_at: nowIso,
    };
  }

  public async seedDemoData(
    actor: ActorContext,
    reason?: string | null,
  ): Promise<DemoSeedResult> {
    this.assertStrictSysAdmin(actor);
    const result = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const res = await client.query<{ payload: DemoSeedResult }>(
        `SELECT rpc_seed_demo_data($1::uuid, $2::varchar, $3::varchar, $4::text) AS payload`,
        [
          this.tenantId,
          actor.sysAdminUsername ?? actor.userId ?? "sysadmin",
          actor.ipAddress ?? null,
          reason?.trim() || null,
        ],
      );
      const payload = res.rows[0]?.payload;
      if (!payload) {
        throw new InventoryError("DATABASE_ERROR", "Không thể khởi tạo dữ liệu Demo.", 500);
      }
      return payload;
    });

    this.cache.invalidateOnMutation({
      type: "demo.seeded",
      entityId: this.tenantId,
      entityKey: "demo_data",
      prefixes: ["products", "orders", "inbound", "outbound", "nxt", "availability", "disposals", "notifications"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });

    return result;
  }

  public async cleanupDemoData(
    actor: ActorContext,
    confirmCode: string,
    reason?: string | null,
  ): Promise<DemoCleanupResult> {
    this.assertStrictSysAdmin(actor);
    if (confirmCode.trim() !== DEMO_CLEANUP_CONFIRM_CODE) {
      throw new InventoryError(
        "DEMO_CLEANUP_CONFIRM_MISMATCH",
        `Mã xác nhận không khớp. Vui lòng nhập chính xác ${DEMO_CLEANUP_CONFIRM_CODE} để xóa dữ liệu demo.`,
        400,
      );
    }

    const result = await withInventoryActorTransaction(this.makeCtx(actor), async (client) => {
      const res = await client.query<{ payload: DemoCleanupResult }>(
        `SELECT rpc_cleanup_demo_data($1::uuid, $2::varchar, $3::varchar, $4::varchar, $5::text) AS payload`,
        [
          this.tenantId,
          confirmCode.trim(),
          actor.sysAdminUsername ?? actor.userId ?? "sysadmin",
          actor.ipAddress ?? null,
          reason?.trim() || null,
        ],
      );
      const payload = res.rows[0]?.payload;
      if (!payload) {
        throw new InventoryError("DATABASE_ERROR", "Không thể xóa dữ liệu Demo.", 500);
      }
      return payload;
    });

    this.cache.invalidateOnMutation({
      type: "demo.cleaned",
      entityId: this.tenantId,
      entityKey: "demo_data",
      prefixes: ["products", "orders", "inbound", "outbound", "nxt", "availability", "disposals", "notifications"],
      version: Date.now(),
      updated_at: new Date().toISOString(),
    });

    return result;
  }
}
