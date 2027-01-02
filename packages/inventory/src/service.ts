import { randomUUID } from "node:crypto";
import { InventoryCacheManager } from "./cache.js";
import {
  calcFloorSellableQty,
  calcLeftoverReturnCost,
  calcOddLotRemainder,
  calcOrderTotals,
  calcWeightedAverageCost,
  roundMoney,
  roundQty,
  type SellableRoundingMode,
} from "./costing.js";
import {
  assertGrnGinMutationGuard,
  canRefundOrder,
  createDefaultRolePermMap,
  hasPermission,
  maskProductCostForRole,
  RBAC_PERMISSIONS,
  RBAC_ROLES,
  resolvePermissionsForRole,
  rlsCostColumnMasking,
  stateTransitionGuard,
  type RoleDefinition,
} from "./rbac.js";
import { BINH_AN_TENANT_ID, BINH_AN_WAREHOUSE_ID, createInitialSeedData } from "./seed-data.js";
import {
  dispatchRetroactiveApprovalEmail,
  EOD_JOB_SCHEDULE,
  generateOneTimeApprovalToken,
  getVietnamTodayIso,
  hashApprovalToken,
  isWithinOneMonthRetroactiveWindow,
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
  DEFAULT_SYSADMIN_ID,
  DEFAULT_SYSADMIN_PASSWORD_HASH,
  DEFAULT_SYSADMIN_USERNAME,
  hashSysAdminPassword,
  verifySysAdminPassword,
} from "./sysadmin-auth.js";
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
  type DemoTableCounts,
  type DisposalHoldInput,
  type DisposalHoldLot,
  type DisposalHoldReport,
  type DocumentItemRecord,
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
  type NotificationRoleMatrix,
  type NotificationRulesPayload,
  type NxtRow,
  type NxtRowFull,
  type OddLotDisposalOverview,
  type OddLotDisposalSuggestion,
  type OrderItemSnapshot,
  type OrderLineAvailability,
  type OrderRecord,
  type OutboundReason,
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
  type StockMovementEntry,
  type StorageLocation,
  type Supplier,
  type SysAdminAccountPublic,
  type SysConfigEntry,
  type SysConfigUpdateInput,
  type UnitConversion,
  type UpdateNotificationRulesInput,
  type UpdateRoleInput,
  type WarehouseSummary,
} from "./types.js";

/**
 * Per-product async mutex lock table guaranteeing strict `product_id ASC` lock acquisition order
 * to eliminate deadlocks under concurrent inbound/outbound confirmations (UT-TX-01).
 */
class OrderedProductLockManager {
  private readonly locks = new Map<string, Promise<void>>();
  public readonly lockAcquisitionLog: string[][] = [];

  public async withOrderedLocks<T>(
    productIds: readonly string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    const sortedUnique = Array.from(new Set(productIds)).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    this.lockAcquisitionLog.push(sortedUnique);

    const releases: Array<() => void> = [];
    try {
      for (const id of sortedUnique) {
        while (this.locks.has(id)) {
          await this.locks.get(id);
        }
        let releaseFn!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseFn = resolve;
        });
        this.locks.set(id, gate);
        releases.push(() => {
          this.locks.delete(id);
          releaseFn();
        });
      }
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]?.();
      }
    }
  }
}

export interface CreateProductInput {
  sku_code: string;
  width_cm?: number | null;
  raw_spec_label?: string | null;
  name: string;
  item_type?: ItemType;
  category?: string;
  color_code?: string | null;
  color_name?: string;
  color_hex?: string;
  composition?: string | null;
  description?: string;
  pack_spec?: string;
  unit?: string;
  conversion_factor?: number;
  location_code?: string | null;
  min_stock_qty?: number;
  default_cost?: number;
  sale_price?: number;
  on_hand_qty?: number;
  unit_conversions?: UnitConversion[];
  attributes?: Record<string, unknown>;
  supports_odd_lot_disposal?: boolean;
}

export interface CreateOrderInput {
  order_no?: string;
  order_date?: string;
  customer_name: string;
  customer_phone: string;
  customer_email?: string | null;
  delivery_address?: string;
  pickup_address?: string;
  salesperson_name?: string;
  bank_account_info?: string;
  payment_method?: "BANK_TRANSFER" | "CASH" | "COD";
  discount_pct?: number;
  vat_pct?: number;
  shipping_fee?: number;
  items: Array<{
    product_id?: string;
    sku_code?: string;
    pack_spec?: string;
    unit?: string;
    sets_qty?: number;
    qty: number;
    unit_price?: number;
    note?: string | null;
  }>;
}

export interface CreateInboundInput {
  document_no?: string;
  doc_date?: string;
  supplier_code?: string | null;
  supplier_name?: string | null;
  external_doc_no?: string | null;
  is_leftover_return?: boolean;
  note?: string | null;
  items: Array<{
    product_id?: string;
    sku_code?: string;
    qty: number;
    unit_cost?: number | null;
    condition?: "GOOD" | "DAMAGED";
    rolls?: Array<{ roll_code: string; length_m: number }>;
    note?: string | null;
  }>;
}

export interface CreateOutboundInput {
  document_no?: string;
  doc_date?: string;
  outbound_reason?: OutboundReason;
  is_disposal?: boolean;
  ref_order_code?: string | null;
  receiver_name: string;
  pickup_address?: string;
  note?: string | null;
  items: Array<{
    product_id?: string;
    sku_code?: string;
    qty: number;
    note?: string | null;
  }>;
}

export interface ProvisionalSlipPayload {
  company_name: string;
  company_address: string;
  company_hotline: string;
  file_base: string;
  order: OrderRecord;
}

export class BinhAnInventoryService {
  public readonly cache = new InventoryCacheManager();
  public readonly lockManager = new OrderedProductLockManager();

  private locations: StorageLocation[] = [];
  private suppliers: Supplier[] = [];
  private products: Product[] = [];
  private orders: OrderRecord[] = [];
  private documents: InventoryDocumentRecord[] = [];
  private users: StaffUser[] = [];
  private movements: StockMovementEntry[] = [];
  private refunds: RefundRecord[] = [];
  private auditLogs: AuditLogEntry[] = [];
  private recalcJobs: RecalcJob[] = [];
  private disposalHoldLots: DisposalHoldLot[] = [];
  private dailySnapshots: DailyInventorySnapshot[] = [];
  private jobRuns: InventoryJobRun[] = [];
  private retroactiveRequests: Array<RetroactiveApprovalRequest & { approval_token_hash: string }> = [];
  private eodJobLocked = false;
  private sellableRoundingMode: SellableRoundingMode = "FLOOR_METER";
  private sysConfig = new Map<string, SysConfigEntry>();
  private menuVisibility = new Map<
    MenuKey,
    { is_visible: boolean; updated_by: string | null; updated_at: string }
  >();
  private notifications: NotificationRecord[] = [];
  private notificationRoleMatrix: NotificationRoleMatrix = createDefaultNotificationRoleMatrix();
  private notificationRulesMeta: { updated_at: string | null; updated_by: string | null } = {
    updated_at: null,
    updated_by: null,
  };
  private sysAdminAccounts: Array<SysAdminAccountPublic & { password_hash: string }> = [];
  private customRoles: RoleDefinition[] = [];
  private rolePermMap: Record<string, Set<PermissionCode>> = createDefaultRolePermMap();
  private readonly tenantId: string;
  private readonly backgroundWorkerHooks: Array<(job: RecalcJob) => Promise<void> | void> = [];

  constructor(options: { seed?: boolean; tenantId?: string } = { seed: true }) {
    this.tenantId = options.tenantId?.trim() || BINH_AN_TENANT_ID;
    if (options.seed !== false) {
      this.resetToSeed();
    } else {
      const nowIso = new Date().toISOString();
      this.sysConfig = new Map(
        DEFAULT_SYS_CONFIG_ENTRIES.map((e) => [
          e.config_key,
          { ...e, updated_at: nowIso },
        ]),
      );
      this.menuVisibility = new Map(
        MENU_DEFINITIONS.map((def) => [
          def.key,
          { is_visible: true, updated_by: "system", updated_at: nowIso },
        ]),
      );
    }
  }

  public resetToSeed(): void {
    const seed = createInitialSeedData();
    this.locations = structuredClone(seed.locations);
    this.suppliers = structuredClone(seed.suppliers);
    this.products = structuredClone(seed.products);
    this.orders = structuredClone(seed.orders);
    this.documents = structuredClone(seed.documents);
    this.users = structuredClone(seed.users);
    this.movements = [];
    this.refunds = [];
    this.auditLogs = [];
    this.recalcJobs = [];
    this.disposalHoldLots = [];
    this.dailySnapshots = [];
    this.jobRuns = [];
    this.retroactiveRequests = [];
    this.eodJobLocked = false;
    this.sellableRoundingMode = "FLOOR_METER";
    const nowIso = new Date().toISOString();
    this.sysConfig = new Map(
      DEFAULT_SYS_CONFIG_ENTRIES.map((e) => [
        e.config_key,
        { ...e, updated_at: nowIso },
      ]),
    );
    this.menuVisibility = new Map(
      MENU_DEFINITIONS.map((def) => [
        def.key,
        { is_visible: true, updated_by: "system", updated_at: nowIso },
      ]),
    );
    this.notifications = [];
    this.notificationRoleMatrix = createDefaultNotificationRoleMatrix();
    this.notificationRulesMeta = { updated_at: nowIso, updated_by: "system" };
    this.sysAdminAccounts = [
      {
        id: DEFAULT_SYSADMIN_ID,
        username: DEFAULT_SYSADMIN_USERNAME,
        display_name: "Quản trị Hệ thống",
        password_hash: DEFAULT_SYSADMIN_PASSWORD_HASH,
        must_change_password: true,
        status: "ACTIVE",
        session_version: 1,
        last_login_at: null,
        password_changed_at: null,
        updated_at: nowIso,
      },
    ];
    this.customRoles = [];
    this.rolePermMap = createDefaultRolePermMap();
    this.cache.clearAll();
  }

  public onRetroactiveRecalcJob(handler: (job: RecalcJob) => Promise<void> | void): void {
    this.backgroundWorkerHooks.push(handler);
  }

  public getActorPermissions(actor: ActorContext): Set<PermissionCode> {
    // Enforce real-time session freshness, active status, and non-null role if user exists
    const user = this.users.find(
      (u) => u.id === actor.userId || (u.auth_user_id && u.auth_user_id === actor.userId),
    );
    if (user) {
      if (user.status === "PENDING_APPROVAL") {
        throw new InventoryError(
          "ACCOUNT_PENDING_APPROVAL",
          "Tài khoản đang chờ Admin phê duyệt và cấp quyền.",
          403,
        );
      }
      if (user.status === "REJECTED") {
        throw new InventoryError(
          "ACCOUNT_REJECTED",
          "Yêu cầu truy cập của tài khoản đã bị từ chối.",
          403,
        );
      }
      if (user.status === "SUSPENDED") {
        throw new InventoryError(
          "ACCOUNT_LOCKED",
          "Tài khoản đã bị tạm khóa. Phiên làm việc đã bị thu hồi.",
          401,
        );
      }
      if (!user.role) {
        throw new InventoryError(
          "ROLE_NOT_ASSIGNED",
          "Tài khoản chưa được gán vai trò.",
          403,
        );
      }
      if (
        typeof actor.sessionVersion === "number" &&
        actor.sessionVersion !== user.session_version
      ) {
        throw new InventoryError(
          "SESSION_REVOKED",
          "Vai trò hoặc trạng thái tài khoản đã thay đổi. Vui lòng làm mới phiên đăng nhập.",
          401,
        );
      }
      // Always resolve live permissions from user's current role (real-time refresh)
      if (!actor.permissions) {
        return resolvePermissionsForRole(user.role, this.rolePermMap);
      }
    }

    if (actor.permissions) {
      return new Set(actor.permissions);
    }
    return resolvePermissionsForRole(actor.role, this.rolePermMap);
  }

  private assertPerm(actor: ActorContext, code: PermissionCode): Set<PermissionCode> {
    const perms = this.getActorPermissions(actor);
    if (!hasPermission(perms, code)) {
      throw new InventoryError(
        "FORBIDDEN",
        `Vai trò ${actor.role} không có quyền thực hiện thao tác (${code}).`,
        403,
      );
    }
    return perms;
  }

  private recordAudit(params: {
    actor: ActorContext;
    action_type: string;
    entity_table: string;
    entity_id: string;
    old_values?: Record<string, unknown> | null;
    new_values?: Record<string, unknown> | null;
    reason?: string | null;
  }): AuditLogEntry {
    const nowIso = new Date().toISOString();
    const actorType = resolveAuditActorType(params.actor);
    const entry: AuditLogEntry = {
      id: randomUUID(),
      occurred_at: nowIso,
      occurred_at_vn: formatVietnamTimestamp(nowIso),
      actor_type: actorType,
      user_id: actorType === "SYSADMIN" ? null : params.actor.userId,
      user_role: actorType === "SYSADMIN" ? "SYSADMIN" : params.actor.role,
      ip_address: params.actor.ipAddress ?? null,
      action_type: params.action_type,
      entity_table: params.entity_table,
      entity_id: params.entity_id,
      old_values: params.old_values ?? null,
      new_values: params.new_values ?? null,
      reason: params.reason ?? null,
    };
    this.auditLogs.push(entry);
    return entry;
  }

  public recordSysAdminAccessLog(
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
  ): AuditLogEntry {
    const nowIso = new Date().toISOString();
    const nowVn = formatVietnamTimestamp(nowIso);
    const entry: AuditLogEntry = {
      id: randomUUID(),
      occurred_at: nowIso,
      occurred_at_vn: nowVn,
      actor_type: "SYSADMIN",
      user_id: null,
      user_role: "SYSADMIN",
      ip_address: actor.ipAddress ?? null,
      action_type: input.action_type,
      entity_table: input.entity_table,
      entity_id: input.entity_id ?? "00000000-0000-0000-0000-000000000001",
      old_values: input.old_values ?? null,
      new_values: {
        actor_type: "SYSADMIN",
        username: actor.sysAdminUsername ?? "sysadmin",
        target: input.target ?? input.entity_table,
        ...(input.filters ? { filters: input.filters } : {}),
        ...(input.new_values ?? {}),
        ip_address: actor.ipAddress ?? null,
        occurred_at_utc7: nowVn,
      },
      reason: input.reason ?? `SysAdmin thực hiện ${input.action_type} trên ${input.entity_table}`,
    };
    this.auditLogs.push(entry);
    return structuredClone(entry);
  }

  // ---------------------------------------------------------------------------
  // 1. Storage Locations & Suppliers
  // ---------------------------------------------------------------------------
  public listLocations(actor: ActorContext): StorageLocation[] {
    this.assertPerm(actor, "products.view");
    return this.locations.map((l) => ({ ...l }));
  }

  public listSuppliers(actor: ActorContext): Supplier[] {
    this.assertPerm(actor, "inbound.view");
    return this.suppliers.map((s) => ({ ...s }));
  }

  // ---------------------------------------------------------------------------
  // 2. Products (SKU + width_cm + raw_spec_label + storage_locations + Delete Guard)
  // ---------------------------------------------------------------------------
  private toPublicProduct(prod: Product, perms: ReadonlySet<PermissionCode>): PublicProduct {
    const masked = maskProductCostForRole(prod, perms);
    const availableRaw = Math.max(0, roundQty(prod.on_hand_qty - prod.reserved_qty));
    return {
      ...masked,
      conversion_factor: prod.conversion_factor ?? prod.unit_conversions[0]?.factor ?? 1,
      sellable_qty: calcFloorSellableQty(availableRaw, prod.item_type, this.sellableRoundingMode),
      odd_lot_qty: calcOddLotRemainder(prod.on_hand_qty, prod.item_type),
      tx_count: this.getProductTxCount(prod.id),
    };
  }

  public listAvailableStock(
    actor: ActorContext,
    filter: AvailableStockFilter = {},
  ): AvailableStockPage {
    const perms = this.getActorPermissions(actor);
    if (!hasPermission(perms, "products.view") && !hasPermission(perms, "nxt.view_qty")) {
      throw new InventoryError(
        "FORBIDDEN",
        "Không có quyền xem danh sách tồn khả dụng.",
        403,
      );
    }
    const canCost = hasPermission(perms, "nxt.view_cost");
    const activeProducts = this.products.filter((p) => p.status === "ACTIVE");
    const locations = Array.from(
      new Set(activeProducts.map((p) => p.location_code ?? "DEFAULT")),
    ).sort();

    const q = (filter.q ?? "").trim().toLowerCase();
    const itemType = filter.item_type?.trim() || "";
    const locationCode = filter.location_code?.trim() || "";
    const stockStatus = filter.stock_status ?? "ALL";

    const filtered: AvailableStockRow[] = activeProducts
      .map((p) => {
        const availableQty = roundQty(Math.max(0, p.on_hand_qty - p.reserved_qty));
        const row: AvailableStockRow = {
          product_id: p.id,
          sku_code: p.sku_code,
          width_cm: p.width_cm,
          raw_spec_label: p.raw_spec_label,
          location_code: p.location_code ?? "DEFAULT",
          name: p.name,
          color_hex: p.color_hex,
          item_type: p.item_type,
          pack_spec: p.pack_spec,
          unit: p.unit,
          on_hand_qty: roundQty(p.on_hand_qty),
          reserved_qty: roundQty(p.reserved_qty),
          available_qty: availableQty,
          min_stock_qty: roundQty(p.min_stock_qty),
          ...(canCost ? { default_cost: roundMoney(p.default_cost) } : {}),
        };
        return row;
      })
      .filter((row) => {
        if (itemType && row.item_type !== itemType) return false;
        if (locationCode && (row.location_code ?? "DEFAULT") !== locationCode) return false;
        if (q) {
          const hay = `${row.sku_code} ${row.name} ${row.raw_spec_label ?? ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (stockStatus === "IN_STOCK" && row.available_qty <= 0) return false;
        if (
          stockStatus === "LOW_STOCK" &&
          !(row.available_qty > 0 && row.available_qty <= row.min_stock_qty)
        ) {
          return false;
        }
        if (stockStatus === "OUT_OF_STOCK" && row.available_qty > 0) return false;
        if (stockStatus === "RESERVED" && row.reserved_qty <= 0) return false;
        return true;
      })
      .sort((a, b) => {
        const skuCmp = a.sku_code.localeCompare(b.sku_code);
        if (skuCmp !== 0) return skuCmp;
        return (a.width_cm ?? 0) - (b.width_cm ?? 0);
      });

    const pageSize = Math.min(Math.max(Math.trunc(Number(filter.page_size ?? 20)) || 20, 1), 100);
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(Math.trunc(Number(filter.page ?? 1)) || 1, 1), totalPages);
    const start = (page - 1) * pageSize;

    const totalOnHand = roundQty(filtered.reduce((s, r) => s + r.on_hand_qty, 0));
    const totalReserved = roundQty(filtered.reduce((s, r) => s + r.reserved_qty, 0));
    const totalAvailable = roundQty(filtered.reduce((s, r) => s + r.available_qty, 0));
    const totalAvailableValue = canCost
      ? roundMoney(filtered.reduce((s, r) => s + r.available_qty * (r.default_cost ?? 0), 0))
      : undefined;

    return {
      items: filtered.slice(start, start + pageSize),
      total,
      page,
      page_size: pageSize,
      total_pages: totalPages,
      locations,
      can_view_cost: canCost,
      totals: {
        on_hand_qty: totalOnHand,
        reserved_qty: totalReserved,
        available_qty: totalAvailable,
        ...(canCost ? { available_value: totalAvailableValue } : {}),
      },
    };
  }

  public getExportLimitsConfig(): ExportLimitsConfig {
    const map: Record<string, string | undefined> = {};
    for (const [k, v] of this.sysConfig.entries()) {
      map[k] = v.config_value;
    }
    return resolveExportLimitsFromMap(map);
  }

  public exportAvailableStockCsv(
    actor: ActorContext,
    filter: Omit<AvailableStockFilter, "page" | "page_size"> & { format?: ExportFormat } = {},
  ): string {
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    const limits = this.getExportLimitsConfig();
    const maxRows = getExportMaxRowsForFormat(limits, format);

    const first = this.listAvailableStock(actor, { ...filter, page: 1, page_size: 100 });
    assertExportRowLimit({
      fetchedCount: first.total,
      maxRows,
      format,
      resourceLabel: "Tồn khả dụng",
    });
    const allItems = [...first.items];
    for (let p = 2; p <= first.total_pages; p++) {
      const next = this.listAvailableStock(actor, { ...filter, page: p, page_size: 100 });
      allItems.push(...next.items);
    }

    this.recordAudit({
      actor,
      action_type: "EXPORT_AVAILABLE_STOCK",
      entity_table: "stock_balances",
      entity_id: "00000000-0000-0000-0000-000000000001",
      old_values: null,
      new_values: { format, row_count: allItems.length, filters: { q: filter.q ?? null, item_type: filter.item_type ?? null, location_code: filter.location_code ?? null, stock_status: filter.stock_status ?? "ALL" } },
      reason: `Xuất danh sách Tồn khả dụng (${format.toUpperCase()}, ${allItems.length} dòng)`,
    });

    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const headers = first.can_view_cost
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

    const rows = allItems.map((r) => {
      const base = [
        r.sku_code,
        r.width_cm ?? "",
        r.raw_spec_label ?? "",
        r.location_code ?? "DEFAULT",
        r.name,
        r.item_type,
        `${r.pack_spec} / ${r.unit}`,
        r.on_hand_qty,
        r.reserved_qty,
        r.available_qty,
      ];
      if (first.can_view_cost) {
        const cost = r.default_cost ?? 0;
        base.push(cost, roundMoney(r.available_qty * cost));
      }
      return base.map(esc).join(",");
    });

    const sumRow = first.can_view_cost
      ? [
          "TỔNG CỘNG",
          "",
          "",
          "",
          `${allItems.length} sản phẩm`,
          "",
          "",
          first.totals.on_hand_qty,
          first.totals.reserved_qty,
          first.totals.available_qty,
          "",
          first.totals.available_value ?? 0,
        ]
      : [
          "TỔNG CỘNG",
          "",
          "",
          "",
          `${allItems.length} sản phẩm`,
          "",
          "",
          first.totals.on_hand_qty,
          first.totals.reserved_qty,
          first.totals.available_qty,
        ];

    return "\uFEFF" + [headers.map(esc).join(","), ...rows, sumRow.map(esc).join(",")].join("\n");
  }

  public listProducts(
    actor: ActorContext,
    filter: { q?: string; item_type?: string; include_archived?: boolean } = {},
  ): PublicProduct[] {
    const perms = this.assertPerm(actor, "products.view");
    const q = (filter.q ?? "").trim().toLowerCase();
    return this.products
      .filter((p) => {
        if (!filter.include_archived && p.status === "ARCHIVED") return false;
        if (filter.item_type && p.item_type !== filter.item_type) return false;
        if (!q) return true;
        return (
          p.sku_code.toLowerCase().includes(q) ||
          p.name.toLowerCase().includes(q) ||
          p.color_name.toLowerCase().includes(q) ||
          (p.raw_spec_label ?? "").toLowerCase().includes(q) ||
          (p.location_code ?? "").toLowerCase().includes(q)
        );
      })
      .map((p) => this.toPublicProduct(p, perms));
  }

  public getProductById(actor: ActorContext, idOrSku: string): PublicProduct {
    const perms = this.assertPerm(actor, "products.view");
    const prod = this.products.find((p) => p.id === idOrSku || p.sku_code === idOrSku);
    if (!prod) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy sản phẩm ${idOrSku}.`, 404);
    }
    return this.toPublicProduct(prod, perms);
  }

  public exportProductsCsv(
    actor: ActorContext,
    filter: { q?: string; item_type?: string; format?: ExportFormat } = {},
  ): string {
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    const limits = this.getExportLimitsConfig();
    const maxRows = getExportMaxRowsForFormat(limits, format);
    const rows = this.listProducts(actor, filter);
    assertExportRowLimit({
      fetchedCount: rows.length,
      maxRows,
      format,
      resourceLabel: "Sản phẩm",
    });
    this.recordAudit({
      actor,
      action_type: "EXPORT_PRODUCTS",
      entity_table: "products",
      entity_id: "00000000-0000-0000-0000-000000000001",
      old_values: null,
      new_values: { format, row_count: rows.length, filters: { q: filter.q ?? null, item_type: filter.item_type ?? null } },
      reason: `Xuất danh mục sản phẩm (${format.toUpperCase()}, ${rows.length} dòng)`,
    });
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
      ...rows.map((p) =>
        [
          p.sku_code,
          p.name,
          p.width_cm ?? "",
          p.location_code ?? "DEFAULT",
          p.on_hand_qty,
          p.reserved_qty,
          p.sellable_qty ?? 0,
          p.odd_lot_qty ?? 0,
          p.unit,
        ]
          .map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`)
          .join(","),
      ),
    ].join("\n");
  }

  public createProduct(actor: ActorContext, input: CreateProductInput): Product {
    this.assertPerm(actor, "products.create");
    const widthKey = input.width_cm ?? 0;
    const duplicate = this.products.find(
      (p) =>
        p.sku_code.toLowerCase() === input.sku_code.trim().toLowerCase() &&
        (p.width_cm ?? 0) === widthKey,
    );
    if (duplicate) {
      throw new InventoryError(
        "DUPLICATE_SKU_VARIANT",
        `Đã tồn tại mã SKU ${input.sku_code} với khổ ${input.width_cm ?? "mặc định"}.`,
        409,
      );
    }

    let locId: string | null = "00000000-0000-0000-0000-000000000201";
    let locCode = input.location_code?.trim() || "DEFAULT";
    if (locCode !== "DEFAULT") {
      let existingLoc = this.locations.find(
        (l) => l.location_code.toLowerCase() === locCode.toLowerCase(),
      );
      if (!existingLoc) {
        existingLoc = {
          location_id: randomUUID(),
          warehouse_id: BINH_AN_WAREHOUSE_ID,
          location_code: locCode,
          location_type: "SKU_LOCATION",
          aisle: null,
          rack: null,
          bin: null,
          name: `Vị trí tem kho ${locCode}`,
          is_active: true,
        };
        this.locations.push(existingLoc);
      }
      locId = existingLoc.location_id;
      locCode = existingLoc.location_code;
    }

    const now = new Date().toISOString();
    const defaultCost = roundMoney(input.default_cost ?? 0);
    const product: Product = {
      id: randomUUID(),
      sku_code: input.sku_code.trim(),
      width_cm: input.width_cm ?? null,
      raw_spec_label: input.raw_spec_label?.trim() || null,
      name: input.name.trim(),
      item_type: input.item_type ?? "FABRIC",
      category: input.category ?? "Vải rèm",
      color_code: input.color_code ?? null,
      color_name: input.color_name ?? "Tiêu chuẩn",
      color_hex: input.color_hex ?? "#64748b",
      composition: input.composition ?? null,
      description: input.description ?? "",
      pack_spec: input.pack_spec ?? "Cây 50m",
      unit: input.unit ?? "m",
      conversion_factor: input.conversion_factor ?? input.unit_conversions?.[0]?.factor ?? 1,
      default_location_id: locId,
      location_code: locCode,
      min_stock_qty: roundQty(input.min_stock_qty ?? 0),
      default_cost: defaultCost,
      avg_cost_price: defaultCost,
      sale_price: roundMoney(input.sale_price ?? 0),
      on_hand_qty: roundQty(input.on_hand_qty ?? 0),
      reserved_qty: 0,
      damaged_qty: 0,
      unit_conversions: input.unit_conversions ?? [],
      attributes: input.attributes ?? {},
      supports_odd_lot_disposal:
        input.supports_odd_lot_disposal !== undefined
          ? Boolean(input.supports_odd_lot_disposal)
          : (input.item_type ?? "FABRIC") === "FABRIC",
      status: "ACTIVE",
      version: 1,
      updated_at: now,
    };

    this.products.unshift(product);
    this.cache.invalidateOnMutation({
      type: "product.created",
      entityId: product.id,
      entityKey: `product:${product.id}`,
      prefixes: ["products", "nxt", "availability"],
      version: product.version,
      updated_at: product.updated_at,
    });
    return structuredClone(product);
  }

  public updateProduct(
    actor: ActorContext,
    productId: string,
    patch: Partial<CreateProductInput> & {
      status?: "ACTIVE" | "ARCHIVED";
      expected_version?: number;
      expected_updated_at?: string;
    },
  ): Product {
    const perms = this.getActorPermissions(actor);
    const product = this.products.find((p) => p.id === productId || p.sku_code === productId);
    if (!product) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy sản phẩm ${productId}.`, 404);
    }

    this.cache.assertFreshVersion(
      `product:${product.id}`,
      patch.expected_version,
      patch.expected_updated_at,
    );

    if (!hasPermission(perms, "products.create") && !hasPermission(perms, "products.manage_approve")) {
      throw new InventoryError("FORBIDDEN", "Không có quyền cập nhật sản phẩm.", 403);
    }

    const txCount = this.getProductTxCount(product.id);
    const currentFactor = product.conversion_factor ?? product.unit_conversions[0]?.factor ?? 1;
    const touchingLockedQuantFields =
      (patch.sku_code !== undefined && patch.sku_code.trim() !== product.sku_code) ||
      (patch.unit !== undefined && patch.unit.trim() !== product.unit) ||
      (patch.pack_spec !== undefined && patch.pack_spec.trim() !== product.pack_spec) ||
      (patch.conversion_factor !== undefined &&
        Math.abs(Number(patch.conversion_factor) - Number(currentFactor)) > 1e-6) ||
      (patch.unit_conversions !== undefined &&
        JSON.stringify(patch.unit_conversions) !== JSON.stringify(product.unit_conversions));

    // FR-PROD strict guard: block quantitative/code edits with 409 Conflict when tx_count > 0
    if (txCount > 0 && touchingLockedQuantFields) {
      throw new InventoryError("PRODUCT_TX_EDIT_LOCKED", FR_PROD_EDIT_LOCKED_MESSAGE, 409);
    }

    const oldSnapshot = structuredClone(product);
    if (patch.sku_code !== undefined && patch.sku_code.trim() !== product.sku_code) {
      const nextSku = patch.sku_code.trim();
      const nextWidthKey = (patch.width_cm !== undefined ? patch.width_cm : product.width_cm) ?? 0;
      const dup = this.products.find(
        (p) =>
          p.id !== product.id &&
          p.sku_code.toLowerCase() === nextSku.toLowerCase() &&
          (p.width_cm ?? 0) === nextWidthKey,
      );
      if (dup) {
        throw new InventoryError(
          "DUPLICATE_SKU_VARIANT",
          `Đã tồn tại mã SKU ${nextSku} với khổ ${nextWidthKey || "mặc định"}.`,
          409,
        );
      }
      product.sku_code = nextSku;
    }

    if (patch.name !== undefined) product.name = patch.name.trim();
    if (patch.item_type !== undefined) product.item_type = patch.item_type;
    if (patch.category !== undefined) product.category = patch.category;
    if (patch.width_cm !== undefined) product.width_cm = patch.width_cm;
    if (patch.raw_spec_label !== undefined) product.raw_spec_label = patch.raw_spec_label;
    if (patch.color_name !== undefined) product.color_name = patch.color_name;
    if (patch.color_hex !== undefined) product.color_hex = patch.color_hex;
    if (patch.description !== undefined) product.description = patch.description;
    if (patch.pack_spec !== undefined) product.pack_spec = patch.pack_spec.trim();
    if (patch.unit !== undefined) product.unit = patch.unit.trim();
    if (patch.conversion_factor !== undefined) {
      product.conversion_factor = Number(patch.conversion_factor);
    }
    if (patch.location_code !== undefined) {
      const nextLoc = patch.location_code?.trim() || "DEFAULT";
      if (nextLoc === "DEFAULT") {
        product.default_location_id = "00000000-0000-0000-0000-000000000201";
        product.location_code = "DEFAULT";
      } else {
        let existingLoc = this.locations.find(
          (l) => l.location_code.toLowerCase() === nextLoc.toLowerCase(),
        );
        if (!existingLoc) {
          existingLoc = {
            location_id: randomUUID(),
            warehouse_id: BINH_AN_WAREHOUSE_ID,
            location_code: nextLoc,
            location_type: "SKU_LOCATION",
            aisle: null,
            rack: null,
            bin: null,
            name: `Vị trí tem kho ${nextLoc}`,
            is_active: true,
          };
          this.locations.push(existingLoc);
        }
        product.default_location_id = existingLoc.location_id;
        product.location_code = existingLoc.location_code;
      }
    }
    if (patch.status !== undefined) product.status = patch.status;
    if (patch.min_stock_qty !== undefined) product.min_stock_qty = roundQty(patch.min_stock_qty);
    if (patch.default_cost !== undefined) product.default_cost = roundMoney(patch.default_cost);
    if (patch.sale_price !== undefined) product.sale_price = roundMoney(patch.sale_price);
    if (patch.on_hand_qty !== undefined) product.on_hand_qty = roundQty(patch.on_hand_qty);
    if (patch.attributes !== undefined) product.attributes = patch.attributes;
    if (patch.unit_conversions !== undefined) product.unit_conversions = patch.unit_conversions;

    product.version += 1;
    product.updated_at = new Date().toISOString();

    this.recordAudit({
      actor,
      action_type: "PRODUCT_UPDATED",
      entity_table: "products",
      entity_id: product.id,
      old_values: {
        sku_code: oldSnapshot.sku_code,
        name: oldSnapshot.name,
        pack_spec: oldSnapshot.pack_spec,
        unit: oldSnapshot.unit,
        conversion_factor: oldSnapshot.conversion_factor ?? 1,
        location_code: oldSnapshot.location_code,
        status: oldSnapshot.status,
        default_cost: oldSnapshot.default_cost,
        sale_price: oldSnapshot.sale_price,
      },
      new_values: {
        sku_code: product.sku_code,
        name: product.name,
        pack_spec: product.pack_spec,
        unit: product.unit,
        conversion_factor: product.conversion_factor ?? 1,
        location_code: product.location_code,
        status: product.status,
        default_cost: product.default_cost,
        sale_price: product.sale_price,
      },
    });

    this.cache.invalidateOnMutation({
      type: "product.updated",
      entityId: product.id,
      entityKey: `product:${product.id}`,
      prefixes: ["products", "nxt", "availability"],
      version: product.version,
      updated_at: product.updated_at,
    });

    return structuredClone(product);
  }

  public getProductTxCount(productId: string): number {
    let count = 0;
    for (const o of this.orders) {
      for (const it of o.items) {
        if (it.product_id === productId) count += 1;
      }
    }
    for (const d of this.documents) {
      for (const it of d.items) {
        if (it.product_id === productId) count += 1;
      }
    }
    for (const m of this.movements) {
      if (m.product_id === productId) count += 1;
    }
    for (const lot of this.disposalHoldLots) {
      if (lot.product_id === productId) count += 1;
    }
    const prod = this.products.find((p) => p.id === productId);
    if (prod && prod.reserved_qty > 0) {
      count += 1;
    }
    return count;
  }

  public productHasTransactions(productId: string): boolean {
    return this.getProductTxCount(productId) > 0;
  }

  /**
   * UT-SNAP-02 / FR-PROD: Delete Product Guard.
   * Allows hard delete ONLY if tx_count === 0 across orders, inbound/outbound,
   * reservations, disposal holds, and stock movements. Otherwise rejects with 409 Conflict.
   */
  public deleteProductGuard(actor: ActorContext, productId: string): { deleted: true; product_id: string } {
    this.assertPerm(actor, "products.delete_unused");
    const idx = this.products.findIndex((p) => p.id === productId || p.sku_code === productId);
    if (idx === -1) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy sản phẩm ${productId}.`, 404);
    }
    const prod = this.products[idx]!;
    if (this.getProductTxCount(prod.id) > 0) {
      throw new InventoryError(
        "PRODUCT_HAS_TRANSACTIONS",
        FR_PROD_DELETE_LOCKED_MESSAGE,
        409,
      );
    }

    this.products.splice(idx, 1);
    this.cache.invalidateOnMutation({
      type: "product.deleted",
      entityId: prod.id,
      entityKey: `product:${prod.id}`,
      prefixes: ["products", "nxt", "availability"],
      version: prod.version + 1,
      updated_at: new Date().toISOString(),
    });
    return { deleted: true, product_id: prod.id };
  }

  public archiveProduct(actor: ActorContext, productId: string, reason?: string): Product {
    this.assertPerm(actor, "products.manage_approve");
    const prod = this.products.find((p) => p.id === productId || p.sku_code === productId);
    if (!prod) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy sản phẩm ${productId}.`, 404);
    }
    prod.status = "ARCHIVED";
    prod.version += 1;
    prod.updated_at = new Date().toISOString();

    this.recordAudit({
      actor,
      action_type: "PRODUCT_ARCHIVED",
      entity_table: "products",
      entity_id: prod.id,
      old_values: { status: "ACTIVE" },
      new_values: { status: "ARCHIVED" },
      reason: reason ?? "Ngừng kinh doanh sản phẩm đã phát sinh giao dịch",
    });

    this.cache.invalidateOnMutation({
      type: "product.archived",
      entityId: prod.id,
      entityKey: `product:${prod.id}`,
      prefixes: ["products", "nxt", "availability"],
      version: prod.version,
      updated_at: prod.updated_at,
    });
    return structuredClone(prod);
  }

  // ---------------------------------------------------------------------------
  // 3. Orders, Immutable Snapshots (UT-SNAP-01), Provisional Slip & Refunds
  // ---------------------------------------------------------------------------
  private generateNextOrderNo(): string {
    const year = new Date().getFullYear();
    const existing = new Set(this.orders.map((o) => o.order_no));
    let seq = this.orders.length + 1;
    while (existing.has(`DH-${year}-${String(seq).padStart(3, "0")}`)) {
      seq += 1;
    }
    return `DH-${year}-${String(seq).padStart(3, "0")}`;
  }

  private generateNextOutboundNo(isDisposal: boolean): string {
    const year = new Date().getFullYear();
    const prefix = isDisposal ? "PXH" : "PX";
    const existing = new Set(this.documents.map((d) => d.document_no));
    let seq =
      this.documents.filter((d) => d.doc_type === "OUTBOUND" || d.doc_type === "DISPOSAL").length + 1;
    while (existing.has(`${prefix}-${year}-${String(seq).padStart(3, "0")}`)) {
      seq += 1;
    }
    return `${prefix}-${year}-${String(seq).padStart(3, "0")}`;
  }

  private findLinkedOutboundForOrder(order: OrderRecord): InventoryDocumentRecord | undefined {
    const matching = this.documents.filter(
      (d) =>
        (d.doc_type === "OUTBOUND" || d.doc_type === "DISPOSAL") &&
        (d.source_order_id === order.id || (d.ref_order_code && d.ref_order_code === order.order_no)),
    );
    return matching.find((d) => d.doc_status !== "CANCELLED") ?? matching[0];
  }

  private resolveUserDisplayName(userId: string | null | undefined): string | null {
    if (!userId) return null;
    if (userId === "sysadmin") return "Quản trị Hệ thống (sysadmin)";
    const user = this.users.find(
      (u) => u.id === userId || (u.auth_user_id && u.auth_user_id === userId),
    );
    return user?.full_name ?? user?.email ?? userId;
  }

  /**
   * Non-blocking post-commit in-app notification dispatcher (FR-NOTI).
   * Never throws so inventory ledger mutations are never blocked or rolled back.
   */
  private dispatchInAppNotificationSafe(params: {
    eventType: NotificationEventType;
    title: string;
    body: string;
    entityType?: NotificationEntityType | null;
    entityId?: string | null;
    directRecipientUserId?: string | null;
  }): number {
    try {
      const now = new Date().toISOString();
      let recipients: StaffUser[] = [];

      if (params.eventType === "USER_APPROVED" || params.directRecipientUserId) {
        if (!params.directRecipientUserId) return 0;
        const target = this.users.find(
          (u) => u.id === params.directRecipientUserId && u.status === "ACTIVE",
        );
        if (target) recipients = [target];
      } else {
        const enabledRoles = new Set<string>(this.notificationRoleMatrix[params.eventType] ?? []);
        if (enabledRoles.size === 0) return 0;
        recipients = this.users.filter(
          (u) => u.status === "ACTIVE" && u.role !== null && enabledRoles.has(String(u.role)),
        );
      }

      const inferredDemo =
        params.title.startsWith("[DEMO]") ||
        Boolean(params.entityId && params.entityId.startsWith("DEMO-")) ||
        Boolean(
          params.entityId &&
            (this.orders.some((o) => (o.id === params.entityId || o.order_no === params.entityId) && o.is_demo) ||
              this.documents.some(
                (d) => (d.id === params.entityId || d.document_no === params.entityId) && d.is_demo,
              ) ||
              this.disposalHoldLots.some((h) => h.id === params.entityId && h.is_demo)),
        );

      for (const r of recipients) {
        this.notifications.unshift({
          id: randomUUID(),
          recipient_user_id: r.id,
          event_type: params.eventType,
          title: params.title,
          body: params.body,
          entity_type: params.entityType ?? null,
          entity_id: params.entityId ?? null,
          is_read: false,
          read_at: null,
          created_at: now,
          is_demo: inferredDemo,
        });
      }
      return recipients.length;
    } catch {
      return 0;
    }
  }

  private enrichOrder(order: OrderRecord): OrderRecord {
    const linked = this.findLinkedOutboundForOrder(order);
    return {
      ...structuredClone(order),
      has_outbound: Boolean(linked) || order.has_outbound,
      linked_outbound_id: linked?.id ?? order.linked_outbound_id ?? null,
      linked_outbound_no: linked?.document_no ?? order.linked_outbound_no ?? null,
      created_by_name: this.resolveUserDisplayName(order.created_by),
      confirmed_by: order.confirmed_by ?? null,
      confirmed_by_name: this.resolveUserDisplayName(order.confirmed_by),
      confirmed_at: order.confirmed_at ?? null,
    };
  }

  private enrichOutboundDocument(doc: InventoryDocumentRecord): InventoryDocumentRecord {
    const linkedOrder = this.orders.find(
      (o) =>
        (doc.source_order_id && o.id === doc.source_order_id) ||
        (doc.ref_order_code && o.order_no === doc.ref_order_code),
    );
    const confirmedBy = doc.confirmed_by ?? (doc.doc_status === "CONFIRMED" ? doc.approved_by : null);
    return {
      ...structuredClone(doc),
      source_order_id: doc.source_order_id ?? linkedOrder?.id ?? null,
      source_order_code: doc.source_order_code ?? linkedOrder?.order_no ?? doc.ref_order_code ?? null,
      created_by_name: this.resolveUserDisplayName(doc.created_by),
      confirmed_by: confirmedBy ?? null,
      confirmed_by_name: this.resolveUserDisplayName(confirmedBy),
      items: doc.items.map((it) => {
        const prod = this.products.find((p) => p.id === it.product_id);
        return {
          ...structuredClone(it),
          supports_odd_lot_disposal: prod
            ? prod.supports_odd_lot_disposal
            : it.supports_odd_lot_disposal ?? false,
        };
      }),
    };
  }

  public getOrderLineAvailability(order: OrderRecord): OrderLineAvailability[] {
    return order.items.map((it) => {
      const prod = this.products.find((p) => p.id === it.product_id || p.sku_code === it.sku_code);
      const onHand = prod ? roundQty(prod.on_hand_qty) : 0;
      const reserved = prod ? roundQty(prod.reserved_qty) : 0;
      const rawAvailable = Math.max(0, roundQty(onHand - reserved));
      const itemType: ItemType = prod?.item_type ?? "FABRIC";
      return {
        product_id: it.product_id,
        sku_code: it.sku_code,
        item_type: itemType,
        unit: prod?.unit ?? it.unit,
        on_hand_qty: onHand,
        reserved_qty: reserved,
        available_qty: rawAvailable,
        sellable_floor_qty: calcFloorSellableQty(rawAvailable, itemType, this.sellableRoundingMode),
      };
    });
  }

  public listOrders(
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
  ): OrderRecord[] {
    this.assertPerm(actor, "orders.view");
    const q = (filter.q ?? "").trim().toLowerCase();
    const qDigits = q.replace(/\s+/g, "");

    return this.orders
      .filter((o) => {
        const matchQ =
          !q ||
          o.order_no.toLowerCase().includes(q) ||
          o.customer_name.toLowerCase().includes(q) ||
          o.customer_phone.replace(/\s+/g, "").includes(qDigits) ||
          o.items.some((it) => it.sku_code.toLowerCase().includes(q));
        return (
          matchQ &&
          (!filter.order_status || o.order_status === filter.order_status) &&
          (!filter.fulfillment_status || o.fulfillment_status === filter.fulfillment_status) &&
          (!filter.payment_status || o.payment_status === filter.payment_status) &&
          (!filter.from || o.order_date >= filter.from) &&
          (!filter.to || o.order_date <= filter.to)
        );
      })
      .map((o) => this.enrichOrder(o));
  }

  public getOrderById(actor: ActorContext, idOrNo: string): OrderRecord {
    this.assertPerm(actor, "orders.view");
    const ord = this.orders.find((o) => o.id === idOrNo || o.order_no === idOrNo);
    if (!ord) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${idOrNo}.`, 404);
    }
    return this.enrichOrder(ord);
  }

  /**
   * UT-SNAP-01 & FR-ORD-GIN Step 1:
   * Create order in DRAFT / UNFULFILLED / UNPAID without reserving stock or creating outbound slip,
   * freezing unit_price, pack_spec, and unit on order_items.
   */
  public createOrderSnapshot(actor: ActorContext, input: CreateOrderInput): OrderRecord {
    this.assertPerm(actor, "orders.create");

    const snapshotItems: OrderItemSnapshot[] = input.items.map((item) => {
      const prod = this.products.find(
        (p) =>
          (item.product_id && p.id === item.product_id) ||
          (item.sku_code && p.sku_code === item.sku_code),
      );
      if (!prod) {
        throw new InventoryError(
          "PRODUCT_NOT_FOUND",
          `Không tìm thấy sản phẩm ${item.product_id ?? item.sku_code ?? ""}.`,
          404,
        );
      }

      const qty = roundQty(item.qty);
      const unitPrice = roundMoney(item.unit_price ?? prod.sale_price);
      const packSpec = item.pack_spec?.trim() || prod.pack_spec;
      const unit = item.unit?.trim() || prod.unit;

      return {
        id: randomUUID(),
        product_id: prod.id,
        sku_code: prod.sku_code,
        product_name: prod.name,
        color_name: prod.color_name,
        pack_spec: packSpec,
        unit,
        sets_qty: item.sets_qty ?? 0,
        qty,
        unit_price: unitPrice,
        total_price: roundMoney(qty * unitPrice),
        note: item.note?.trim() || null,
      };
    });

    const totals = calcOrderTotals(
      snapshotItems,
      input.discount_pct ?? 0,
      input.vat_pct ?? 0,
      input.shipping_fee ?? 0,
    );

    const now = new Date().toISOString();
    const order: OrderRecord = {
      id: randomUUID(),
      order_no: input.order_no?.trim() || this.generateNextOrderNo(),
      order_date: input.order_date || now.slice(0, 10),
      delivery_date: null,
      payment_date: null,
      order_status: "DRAFT",
      fulfillment_status: "UNFULFILLED",
      payment_status: "UNPAID",
      customer_name: input.customer_name.trim(),
      customer_phone: input.customer_phone.trim(),
      customer_email: input.customer_email ?? null,
      delivery_address: input.delivery_address ?? "",
      pickup_address:
        input.pickup_address ?? "199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM",
      salesperson_name: input.salesperson_name ?? "NGUYỄN NGỌC ANH TUẤN",
      bank_account_info: input.bank_account_info ?? "5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng",
      payment_method: input.payment_method ?? "BANK_TRANSFER",
      discount_pct: totals.discountPct,
      vat_pct: totals.vatPct,
      shipping_fee: totals.shippingFee,
      subtotal_amount: totals.subtotal,
      discount_amount: totals.discountAmount,
      vat_amount: totals.vatAmount,
      total_amount: totals.total,
      cancel_reason: null,
      has_outbound: false,
      linked_outbound_id: null,
      linked_outbound_no: null,
      items: snapshotItems,
      created_by: actor.userId,
      confirmed_by: null,
      confirmed_at: null,
      version: 1,
      updated_at: now,
    };

    this.orders.unshift(order);
    this.cache.invalidateOnMutation({
      type: "order.created",
      entityId: order.id,
      entityKey: `order:${order.id}`,
      prefixes: ["orders", "nxt", "availability"],
      version: order.version,
      updated_at: order.updated_at,
    });
    this.dispatchInAppNotificationSafe({
      eventType: "ORDER_CREATED",
      title: `Đơn hàng mới ${order.order_no}`,
      body: `Khách hàng ${order.customer_name} • Tổng ${order.total_amount.toLocaleString("vi-VN")} đ (Người tạo: ${this.resolveUserDisplayName(actor.userId) ?? actor.userId}).`,
      entityType: "ORDER",
      entityId: order.order_no,
    });
    return this.enrichOrder(order);
  }

  /**
   * FR-ORD-GIN Step 2: Confirm Order (DRAFT -> CONFIRMED).
   * - Validates qty <= available_qty using FLOOR_METER rounding for each physical line item.
   * - Rejects with 409 Conflict listing exact shortage per SKU unless actor has override permission + mandatory reason.
   * - Atomically sets order_status = CONFIRMED, increments reserved_qty, and idempotently auto-creates
   *   exactly 1 Outbound Slip (reason = SALE, status = DRAFT) linked via source_order_id.
   */
  public async confirmOrder(
    orderId: string,
    actor: ActorContext,
    options: { allow_overdraft?: boolean; override_reason?: string | null } = {},
  ): Promise<ConfirmOrderResult> {
    const perms = this.getActorPermissions(actor);
    if (!hasPermission(perms, "orders.create") && !hasPermission(perms, "orders.cancel_approve")) {
      throw new InventoryError("FORBIDDEN", "Thiếu quyền xác nhận đơn hàng.", 403);
    }

    const order = this.orders.find((o) => o.id === orderId || o.order_no === orderId);
    if (!order) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${orderId}.`, 404);
    }

    const sortedProductIds = Array.from(new Set(order.items.map((i) => i.product_id))).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    return this.lockManager.withOrderedLocks(sortedProductIds, async () => {
      // Idempotency: if already CONFIRMED, return existing order + existing active SALE outbound slip without double-reserving
      if (order.order_status === "CONFIRMED") {
        const existingSlip = this.documents.find(
          (d) =>
            d.doc_type === "OUTBOUND" &&
            d.outbound_reason === "SALE" &&
            d.doc_status !== "CANCELLED" &&
            (d.source_order_id === order.id || d.ref_order_code === order.order_no),
        );
        if (existingSlip) {
          return {
            order: this.enrichOrder(order),
            outbound_slip: this.enrichOutboundDocument(existingSlip),
            idempotent_replay: true,
          };
        }
      }

      if (order.order_status !== "DRAFT" && order.order_status !== "NEW") {
        throw new InventoryError(
          "INVALID_ORDER_STATUS",
          `Không thể xác nhận đơn hàng ${order.order_no} đang ở trạng thái ${order.order_status}.`,
          409,
        );
      }

      // Aggregate required quantities per physical product_id
      const requiredByProduct = new Map<string, number>();
      for (const item of order.items) {
        const prod = this.products.find((p) => p.id === item.product_id);
        if (!prod) {
          throw new InventoryError("PRODUCT_NOT_FOUND", `Không tìm thấy sản phẩm ${item.sku_code}.`, 404);
        }
        if (prod.item_type === "SERVICE") continue;
        requiredByProduct.set(prod.id, roundQty((requiredByProduct.get(prod.id) ?? 0) + item.qty));
      }

      // Validate qty <= FLOOR_METER available_qty
      const shortages: string[] = [];
      for (const [productId, reqQty] of requiredByProduct.entries()) {
        const prod = this.products.find((p) => p.id === productId)!;
        const rawAvail = Math.max(0, roundQty(prod.on_hand_qty - prod.reserved_qty));
        const sellableAvail = calcFloorSellableQty(rawAvail, prod.item_type, this.sellableRoundingMode);
        if (reqQty > sellableAvail) {
          const lack = roundQty(reqQty - sellableAvail);
          shortages.push(
            `${prod.sku_code}: cần ${reqQty}${prod.unit}, khả dụng (${this.sellableRoundingMode}) ${sellableAvail}${prod.unit} (thiếu ${lack}${prod.unit})`,
          );
        }
      }

      const allowOverdraft = Boolean(options.allow_overdraft);
      if (shortages.length > 0) {
        if (!allowOverdraft) {
          throw new InventoryError(
            "INSUFFICIENT_STOCK",
            `Không đủ tồn khả dụng để xác nhận đơn ${order.order_no}: ${shortages.join("; ")}.`,
            409,
          );
        }
        const canOverride =
          hasPermission(perms, "orders.cancel_approve") ||
          hasPermission(perms, "outbound.confirm") ||
          hasPermission(perms, "users.manage");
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

      const now = new Date().toISOString();

      // 1. Increment reserved_qty atomically in product_id ASC order
      const sortedEntries = Array.from(requiredByProduct.entries()).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      for (const [productId, reqQty] of sortedEntries) {
        const prod = this.products.find((p) => p.id === productId)!;
        prod.reserved_qty = roundQty(prod.reserved_qty + reqQty);
        prod.version += 1;
        prod.updated_at = now;
        this.movements.push({
          id: randomUUID(),
          product_id: prod.id,
          sku_code: prod.sku_code,
          document_id: null,
          order_id: order.id,
          movement_type: "ORDER_CONFIRMED_RESERVE",
          bucket: "RESERVED",
          qty_delta: reqQty,
          unit_cost: prod.avg_cost_price,
          balance_after: prod.reserved_qty,
          created_by: actor.userId,
          created_at: now,
        });
      }

      // 2. Auto-create exactly 1 DRAFT Outbound Slip (reason = SALE) linked via source_order_id
      let outboundSlip = this.documents.find(
        (d) =>
          d.doc_type === "OUTBOUND" &&
          d.outbound_reason === "SALE" &&
          d.doc_status !== "CANCELLED" &&
          (d.source_order_id === order.id || d.ref_order_code === order.order_no),
      );
      if (!outboundSlip) {
        const docItems: DocumentItemRecord[] = order.items.map((it) => {
          const prod = this.products.find((p) => p.id === it.product_id);
          return {
            id: randomUUID(),
            product_id: it.product_id,
            sku_code: it.sku_code,
            product_name: it.product_name,
            color_name: it.color_name,
            pack_spec: it.pack_spec,
            unit: it.unit,
            qty: roundQty(it.qty),
            unit_cost: null,
            condition: "GOOD",
            supports_odd_lot_disposal: prod?.supports_odd_lot_disposal ?? false,
            note: it.note ?? null,
            is_demo: Boolean(order.is_demo || prod?.is_demo),
          };
        });
        outboundSlip = {
          id: randomUUID(),
          document_no: this.generateNextOutboundNo(false),
          doc_type: "OUTBOUND",
          doc_status: "DRAFT",
          outbound_reason: "SALE",
          doc_date: now.slice(0, 10),
          source_order_id: order.id,
          source_order_code: order.order_no,
          ref_order_code: order.order_no,
          supplier_code: null,
          supplier_name: null,
          external_doc_no: null,
          receiver_name: order.customer_name,
          pickup_address: order.pickup_address,
          is_disposal: false,
          is_leftover_return: false,
          allow_overdraft: false,
          override_reason: null,
          note: `Phiếu xuất bán tự động sinh từ đơn hàng ${order.order_no}`,
          items: docItems,
          created_by: actor.userId,
          approved_by: null,
          approved_at: null,
          version: 1,
          updated_at: now,
          is_demo: Boolean(order.is_demo),
        };
        this.documents.unshift(outboundSlip);
      }

      // 3. Transition Order -> CONFIRMED (FR-ORD-AUDIT: record confirmed_by & confirmed_at)
      const prevStatus = order.order_status;
      order.order_status = "CONFIRMED";
      order.confirmed_by = actor.userId;
      order.confirmed_at = now;
      order.has_outbound = true;
      order.linked_outbound_id = outboundSlip.id;
      order.linked_outbound_no = outboundSlip.document_no;
      order.version += 1;
      order.updated_at = now;

      this.recordAudit({
        actor,
        action_type: shortages.length > 0 && allowOverdraft ? "ORDER_CONFIRM_OVERDRAFT_APPROVED" : "ORDER_CONFIRMED",
        entity_table: "orders",
        entity_id: order.id,
        old_values: { order_status: prevStatus },
        new_values: {
          order_status: "CONFIRMED",
          outbound_slip_id: outboundSlip.id,
          outbound_slip_no: outboundSlip.document_no,
          overdraft_override: shortages.length > 0 && allowOverdraft,
          shortages: shortages.length > 0 ? shortages : undefined,
        },
        reason:
          shortages.length > 0 && allowOverdraft
            ? options.override_reason!.trim()
            : `Xác nhận đơn ${order.order_no} và tự động sinh phiếu xuất bán ${outboundSlip.document_no} (DRAFT)`,
      });

      this.cache.invalidateOnMutation({
        type: "order.confirmed",
        entityId: order.id,
        entityKey: `order:${order.id}`,
        prefixes: ["orders", "outbound", "products", "availability", "nxt"],
        version: order.version,
        updated_at: order.updated_at,
      });

      this.dispatchInAppNotificationSafe({
        eventType: "ORDER_CONFIRMED",
        title: `Đơn hàng ${order.order_no} đã xác nhận`,
        body: `Tự động tạo phiếu xuất bán ${outboundSlip.document_no} (DRAFT) cho KH ${order.customer_name}.`,
        entityType: "ORDER",
        entityId: order.order_no,
      });

      return {
        order: this.enrichOrder(order),
        outbound_slip: this.enrichOutboundDocument(outboundSlip),
        idempotent_replay: false,
      };
    });
  }

  /**
   * FR-ORD-GIN Pre-dispatch Cancellation Sync:
   * Cancelling an UNFULFILLED / NOT_SHIPPED order atomically releases reserved_qty (if CONFIRMED)
   * and transitions its linked DRAFT/NEW outbound slip to CANCELLED.
   */
  public async cancelOrder(
    orderId: string,
    actor: ActorContext,
    options: { reason?: string | null } = {},
  ): Promise<CancelOrderResult> {
    const perms = this.getActorPermissions(actor);
    const order = this.orders.find((o) => o.id === orderId || o.order_no === orderId);
    if (!order) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${orderId}.`, 404);
    }

    const sortedProductIds = Array.from(new Set(order.items.map((i) => i.product_id))).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    return this.lockManager.withOrderedLocks(sortedProductIds, async () => {
      if (order.order_status === "CANCELLED") {
        const linked = this.findLinkedOutboundForOrder(order);
        return {
          order: this.enrichOrder(order),
          cancelled_outbound_slip: linked ? this.enrichOutboundDocument(linked) : null,
          released_reserved: false,
          idempotent_replay: true,
        };
      }

      if (order.order_status === "DRAFT" || order.order_status === "NEW") {
        if (!hasPermission(perms, "orders.create") && !hasPermission(perms, "orders.cancel_approve")) {
          throw new InventoryError("FORBIDDEN", "Thiếu quyền hủy đơn hàng ở trạng thái Mới/Nháp.", 403);
        }
      } else if (!hasPermission(perms, "orders.cancel_approve")) {
        throw new InventoryError(
          "STATE_GUARD_VIOLATION",
          `Đơn hàng ${order.order_no} đã qua trạng thái Nháp (${order.order_status}) — yêu cầu quyền orders.cancel_approve để hủy.`,
          403,
        );
      }

      if (order.fulfillment_status !== "UNFULFILLED" && order.fulfillment_status !== "NOT_SHIPPED") {
        throw new InventoryError(
          "ORDER_ALREADY_DISPATCHED",
          `Đơn hàng ${order.order_no} đang ở trạng thái vận chuyển ${order.fulfillment_status} — không thể hủy theo luồng trước xuất kho.`,
          409,
        );
      }

      const now = new Date().toISOString();
      const prevStatus = order.order_status;
      let releasedReserved = false;

      // 1. Release reserved_qty if the order had been CONFIRMED
      if (prevStatus === "CONFIRMED") {
        const reservedByProduct = new Map<string, number>();
        for (const item of order.items) {
          const prod = this.products.find((p) => p.id === item.product_id);
          if (!prod || prod.item_type === "SERVICE") continue;
          reservedByProduct.set(prod.id, roundQty((reservedByProduct.get(prod.id) ?? 0) + item.qty));
        }
        const sortedEntries = Array.from(reservedByProduct.entries()).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        for (const [productId, relQty] of sortedEntries) {
          const prod = this.products.find((p) => p.id === productId)!;
          prod.reserved_qty = Math.max(0, roundQty(prod.reserved_qty - relQty));
          prod.version += 1;
          prod.updated_at = now;
          this.movements.push({
            id: randomUUID(),
            product_id: prod.id,
            sku_code: prod.sku_code,
            document_id: null,
            order_id: order.id,
            movement_type: "ORDER_CANCELLED_RELEASE",
            bucket: "RESERVED",
            qty_delta: -relQty,
            unit_cost: prod.avg_cost_price,
            balance_after: prod.reserved_qty,
            created_by: actor.userId,
            created_at: now,
          });
          releasedReserved = true;
        }
      }

      // 2. Transition linked DRAFT / NEW outbound slip to CANCELLED
      let cancelledSlip: InventoryDocumentRecord | null = null;
      for (const doc of this.documents) {
        const isLinked =
          doc.doc_type === "OUTBOUND" &&
          (doc.source_order_id === order.id || doc.ref_order_code === order.order_no);
        if (isLinked && (doc.doc_status === "DRAFT" || doc.doc_status === "NEW")) {
          doc.doc_status = "CANCELLED";
          doc.note = doc.note
            ? `${doc.note} | Tự động hủy do hủy đơn ${order.order_no}`
            : `Tự động hủy do hủy đơn ${order.order_no}`;
          doc.version += 1;
          doc.updated_at = now;
          cancelledSlip = doc;
        }
      }

      // 3. Cancel order
      order.order_status = "CANCELLED";
      order.cancel_reason = options.reason?.trim() || "Hủy đơn hàng trước khi xuất kho";
      order.version += 1;
      order.updated_at = now;

      this.recordAudit({
        actor,
        action_type: "ORDER_CANCELLED_PRE_DISPATCH",
        entity_table: "orders",
        entity_id: order.id,
        old_values: { order_status: prevStatus, fulfillment_status: order.fulfillment_status },
        new_values: {
          order_status: "CANCELLED",
          released_reserved: releasedReserved,
          cancelled_outbound_id: cancelledSlip?.id ?? null,
          cancelled_outbound_no: cancelledSlip?.document_no ?? null,
        },
        reason: order.cancel_reason,
      });

      this.cache.invalidateOnMutation({
        type: "order.cancelled",
        entityId: order.id,
        entityKey: `order:${order.id}`,
        prefixes: ["orders", "outbound", "products", "availability", "nxt"],
        version: order.version,
        updated_at: order.updated_at,
      });

      return {
        order: this.enrichOrder(order),
        cancelled_outbound_slip: cancelledSlip ? this.enrichOutboundDocument(cancelledSlip) : null,
        released_reserved: releasedReserved,
        idempotent_replay: false,
      };
    });
  }

  /**
   * FR-ORD-GIN Order Cloning:
   * Copies customer info, line items (SKU/color/unit/pack_spec/unit_price), expected qty, and item notes.
   * Strictly resets order_status = DRAFT, fulfillment_status = UNFULFILLED, payment_status = UNPAID,
   * fresh order_no & today's order_date, zero payment/refund/outbound links, and returns live real-time available_qty.
   */
  public cloneOrder(actor: ActorContext, sourceOrderId: string): CloneOrderResult {
    this.assertPerm(actor, "orders.create");
    const source = this.orders.find((o) => o.id === sourceOrderId || o.order_no === sourceOrderId);
    if (!source) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng nguồn ${sourceOrderId}.`, 404);
    }

    const cloned = this.createOrderSnapshot(actor, {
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

    this.recordAudit({
      actor,
      action_type: "ORDER_CLONED",
      entity_table: "orders",
      entity_id: cloned.id,
      new_values: {
        order_no: cloned.order_no,
        cloned_from_order_id: source.id,
        cloned_from_order_no: source.order_no,
      },
      reason: `Nhân bản đơn hàng ${source.order_no} -> ${cloned.order_no} (DRAFT)`,
    });

    return {
      order: cloned,
      source_order_id: source.id,
      source_order_no: source.order_no,
      line_availability: this.getOrderLineAvailability(cloned),
    };
  }

  public updateOrder(
    actor: ActorContext,
    orderId: string,
    patch: Partial<
      Pick<
        OrderRecord,
        | "customer_name"
        | "customer_phone"
        | "customer_email"
        | "delivery_address"
        | "salesperson_name"
        | "bank_account_info"
        | "payment_method"
        | "discount_pct"
        | "vat_pct"
        | "shipping_fee"
        | "order_status"
        | "fulfillment_status"
        | "payment_status"
        | "cancel_reason"
      >
    > & { items?: CreateOrderInput["items"] },
  ): OrderRecord {
    const perms = this.getActorPermissions(actor);
    const order = this.orders.find((o) => o.id === orderId || o.order_no === orderId);
    if (!order) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${orderId}.`, 404);
    }

    stateTransitionGuard({ kind: "order", status: order.order_status }, perms, "UPDATE");

    if (patch.customer_name !== undefined) order.customer_name = patch.customer_name.trim();
    if (patch.customer_phone !== undefined) order.customer_phone = patch.customer_phone.trim();
    if (patch.customer_email !== undefined) order.customer_email = patch.customer_email;
    if (patch.delivery_address !== undefined) order.delivery_address = patch.delivery_address;
    if (patch.salesperson_name !== undefined) order.salesperson_name = patch.salesperson_name;
    if (patch.bank_account_info !== undefined) order.bank_account_info = patch.bank_account_info;
    if (patch.payment_method !== undefined) order.payment_method = patch.payment_method;
    if (patch.discount_pct !== undefined) order.discount_pct = patch.discount_pct;
    if (patch.vat_pct !== undefined) order.vat_pct = patch.vat_pct;
    if (patch.shipping_fee !== undefined) order.shipping_fee = patch.shipping_fee;
    if (patch.order_status !== undefined) order.order_status = patch.order_status;
    if (patch.fulfillment_status !== undefined) order.fulfillment_status = patch.fulfillment_status;
    if (patch.payment_status !== undefined) order.payment_status = patch.payment_status;
    if (patch.cancel_reason !== undefined) order.cancel_reason = patch.cancel_reason;

    if (patch.items && patch.items.length > 0) {
      order.items = patch.items.map((item) => {
        const prod = this.products.find(
          (p) =>
            (item.product_id && p.id === item.product_id) ||
            (item.sku_code && p.sku_code === item.sku_code),
        );
        if (!prod) {
          throw new InventoryError(
            "PRODUCT_NOT_FOUND",
            `Không tìm thấy sản phẩm ${item.product_id ?? item.sku_code ?? ""}.`,
            404,
          );
        }
        const qty = roundQty(item.qty);
        const unitPrice = roundMoney(item.unit_price ?? prod.sale_price);
        return {
          id: randomUUID(),
          product_id: prod.id,
          sku_code: prod.sku_code,
          product_name: prod.name,
          color_name: prod.color_name,
          pack_spec: item.pack_spec?.trim() || prod.pack_spec,
          unit: item.unit?.trim() || prod.unit,
          sets_qty: item.sets_qty ?? 0,
          qty,
          unit_price: unitPrice,
          total_price: roundMoney(qty * unitPrice),
          note: item.note?.trim() || null,
        };
      });
    }

    if (
      patch.items !== undefined ||
      patch.discount_pct !== undefined ||
      patch.vat_pct !== undefined ||
      patch.shipping_fee !== undefined
    ) {
      const totals = calcOrderTotals(
        order.items,
        order.discount_pct,
        order.vat_pct,
        order.shipping_fee,
      );
      order.subtotal_amount = totals.subtotal;
      order.discount_amount = totals.discountAmount;
      order.vat_amount = totals.vatAmount;
      order.total_amount = totals.total;
    }

    order.version += 1;
    order.updated_at = new Date().toISOString();

    this.cache.invalidateOnMutation({
      type: order.order_status === "CANCELLED" ? "order.cancelled" : "order.updated",
      entityId: order.id,
      entityKey: `order:${order.id}`,
      prefixes: ["orders", "nxt", "availability"],
      version: order.version,
      updated_at: order.updated_at,
    });
    return this.enrichOrder(order);
  }

  public deleteOrder(actor: ActorContext, orderId: string): { deleted: true; order_id: string } {
    const perms = this.getActorPermissions(actor);
    const idx = this.orders.findIndex((o) => o.id === orderId || o.order_no === orderId);
    if (idx === -1) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${orderId}.`, 404);
    }
    const order = this.orders[idx]!;
    stateTransitionGuard({ kind: "order", status: order.order_status }, perms, "DELETE");

    this.orders.splice(idx, 1);
    this.cache.invalidateOnMutation({
      type: "order.deleted",
      entityId: order.id,
      entityKey: `order:${order.id}`,
      prefixes: ["orders", "nxt", "availability"],
      version: order.version + 1,
      updated_at: new Date().toISOString(),
    });
    return { deleted: true, order_id: order.id };
  }

  public getProvisionalSlip(actor: ActorContext, orderId: string): ProvisionalSlipPayload {
    this.assertPerm(actor, "orders.slip_export");
    const order = this.getOrderById(actor, orderId);
    const compactDate = order.order_date.replace(/-/g, "");
    return {
      company_name: "CÔNG TY TNHH SẢN XUẤT KINH DOANH XUẤT NHẬP KHẨU BÌNH AN",
      company_address: "199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM",
      company_hotline: "0913.118.135 - 0912.581.838 - 0916.249.696",
      file_base: `PTT_${compactDate}_${order.order_no}`,
      order,
    };
  }

  public executeRefund(
    actor: ActorContext,
    orderId: string,
    input: {
      amount: number;
      method: "BANK_TRANSFER" | "CASH";
      transaction_ref?: string | null;
      proof_url?: string | null;
      note?: string | null;
    },
  ): { refund: RefundRecord; order: OrderRecord } {
    const perms = this.assertPerm(actor, "orders.refund");
    const order = this.orders.find((o) => o.id === orderId || o.order_no === orderId);
    if (!order) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${orderId}.`, 404);
    }

    if (!canRefundOrder(order, perms)) {
      throw new InventoryError(
        "REFUND_NOT_ELIGIBLE",
        "Chỉ được phép hoàn tiền khi đơn hàng đồng thời ở trạng thái Đã hủy (CANCELLED) và Đã thanh toán (PAID).",
        400,
      );
    }

    const oldPay = order.payment_status;
    order.payment_status = "REFUNDED";
    order.version += 1;
    order.updated_at = new Date().toISOString();

    const refund: RefundRecord = {
      id: randomUUID(),
      order_id: order.id,
      order_no: order.order_no,
      amount: roundMoney(input.amount),
      method: input.method,
      transaction_ref: input.transaction_ref ?? null,
      proof_url: input.proof_url ?? null,
      note: input.note ?? null,
      refunded_by: actor.userId,
      refunded_at: order.updated_at,
    };
    this.refunds.push(refund);

    this.recordAudit({
      actor,
      action_type: "ORDER_REFUNDED",
      entity_table: "orders",
      entity_id: order.id,
      old_values: { payment_status: oldPay },
      new_values: { payment_status: "REFUNDED", refund_id: refund.id, amount: refund.amount },
      reason: input.note ?? "Hoàn tiền đơn hàng đã hủy",
    });

    this.cache.invalidateOnMutation({
      type: "order.refunded",
      entityId: order.id,
      entityKey: `order:${order.id}`,
      prefixes: ["orders"],
      version: order.version,
      updated_at: order.updated_at,
    });

    return { refund, order: structuredClone(order) };
  }

  // ---------------------------------------------------------------------------
  // 4. Inbound Receipts (100% supplier qty, leftover default_cost, UT-TX-01/02/03)
  // ---------------------------------------------------------------------------
  public listInboundReceipts(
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
  ): InventoryDocumentRecord[] {
    const perms = this.assertPerm(actor, "inbound.view");
    const canCost = hasPermission(perms, "nxt.view_cost");
    const q = (filter.q ?? "").trim().toLowerCase();

    return this.documents
      .filter((d) => d.doc_type === "INBOUND" || d.doc_type === "RETURN_IN")
      .filter((d) => {
        const matchQ =
          !q ||
          d.document_no.toLowerCase().includes(q) ||
          (d.supplier_code ?? "").toLowerCase().includes(q) ||
          (d.supplier_name ?? "").toLowerCase().includes(q) ||
          d.items.some((it) => it.sku_code.toLowerCase().includes(q));
        return (
          matchQ &&
          (!filter.status || d.doc_status === filter.status) &&
          (!filter.from || d.doc_date >= filter.from) &&
          (!filter.to || d.doc_date <= filter.to)
        );
      })
      .map((d) => this.maskDocumentCost(d, canCost));
  }

  public createInboundReceipt(
    actor: ActorContext,
    input: CreateInboundInput,
  ): InventoryDocumentRecord {
    const perms = this.assertPerm(actor, "inbound.create");
    const canCost = hasPermission(perms, "nxt.view_cost");
    const isLeftover = Boolean(input.is_leftover_return);
    const items: DocumentItemRecord[] = input.items.map((item) => {
      const prod = this.products.find(
        (p) =>
          (item.product_id && p.id === item.product_id) ||
          (item.sku_code && p.sku_code === item.sku_code),
      );
      if (!prod) {
        throw new InventoryError(
          "PRODUCT_NOT_FOUND",
          `Không tìm thấy sản phẩm ${item.product_id ?? item.sku_code ?? ""}.`,
          404,
        );
      }
      // Leftover fabric return ALWAYS uses SKU default_cost (UT-COST-02 / TC-IN-03)
      const effectiveCost = isLeftover
        ? calcLeftoverReturnCost(prod)
        : item.unit_cost !== undefined && item.unit_cost !== null
          ? roundMoney(item.unit_cost)
          : prod.default_cost;

      return {
        id: randomUUID(),
        product_id: prod.id,
        sku_code: prod.sku_code,
        product_name: prod.name,
        color_name: prod.color_name,
        pack_spec: prod.pack_spec,
        unit: prod.unit,
        // 100% supplier document qty (NEVER auto-deduct 3% at inbound)
        qty: roundQty(item.qty),
        unit_cost: effectiveCost,
        condition: item.condition ?? "GOOD",
        rolls: item.rolls,
        note: item.note ?? null,
      };
    });

    const sup = input.supplier_code
      ? this.suppliers.find((s) => s.code === input.supplier_code)
      : undefined;
    const inboundCount = this.documents.filter(
      (d) => d.doc_type === "INBOUND" || d.doc_type === "RETURN_IN",
    ).length;
    const now = new Date().toISOString();

    const doc: InventoryDocumentRecord = {
      id: randomUUID(),
      document_no:
        input.document_no?.trim() ||
        `${isLeftover ? "NL" : "PN"}-2026-${String(inboundCount + 1).padStart(3, "0")}`,
      doc_type: isLeftover ? "RETURN_IN" : "INBOUND",
      doc_status: "NEW",
      outbound_reason: null,
      doc_date: input.doc_date || now.slice(0, 10),
      ref_order_code: null,
      supplier_code: input.supplier_code ?? null,
      supplier_name: input.supplier_name ?? sup?.name ?? null,
      external_doc_no: input.external_doc_no ?? null,
      receiver_name: null,
      pickup_address: null,
      is_leftover_return: isLeftover,
      allow_overdraft: false,
      override_reason: null,
      note: input.note ?? null,
      items,
      created_by: actor.userId,
      approved_by: null,
      approved_at: null,
      version: 1,
      updated_at: now,
    };

    this.documents.unshift(doc);
    this.cache.invalidateOnMutation({
      type: "inbound.created",
      entityId: doc.id,
      entityKey: `doc:${doc.id}`,
      prefixes: ["inbound", "nxt"],
      version: doc.version,
      updated_at: doc.updated_at,
    });
    this.dispatchInAppNotificationSafe({
      eventType: "GRN_CREATED",
      title: `Phiếu nhập kho mới ${doc.document_no}`,
      body: `${doc.is_leftover_return ? "Vải dư nhập lại" : "Nhập NCC"} (${doc.items.length} dòng) — chờ xác nhận nhập kho.`,
      entityType: "INBOUND",
      entityId: doc.id,
    });
    return this.maskDocumentCost(doc, canCost);
  }

  public getInboundReceiptById(actor: ActorContext, receiptId: string): InventoryDocumentRecord {
    const perms = this.assertPerm(actor, "inbound.view");
    const doc = this.documents.find(
      (d) =>
        (d.id === receiptId || d.document_no === receiptId) &&
        (d.doc_type === "INBOUND" || d.doc_type === "RETURN_IN"),
    );
    if (!doc) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu nhập ${receiptId}.`, 404);
    }
    return this.maskDocumentCost(doc, hasPermission(perms, "nxt.view_cost"));
  }

  public updateInboundReceipt(
    actor: ActorContext,
    receiptId: string,
    patch: { note?: string | null; doc_date?: string; supplier_name?: string | null; qty?: number; unit_cost?: number },
  ): InventoryDocumentRecord {
    const perms = this.getActorPermissions(actor);
    const doc = this.documents.find(
      (d) =>
        (d.id === receiptId || d.document_no === receiptId) &&
        (d.doc_type === "INBOUND" || d.doc_type === "RETURN_IN"),
    );
    if (!doc) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu nhập ${receiptId}.`, 404);
    }

    assertGrnGinMutationGuard(
      { kind: "inbound", status: doc.doc_status, doc_date: doc.doc_date },
      perms,
      "UPDATE",
    );

    const oldSnapshot = {
      doc_date: doc.doc_date,
      note: doc.note,
      supplier_name: doc.supplier_name,
      qty: doc.items[0]?.qty,
      unit_cost: doc.items[0]?.unit_cost,
    };

    if (patch.note !== undefined) doc.note = patch.note;
    if (patch.doc_date !== undefined) doc.doc_date = patch.doc_date;
    if (patch.supplier_name !== undefined) doc.supplier_name = patch.supplier_name;
    if (doc.items[0]) {
      if (patch.qty !== undefined) doc.items[0].qty = roundQty(patch.qty);
      if (patch.unit_cost !== undefined) doc.items[0].unit_cost = roundMoney(patch.unit_cost);
    }

    doc.version += 1;
    doc.updated_at = new Date().toISOString();

    this.recordAudit({
      actor,
      action_type: "INBOUND_UPDATED",
      entity_table: "inventory_documents",
      entity_id: doc.id,
      old_values: oldSnapshot,
      new_values: {
        doc_date: doc.doc_date,
        note: doc.note,
        supplier_name: doc.supplier_name,
        qty: doc.items[0]?.qty,
        unit_cost: doc.items[0]?.unit_cost,
      },
      reason: `Cập nhật phiếu nhập ${doc.document_no} (${doc.doc_status})`,
    });

    this.cache.invalidateOnMutation({
      type: "inbound.updated",
      entityId: doc.id,
      entityKey: `doc:${doc.id}`,
      prefixes: ["inbound", "nxt"],
      version: doc.version,
      updated_at: doc.updated_at,
    });
    return this.maskDocumentCost(doc, hasPermission(perms, "nxt.view_cost"));
  }

  public deleteInboundReceipt(actor: ActorContext, receiptId: string): { deleted: true; document_id: string } {
    const perms = this.getActorPermissions(actor);
    const idx = this.documents.findIndex(
      (d) =>
        (d.id === receiptId || d.document_no === receiptId) &&
        (d.doc_type === "INBOUND" || d.doc_type === "RETURN_IN"),
    );
    if (idx === -1) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu nhập ${receiptId}.`, 404);
    }
    const doc = this.documents[idx]!;
    assertGrnGinMutationGuard(
      { kind: "inbound", status: doc.doc_status, doc_date: doc.doc_date },
      perms,
      "DELETE",
    );

    this.documents.splice(idx, 1);
    this.recordAudit({
      actor,
      action_type: "INBOUND_DELETED",
      entity_table: "inventory_documents",
      entity_id: doc.id,
      old_values: { document_no: doc.document_no, doc_status: doc.doc_status, doc_date: doc.doc_date },
      reason: `Xóa phiếu nhập ${doc.document_no} (${doc.doc_status})`,
    });
    this.cache.invalidateOnMutation({
      type: "inbound.deleted",
      entityId: doc.id,
      entityKey: `doc:${doc.id}`,
      prefixes: ["inbound", "nxt"],
      version: doc.version + 1,
      updated_at: new Date().toISOString(),
    });
    return { deleted: true, document_id: doc.id };
  }

  /**
   * UT-TX-01 & UT-TX-02: Confirm Inbound Receipt.
   * - Acquires product locks strictly in `product_id ASC` order (deadlock-free).
   * - Idempotent: calling twice on an already-CONFIRMED receipt posts stock & ledger exactly ONCE.
   * - Posts 100% of supplier quantity (no automatic 3% deduction) and updates Weighted Average Cost
   *   (or uses SKU default_cost for leftover fabric return).
   */
  public async confirmInboundReceipt(
    receiptId: string,
    actor: ActorContext,
  ): Promise<{
    document: InventoryDocumentRecord;
    idempotent_replay: boolean;
    locked_product_ids_asc: string[];
  }> {
    const perms = this.getActorPermissions(actor);
    stateTransitionGuard({ kind: "inbound", status: "NEW" }, perms, "CONFIRM");

    const doc = this.documents.find(
      (d) =>
        (d.id === receiptId || d.document_no === receiptId) &&
        (d.doc_type === "INBOUND" || d.doc_type === "RETURN_IN"),
    );
    if (!doc) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu nhập ${receiptId}.`, 404);
    }

    const sortedProductIds = Array.from(new Set(doc.items.map((i) => i.product_id))).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    return this.lockManager.withOrderedLocks(sortedProductIds, async () => {
      // Idempotency check INSIDE the lock so concurrent replays never double-post
      if (doc.doc_status === "CONFIRMED") {
        return {
          document: this.maskDocumentCost(doc, hasPermission(perms, "nxt.view_cost")),
          idempotent_replay: true,
          locked_product_ids_asc: sortedProductIds,
        };
      }
      if (doc.doc_status === "CANCELLED") {
        throw new InventoryError("INVALID_STATUS", "Không thể xác nhận phiếu đã hủy.", 400);
      }

      // Process items in sorted product_id ASC order
      const sortedItems = [...doc.items].sort((a, b) =>
        a.product_id < b.product_id ? -1 : a.product_id > b.product_id ? 1 : 0,
      );

      // Yield microtask to verify concurrency safety under parallel calls
      await Promise.resolve();

      const now = new Date().toISOString();
      for (const item of sortedItems) {
        const prod = this.products.find((p) => p.id === item.product_id);
        if (!prod) {
          throw new InventoryError("PRODUCT_NOT_FOUND", `Không tìm thấy SKU ${item.product_id}.`, 404);
        }

        const effectiveUnitCost =
          doc.doc_type === "RETURN_IN" || doc.is_leftover_return
            ? calcLeftoverReturnCost(prod)
            : item.unit_cost !== undefined && item.unit_cost !== null
              ? roundMoney(item.unit_cost)
              : prod.default_cost;

        if (item.condition === "DAMAGED") {
          prod.damaged_qty = roundQty(prod.damaged_qty + item.qty);
          prod.version += 1;
          prod.updated_at = now;
          this.movements.push({
            id: randomUUID(),
            product_id: prod.id,
            sku_code: prod.sku_code,
            document_id: doc.id,
            order_id: null,
            movement_type: doc.doc_type,
            bucket: "DAMAGED",
            qty_delta: item.qty,
            unit_cost: effectiveUnitCost,
            balance_after: prod.damaged_qty,
            created_by: actor.userId,
            created_at: now,
          });
        } else {
          const oldQty = prod.on_hand_qty;
          const oldCost = prod.avg_cost_price > 0 ? prod.avg_cost_price : prod.default_cost;
          const newAvgCost = calcWeightedAverageCost(oldQty, oldCost, item.qty, effectiveUnitCost);
          prod.on_hand_qty = roundQty(oldQty + item.qty);
          prod.avg_cost_price = newAvgCost;
          prod.version += 1;
          prod.updated_at = now;

          this.movements.push({
            id: randomUUID(),
            product_id: prod.id,
            sku_code: prod.sku_code,
            document_id: doc.id,
            order_id: null,
            movement_type: doc.doc_type,
            bucket: "ON_HAND",
            qty_delta: item.qty,
            unit_cost: effectiveUnitCost,
            balance_after: prod.on_hand_qty,
            created_by: actor.userId,
            created_at: now,
          });
        }
      }

      doc.doc_status = "CONFIRMED";
      doc.confirmed_by = actor.userId;
      doc.approved_by = actor.userId;
      doc.approved_at = now;
      doc.version += 1;
      doc.updated_at = now;

      this.cache.invalidateOnMutation({
        type: "inbound.confirmed",
        entityId: doc.id,
        entityKey: `doc:${doc.id}`,
        prefixes: ["inbound", "products", "nxt", "availability"],
        version: doc.version,
        updated_at: doc.updated_at,
      });

      return {
        document: this.maskDocumentCost(doc, hasPermission(perms, "nxt.view_cost")),
        idempotent_replay: false,
        locked_product_ids_asc: sortedProductIds,
      };
    });
  }

  /**
   * UT-TX-03: Retroactive Edit / Cancel Recalculation.
   * Immediately enqueues an asynchronous background job and returns without blocking the UI thread.
   */
  public recalculateFromRetroactiveEdit(
    effectiveDate: string,
    actor: ActorContext,
    options: { documentId?: string | null; reason?: string | null } = {},
  ): { job: RecalcJob; queuedAsync: true } {
    this.assertPerm(actor, "inbound.cancel_approve");

    const job: RecalcJob = {
      id: randomUUID(),
      trigger_document_id: options.documentId ?? null,
      effective_from_date: effectiveDate,
      status: "QUEUED",
      requested_by: actor.userId,
      reason: options.reason ?? `Tính lại NXT & giá vốn hồi tố từ ngày ${effectiveDate}`,
      created_at: new Date().toISOString(),
      completed_at: null,
    };

    this.recalcJobs.push(job);

    this.recordAudit({
      actor,
      action_type: "RETROACTIVE_RECALC_QUEUED",
      entity_table: "cost_recalc_jobs",
      entity_id: job.id,
      new_values: { effective_from_date: effectiveDate, trigger_document_id: job.trigger_document_id },
      reason: job.reason,
    });

    this.cache.invalidateOnMutation({
      type: "inbound.retroactive_recalc_queued",
      entityId: job.id,
      entityKey: `recalc_job:${job.id}`,
      prefixes: ["nxt"],
      version: 1,
      updated_at: job.created_at,
    });

    // Dispatch asynchronously so UI/HTTP handler never blocks on full NXT recalculation
    queueMicrotask(() => {
      void this.runBackgroundRecalcJob(job);
    });

    return { job: structuredClone(job), queuedAsync: true };
  }

  private async runBackgroundRecalcJob(job: RecalcJob): Promise<void> {
    job.status = "RUNNING";
    try {
      for (const hook of this.backgroundWorkerHooks) {
        await hook(job);
      }
      job.status = "COMPLETED";
      job.completed_at = new Date().toISOString();
    } catch {
      job.status = "FAILED";
      job.completed_at = new Date().toISOString();
    }
  }

  public listRecalcJobs(): RecalcJob[] {
    return this.recalcJobs.map((j) => structuredClone(j));
  }

  // ---------------------------------------------------------------------------
  // 5. Outbound Slips (Overdraft guard + Manager/Owner exception with reason)
  // ---------------------------------------------------------------------------
  public listOutboundSlips(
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
  ): InventoryDocumentRecord[] {
    this.assertPerm(actor, "outbound.view");
    const q = (filter.q ?? "").trim().toLowerCase();

    return this.documents
      .filter((d) => d.doc_type === "OUTBOUND" || d.doc_type === "DISPOSAL")
      .filter((d) => {
        const matchQ =
          !q ||
          d.document_no.toLowerCase().includes(q) ||
          (d.ref_order_code ?? "").toLowerCase().includes(q) ||
          (d.source_order_code ?? "").toLowerCase().includes(q) ||
          (d.receiver_name ?? "").toLowerCase().includes(q) ||
          d.items.some((it) => it.sku_code.toLowerCase().includes(q));
        return (
          matchQ &&
          (!filter.reason || d.outbound_reason === filter.reason) &&
          (!filter.status || d.doc_status === filter.status) &&
          (!filter.from || d.doc_date >= filter.from) &&
          (!filter.to || d.doc_date <= filter.to)
        );
      })
      .map((d) => this.enrichOutboundDocument(d));
  }

  public createOutboundSlip(
    actor: ActorContext,
    input: CreateOutboundInput,
  ): InventoryDocumentRecord {
    this.assertPerm(actor, "outbound.create");
    const items: DocumentItemRecord[] = input.items.map((item) => {
      const prod = this.products.find(
        (p) =>
          (item.product_id && p.id === item.product_id) ||
          (item.sku_code && p.sku_code === item.sku_code),
      );
      if (!prod) {
        throw new InventoryError(
          "PRODUCT_NOT_FOUND",
          `Không tìm thấy sản phẩm ${item.product_id ?? item.sku_code ?? ""}.`,
          404,
        );
      }
      return {
        id: randomUUID(),
        product_id: prod.id,
        sku_code: prod.sku_code,
        product_name: prod.name,
        color_name: prod.color_name,
        pack_spec: prod.pack_spec,
        unit: prod.unit,
        qty: roundQty(item.qty),
        unit_cost: null,
        condition: "GOOD",
        supports_odd_lot_disposal: prod.supports_odd_lot_disposal,
        note: item.note ?? null,
      };
    });

    const isDisposal = Boolean(input.is_disposal || input.outbound_reason === "DISPOSAL");
    const now = new Date().toISOString();

    const linkedOrder = input.ref_order_code
      ? this.orders.find((o) => o.order_no === input.ref_order_code)
      : undefined;

    const doc: InventoryDocumentRecord = {
      id: randomUUID(),
      document_no:
        input.document_no?.trim() ||
        this.generateNextOutboundNo(isDisposal),
      doc_type: "OUTBOUND",
      doc_status: "NEW",
      outbound_reason: isDisposal ? "DISPOSAL" : (input.outbound_reason ?? "SALE"),
      doc_date: input.doc_date || now.slice(0, 10),
      source_order_id: linkedOrder?.id ?? null,
      source_order_code: linkedOrder?.order_no ?? input.ref_order_code ?? null,
      ref_order_code: input.ref_order_code ?? null,
      supplier_code: null,
      supplier_name: null,
      external_doc_no: null,
      receiver_name: input.receiver_name.trim(),
      pickup_address:
        input.pickup_address ?? "Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM",
      is_disposal: isDisposal,
      is_leftover_return: false,
      allow_overdraft: false,
      override_reason: null,
      note: input.note ?? null,
      items,
      created_by: actor.userId,
      approved_by: null,
      approved_at: null,
      version: 1,
      updated_at: now,
    };

    if (doc.ref_order_code) {
      const linked = this.orders.find((o) => o.order_no === doc.ref_order_code);
      if (linked) {
        linked.has_outbound = true;
      }
    }

    this.documents.unshift(doc);
    this.cache.invalidateOnMutation({
      type: "outbound.created",
      entityId: doc.id,
      entityKey: `doc:${doc.id}`,
      prefixes: ["outbound", "orders", "nxt"],
      version: doc.version,
      updated_at: doc.updated_at,
    });
    this.dispatchInAppNotificationSafe({
      eventType: isDisposal ? "DISPOSAL_REQUESTED" : "GIN_CREATED",
      title: isDisposal
        ? `Đề xuất xuất hủy ${doc.document_no}`
        : `Phiếu xuất kho mới ${doc.document_no}`,
      body: `Người nhận: ${doc.receiver_name ?? "—"} • ${doc.items.length} dòng hàng — chờ xác nhận.`,
      entityType: isDisposal ? "DISPOSAL" : "OUTBOUND",
      entityId: doc.id,
    });
    return this.enrichOutboundDocument(doc);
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
    document: InventoryDocumentRecord;
    idempotent_replay: boolean;
    disposal_holds_created?: DisposalHoldLot[];
  }> {
    const perms = this.getActorPermissions(actor);
    stateTransitionGuard({ kind: "outbound", status: "NEW" }, perms, "CONFIRM");

    const doc = this.documents.find(
      (d) =>
        (d.id === slipId || d.document_no === slipId) &&
        (d.doc_type === "OUTBOUND" || d.doc_type === "DISPOSAL"),
    );
    if (!doc) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu xuất ${slipId}.`, 404);
    }

    const holdsInput = options.disposal_holds ?? [];
    const sortedProductIds = Array.from(
      new Set([...doc.items.map((i) => i.product_id), ...holdsInput.map((h) => h.product_id)]),
    ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    return this.lockManager.withOrderedLocks(sortedProductIds, async () => {
      if (doc.doc_status === "CONFIRMED") {
        return { document: this.enrichOutboundDocument(doc), idempotent_replay: true, disposal_holds_created: [] };
      }
      if (doc.doc_status === "CANCELLED") {
        throw new InventoryError(
          "INVALID_STATUS",
          `Không thể xác nhận phiếu xuất ${doc.document_no} đã bị hủy (CANCELLED).`,
          409,
        );
      }

      const allowOverdraft = Boolean(options.allow_overdraft);
      if (allowOverdraft) {
        if (actor.role !== "OWNER" && actor.role !== "ADMIN" && actor.role !== "WAREHOUSE_MANAGER" && !actor.isSysAdmin) {
          throw new InventoryError(
            "FORBIDDEN_OVERDRAFT",
            "Chỉ Quản lý kho, Quản trị viên hoặc Chủ doanh nghiệp mới được duyệt xuất vượt tồn.",
            403,
          );
        }
        if (!options.override_reason || !options.override_reason.trim()) {
          throw new InventoryError(
            "OVERRIDE_REASON_REQUIRED",
            "Bắt buộc nhập lý do khi duyệt xuất vượt tồn.",
            400,
          );
        }
      }

      // Pre-validate holds: STRICTLY block products with supports_odd_lot_disposal = false
      for (const hold of holdsInput) {
        const prod = this.products.find((p) => p.id === hold.product_id || p.sku_code === hold.product_id);
        if (!prod) {
          throw new InventoryError("PRODUCT_NOT_FOUND", `Không tìm thấy SKU ${hold.product_id}.`, 404);
        }
        if (!prod.supports_odd_lot_disposal) {
          throw new InventoryError(
            "DISPOSAL_HOLD_NOT_SUPPORTED",
            `Sản phẩm ${prod.sku_code} (${prod.item_type}) không hỗ trợ đưa khúc dư vào khu chờ hủy (supports_odd_lot_disposal = false).`,
            400,
          );
        }
        if (!Number.isFinite(hold.qty) || hold.qty <= 0) {
          throw new InventoryError("VALIDATION_ERROR", "Số mét khúc dư đưa vào khu chờ hủy phải > 0.", 400);
        }
      }

      // Pre-validate stock for all items + holds before mutating
      const requiredOnHand = new Map<string, number>();
      const requiredDamaged = new Map<string, number>();
      for (const item of doc.items) {
        if (doc.is_disposal && item.condition === "DAMAGED") {
          requiredDamaged.set(item.product_id, roundQty((requiredDamaged.get(item.product_id) ?? 0) + item.qty));
        } else {
          requiredOnHand.set(item.product_id, roundQty((requiredOnHand.get(item.product_id) ?? 0) + item.qty));
        }
      }
      for (const hold of holdsInput) {
        const prod = this.products.find((p) => p.id === hold.product_id || p.sku_code === hold.product_id)!;
        requiredOnHand.set(prod.id, roundQty((requiredOnHand.get(prod.id) ?? 0) + roundQty(hold.qty)));
      }

      for (const [pid, reqQty] of requiredOnHand.entries()) {
        const prod = this.products.find((p) => p.id === pid);
        if (!prod) {
          throw new InventoryError("PRODUCT_NOT_FOUND", `Không tìm thấy SKU ${pid}.`, 404);
        }
        if (prod.on_hand_qty < reqQty && !allowOverdraft) {
          throw new InventoryError(
            "INSUFFICIENT_STOCK",
            `SKU ${prod.sku_code} không đủ tồn kho (Hiện có: ${prod.on_hand_qty}, Yêu cầu: ${reqQty}).`,
            409,
          );
        }
      }
      for (const [pid, reqDamaged] of requiredDamaged.entries()) {
        const prod = this.products.find((p) => p.id === pid);
        if (!prod) {
          throw new InventoryError("PRODUCT_NOT_FOUND", `Không tìm thấy SKU ${pid}.`, 404);
        }
        if (prod.damaged_qty < reqDamaged && !allowOverdraft) {
          throw new InventoryError(
            "INSUFFICIENT_STOCK",
            `SKU ${prod.sku_code} không đủ tồn khu chờ hủy (Hiện có: ${prod.damaged_qty}, Yêu cầu hủy: ${reqDamaged}).`,
            409,
          );
        }
      }

      const now = new Date().toISOString();
      for (const item of doc.items) {
        const prod = this.products.find((p) => p.id === item.product_id)!;
        if (doc.is_disposal && item.condition === "DAMAGED") {
          prod.damaged_qty = Math.max(0, roundQty(prod.damaged_qty - item.qty));
          prod.version += 1;
          prod.updated_at = now;
          this.movements.push({
            id: randomUUID(),
            product_id: prod.id,
            sku_code: prod.sku_code,
            document_id: doc.id,
            order_id: null,
            movement_type: "DISPOSAL_HOLD_CONFIRMED",
            bucket: "DAMAGED",
            qty_delta: -item.qty,
            unit_cost: item.unit_cost ?? prod.avg_cost_price,
            balance_after: prod.damaged_qty,
            created_by: actor.userId,
            created_at: now,
          });
        } else {
          prod.on_hand_qty = Math.max(0, roundQty(prod.on_hand_qty - item.qty));
          if (doc.outbound_reason === "SALE") {
            prod.reserved_qty = Math.max(0, roundQty(prod.reserved_qty - item.qty));
          }
          prod.version += 1;
          prod.updated_at = now;

          this.movements.push({
            id: randomUUID(),
            product_id: prod.id,
            sku_code: prod.sku_code,
            document_id: doc.id,
            order_id: null,
            movement_type: `OUTBOUND_${doc.outbound_reason ?? "SALE"}`,
            bucket: "ON_HAND",
            qty_delta: -item.qty,
            unit_cost: prod.avg_cost_price,
            balance_after: prod.on_hand_qty,
            created_by: actor.userId,
            created_at: now,
          });
        }
      }

      // Mark linked disposal hold lots DISPOSED when confirming batch disposal slip
      if (doc.is_disposal) {
        for (const lot of this.disposalHoldLots) {
          if (lot.disposal_document_id === doc.id && lot.status === "IN_DISPOSAL_SLIP") {
            lot.status = "DISPOSED";
          }
        }
      }

      // Process opt-in DISPOSAL_HOLD remnants (ONLY when opted in; zero impact when holdsInput is empty)
      const createdHolds: DisposalHoldLot[] = [];
      const yymmdd = now.slice(2, 10).replace(/-/g, "");
      for (const hold of holdsInput) {
        const prod = this.products.find((p) => p.id === hold.product_id || p.sku_code === hold.product_id)!;
        const holdQty = roundQty(hold.qty);
        prod.on_hand_qty = Math.max(0, roundQty(prod.on_hand_qty - holdQty));
        prod.damaged_qty = roundQty(prod.damaged_qty + holdQty);
        prod.version += 1;
        prod.updated_at = now;

        const effCost = roundMoney(prod.avg_cost_price > 0 ? prod.avg_cost_price : prod.default_cost);
        this.movements.push(
          {
            id: randomUUID(),
            product_id: prod.id,
            sku_code: prod.sku_code,
            document_id: doc.id,
            order_id: null,
            movement_type: "OUTBOUND_DISPOSAL_HOLD",
            bucket: "ON_HAND",
            qty_delta: -holdQty,
            unit_cost: effCost,
            balance_after: prod.on_hand_qty,
            created_by: actor.userId,
            created_at: now,
          },
          {
            id: randomUUID(),
            product_id: prod.id,
            sku_code: prod.sku_code,
            document_id: doc.id,
            order_id: null,
            movement_type: "DISPOSAL_HOLD_IN",
            bucket: "DAMAGED",
            qty_delta: holdQty,
            unit_cost: effCost,
            balance_after: prod.damaged_qty,
            created_by: actor.userId,
            created_at: now,
          },
        );

        const seq = this.disposalHoldLots.length + 1;
        const labelCode = hold.label_code?.trim() || `HUY-${yymmdd}-${String(seq).padStart(3, "0")}`;
        const lot: DisposalHoldLot = {
          id: randomUUID(),
          label_code: labelCode,
          source_outbound_id: doc.id,
          source_outbound_no: doc.document_no,
          product_id: prod.id,
          sku_code: prod.sku_code,
          width_cm: prod.width_cm,
          product_name: prod.name,
          color_hex: prod.color_hex,
          unit: prod.unit,
          location_code: prod.location_code ?? "DEFAULT",
          qty: holdQty,
          reason: hold.reason ?? "SHORT_END_LT_1M",
          photo_url: hold.photo_url?.trim() || null,
          note: hold.note?.trim() || null,
          status: "PENDING_DISPOSAL",
          disposal_document_id: null,
          disposal_document_no: null,
          created_at: now,
          unit_cost: effCost,
          hold_value: roundMoney(holdQty * effCost),
        };
        this.disposalHoldLots.unshift(lot);
        createdHolds.push(structuredClone(lot));

        this.recordAudit({
          actor,
          action_type: "DISPOSAL_HOLD_CREATED",
          entity_table: "disposal_hold_lots",
          entity_id: lot.id,
          new_values: {
            label_code: lot.label_code,
            source_outbound_no: doc.document_no,
            product_id: prod.id,
            qty: holdQty,
            reason: lot.reason,
          },
          reason: lot.note ?? `Đưa khúc dư vào khu chờ hủy từ phiếu xuất ${doc.document_no}`,
        });
      }

      doc.doc_status = "CONFIRMED";
      doc.allow_overdraft = allowOverdraft;
      doc.override_reason = options.override_reason?.trim() || null;
      doc.confirmed_by = actor.userId;
      doc.approved_by = actor.userId;
      doc.approved_at = now;
      doc.version += 1;
      doc.updated_at = now;

      // FR-ORD-GIN Step 3: Atomically sync linked Order fulfillment_status -> DISPATCHED
      if (doc.outbound_reason === "SALE") {
        const linkedOrder = this.orders.find(
          (o) =>
            (doc.source_order_id && o.id === doc.source_order_id) ||
            (doc.ref_order_code && o.order_no === doc.ref_order_code),
        );
        if (linkedOrder && linkedOrder.order_status !== "CANCELLED") {
          doc.source_order_id = linkedOrder.id;
          doc.source_order_code = linkedOrder.order_no;
          linkedOrder.fulfillment_status = "DISPATCHED";
          linkedOrder.delivery_date = linkedOrder.delivery_date ?? now.slice(0, 10);
          linkedOrder.has_outbound = true;
          linkedOrder.linked_outbound_id = doc.id;
          linkedOrder.linked_outbound_no = doc.document_no;
          linkedOrder.version += 1;
          linkedOrder.updated_at = now;
        }
      }

      if (allowOverdraft) {
        this.recordAudit({
          actor,
          action_type: "OUTBOUND_OVERDRAFT_APPROVED",
          entity_table: "inventory_documents",
          entity_id: doc.id,
          new_values: { document_no: doc.document_no, allow_overdraft: true },
          reason: doc.override_reason,
        });
      }

      this.cache.invalidateOnMutation({
        type: "outbound.confirmed",
        entityId: doc.id,
        entityKey: `doc:${doc.id}`,
        prefixes: ["outbound", "orders", "products", "nxt", "availability", "disposals"],
        version: doc.version,
        updated_at: doc.updated_at,
      });

      const canCost = hasPermission(perms, "nxt.view_cost");
      return {
        document: this.enrichOutboundDocument(doc),
        idempotent_replay: false,
        disposal_holds_created: createdHolds.map((h) => {
          if (canCost) return h;
          const { unit_cost: _uc, hold_value: _hv, ...masked } = h;
          return masked;
        }),
      };
    });
  }

  public getOutboundSlipById(actor: ActorContext, slipId: string): InventoryDocumentRecord {
    const perms = this.assertPerm(actor, "outbound.view");
    const doc = this.documents.find(
      (d) =>
        (d.id === slipId || d.document_no === slipId) &&
        (d.doc_type === "OUTBOUND" || d.doc_type === "DISPOSAL" || d.doc_type === "DISPOSAL_REQ"),
    );
    if (!doc) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu xuất ${slipId}.`, 404);
    }
    return this.maskDocumentCost(this.enrichOutboundDocument(doc), hasPermission(perms, "nxt.view_cost"));
  }

  public updateOutboundSlip(
    actor: ActorContext,
    slipId: string,
    patch: {
      doc_date?: string;
      receiver_name?: string;
      ref_order_code?: string | null;
      note?: string | null;
      qty?: number;
    },
  ): InventoryDocumentRecord {
    const perms = this.getActorPermissions(actor);
    const doc = this.documents.find(
      (d) =>
        (d.id === slipId || d.document_no === slipId) &&
        (d.doc_type === "OUTBOUND" || d.doc_type === "DISPOSAL" || d.doc_type === "DISPOSAL_REQ"),
    );
    if (!doc) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu xuất ${slipId}.`, 404);
    }

    assertGrnGinMutationGuard(
      { kind: "outbound", status: doc.doc_status, doc_date: doc.doc_date },
      perms,
      "UPDATE",
    );

    const oldSnapshot = {
      doc_date: doc.doc_date,
      receiver_name: doc.receiver_name,
      ref_order_code: doc.ref_order_code,
      note: doc.note,
      qty: doc.items[0]?.qty,
    };

    if (patch.doc_date !== undefined) doc.doc_date = patch.doc_date;
    if (patch.receiver_name !== undefined) doc.receiver_name = patch.receiver_name.trim();
    if (patch.ref_order_code !== undefined) doc.ref_order_code = patch.ref_order_code;
    if (patch.note !== undefined) doc.note = patch.note;
    if (doc.items[0] && patch.qty !== undefined) {
      doc.items[0].qty = roundQty(patch.qty);
    }

    doc.version += 1;
    doc.updated_at = new Date().toISOString();

    this.recordAudit({
      actor,
      action_type: "OUTBOUND_UPDATED",
      entity_table: "inventory_documents",
      entity_id: doc.id,
      old_values: oldSnapshot,
      new_values: {
        doc_date: doc.doc_date,
        receiver_name: doc.receiver_name,
        ref_order_code: doc.ref_order_code,
        note: doc.note,
        qty: doc.items[0]?.qty,
      },
      reason: `Cập nhật phiếu xuất ${doc.document_no} (${doc.doc_status})`,
    });

    this.cache.invalidateOnMutation({
      type: "outbound.updated",
      entityId: doc.id,
      entityKey: `doc:${doc.id}`,
      prefixes: ["outbound", "nxt"],
      version: doc.version,
      updated_at: doc.updated_at,
    });
    return this.maskDocumentCost(doc, hasPermission(perms, "nxt.view_cost"));
  }

  public deleteOutboundSlip(actor: ActorContext, slipId: string): { deleted: true; document_id: string } {
    const perms = this.getActorPermissions(actor);
    const idx = this.documents.findIndex(
      (d) =>
        (d.id === slipId || d.document_no === slipId) &&
        (d.doc_type === "OUTBOUND" || d.doc_type === "DISPOSAL" || d.doc_type === "DISPOSAL_REQ"),
    );
    if (idx === -1) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy phiếu xuất ${slipId}.`, 404);
    }
    const doc = this.documents[idx]!;
    assertGrnGinMutationGuard(
      { kind: "outbound", status: doc.doc_status, doc_date: doc.doc_date },
      perms,
      "DELETE",
    );

    this.documents.splice(idx, 1);
    this.recordAudit({
      actor,
      action_type: "OUTBOUND_DELETED",
      entity_table: "inventory_documents",
      entity_id: doc.id,
      old_values: { document_no: doc.document_no, doc_status: doc.doc_status, doc_date: doc.doc_date },
      reason: `Xóa phiếu xuất ${doc.document_no} (${doc.doc_status})`,
    });
    this.cache.invalidateOnMutation({
      type: "outbound.deleted",
      entityId: doc.id,
      entityKey: `doc:${doc.id}`,
      prefixes: ["outbound", "nxt"],
      version: doc.version + 1,
      updated_at: new Date().toISOString(),
    });
    return { deleted: true, document_id: doc.id };
  }

  // ---------------------------------------------------------------------------
  // 5B. FLOOR_METER Odd-Lot (< 1m) Disposal Suggestions & 2-Step Disposal Slip
  // ---------------------------------------------------------------------------
  public getOddLotDisposalOverview(actor: ActorContext): OddLotDisposalOverview {
    const perms = this.getActorPermissions(actor);
    if (!hasPermission(perms, "outbound.view") && !hasPermission(perms, "products.view")) {
      throw new InventoryError("FORBIDDEN", "Không có quyền xem đề xuất xuất hủy vải lẻ.", 403);
    }
    const canCost = hasPermission(perms, "nxt.view_cost");

    const disposalDocs = this.documents.filter(
      (d) => Boolean(d.is_disposal) || d.outbound_reason === "DISPOSAL" || d.doc_type === "DISPOSAL",
    );
    const pendingProductIds = new Set(
      disposalDocs
        .filter((d) => d.doc_status === "NEW" || d.doc_status === "PENDING")
        .flatMap((d) => d.items.map((it) => it.product_id)),
    );

    const suggestions: OddLotDisposalSuggestion[] = [];
    for (const p of this.products) {
      if (p.status !== "ACTIVE" || p.item_type !== "FABRIC") continue;
      const oddLot = calcOddLotRemainder(p.on_hand_qty, p.item_type);
      if (oddLot <= 0) continue;
      const effCost = roundMoney(p.avg_cost_price > 0 ? p.avg_cost_price : p.default_cost);
      const availRaw = Math.max(0, roundQty(p.on_hand_qty - p.reserved_qty));
      suggestions.push({
        product_id: p.id,
        sku_code: p.sku_code,
        width_cm: p.width_cm,
        product_name: p.name,
        color_hex: p.color_hex,
        pack_spec: p.pack_spec,
        unit: p.unit,
        location_code: p.location_code,
        on_hand_qty: p.on_hand_qty,
        reserved_qty: p.reserved_qty,
        sellable_floor_qty: calcFloorSellableQty(availRaw, p.item_type, this.sellableRoundingMode),
        odd_lot_qty: oddLot,
        ...(canCost
          ? {
              unit_cost: effCost,
              estimated_disposal_value: roundMoney(oddLot * effCost),
            }
          : {}),
        has_pending_disposal_slip: pendingProductIds.has(p.id),
      });
    }

    const confirmedDisposals = disposalDocs.filter((d) => d.doc_status === "CONFIRMED");
    const pendingDisposals = disposalDocs.filter((d) => d.doc_status === "NEW" || d.doc_status === "PENDING");
    let totalDisposedQty = 0;
    let totalDisposedVal = 0;
    for (const d of confirmedDisposals) {
      for (const it of d.items) {
        totalDisposedQty = roundQty(totalDisposedQty + it.qty);
        const prod = this.products.find((p) => p.id === it.product_id);
        const cost =
          typeof it.unit_cost === "number"
            ? it.unit_cost
            : prod
              ? prod.avg_cost_price || prod.default_cost
              : 0;
        totalDisposedVal += roundMoney(it.qty * cost);
      }
    }

    return {
      rounding_mode: this.sellableRoundingMode,
      suggestions,
      summary: {
        rounding_mode: this.sellableRoundingMode,
        confirmed_slip_count: confirmedDisposals.length,
        pending_slip_count: pendingDisposals.length,
        total_disposed_qty: totalDisposedQty,
        ...(canCost ? { total_disposed_value: roundMoney(totalDisposedVal) } : {}),
      },
    };
  }

  public createOddLotDisposalSlip(
    actor: ActorContext,
    input: { product_id: string; qty?: number; receiver_name?: string; note?: string | null },
  ): InventoryDocumentRecord {
    this.assertPerm(actor, "outbound.create");
    const prod = this.products.find((p) => p.id === input.product_id || p.sku_code === input.product_id);
    if (!prod) {
      throw new InventoryError("PRODUCT_NOT_FOUND", `Không tìm thấy sản phẩm ${input.product_id}.`, 404);
    }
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
      items: [{ product_id: prod.id, qty, note: `Vải lẻ < 1m (Bước 1/2 chờ xác nhận hủy)` }],
    });
  }

  // ---------------------------------------------------------------------------
  // 5C. Khu chờ hủy (DISPOSAL_HOLD) Report & Batch 2-Step Approval
  // ---------------------------------------------------------------------------
  public getDisposalHoldReport(
    actor: ActorContext,
    filter: { from?: string; to?: string; status?: string } = {},
  ): DisposalHoldReport {
    const perms = this.getActorPermissions(actor);
    if (!hasPermission(perms, "outbound.view") && !hasPermission(perms, "products.view")) {
      throw new InventoryError("FORBIDDEN", "Không có quyền xem danh sách khu chờ hủy.", 403);
    }
    const canCost = hasPermission(perms, "nxt.view_cost");
    const inDateRange = this.disposalHoldLots.filter((h) => {
      const dateStr = h.created_at.slice(0, 10);
      if (filter.from && dateStr < filter.from) return false;
      if (filter.to && dateStr > filter.to) return false;
      return true;
    });
    const filtered = inDateRange.filter((h) => !filter.status || h.status === filter.status);

    let pendingCount = 0;
    let pendingQty = 0;
    let pendingVal = 0;
    let inSlipCount = 0;
    let inSlipQty = 0;
    let inSlipVal = 0;
    let disposedCount = 0;
    let disposedQty = 0;
    let disposedVal = 0;

    for (const h of inDateRange) {
      const val = h.hold_value ?? roundMoney(h.qty * (h.unit_cost ?? 0));
      if (h.status === "PENDING_DISPOSAL") {
        pendingCount += 1;
        pendingQty = roundQty(pendingQty + h.qty);
        pendingVal += val;
      } else if (h.status === "IN_DISPOSAL_SLIP") {
        inSlipCount += 1;
        inSlipQty = roundQty(inSlipQty + h.qty);
        inSlipVal += val;
      } else if (h.status === "DISPOSED") {
        disposedCount += 1;
        disposedQty = roundQty(disposedQty + h.qty);
        disposedVal += val;
      }
    }

    return {
      items: filtered.map((h) => {
        const clone = structuredClone(h);
        if (!canCost) {
          delete clone.unit_cost;
          delete clone.hold_value;
        }
        return clone;
      }),
      summary: {
        pending_hold_count: pendingCount,
        pending_hold_qty: pendingQty,
        ...(canCost ? { pending_hold_value: roundMoney(pendingVal) } : {}),
        in_slip_count: inSlipCount,
        in_slip_qty: inSlipQty,
        ...(canCost ? { in_slip_value: roundMoney(inSlipVal) } : {}),
        disposed_count: disposedCount,
        disposed_qty: disposedQty,
        ...(canCost ? { disposed_value: roundMoney(disposedVal) } : {}),
      },
    };
  }

  public createBatchDisposalSlipFromHolds(
    actor: ActorContext,
    input: { hold_ids: string[]; receiver_name?: string; note?: string | null },
  ): { document: InventoryDocumentRecord; lot_count: number } {
    const perms = this.getActorPermissions(actor);
    const canCreateBatch =
      hasPermission(perms, "outbound.create") ||
      (hasPermission(perms, "outbound.view") && hasPermission(perms, "nxt.view_cost"));
    if (!canCreateBatch) {
      throw new InventoryError(
        "FORBIDDEN",
        "Chỉ Quản lý kho hoặc Kế toán kho mới được gộp duyệt phiếu xuất hủy từ khu chờ hủy.",
        403,
      );
    }

    const eligible = this.disposalHoldLots.filter(
      (h) => input.hold_ids.includes(h.id) && h.status === "PENDING_DISPOSAL",
    );
    if (eligible.length === 0) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "Không có khúc chờ hủy hợp lệ (PENDING_DISPOSAL) để gộp phiếu xuất hủy.",
        400,
      );
    }

    // Aggregate by product_id
    const byProd = new Map<string, { qty: number; totalCost: number; labels: string[] }>();
    for (const h of eligible) {
      const cur = byProd.get(h.product_id) ?? { qty: 0, totalCost: 0, labels: [] };
      cur.qty = roundQty(cur.qty + h.qty);
      cur.totalCost += h.hold_value ?? roundMoney(h.qty * (h.unit_cost ?? 0));
      cur.labels.push(h.label_code);
      byProd.set(h.product_id, cur);
    }

    const now = new Date().toISOString();
    const outCount = this.documents.filter((d) => d.is_disposal || d.outbound_reason === "DISPOSAL").length;
    const docId = randomUUID();
    const docNo = `PXH-${now.slice(0, 10).replace(/-/g, "")}-${String(outCount + 1).padStart(3, "0")}`;
    const allLabels = eligible.map((h) => h.label_code).join(", ");

    const items: DocumentItemRecord[] = Array.from(byProd.entries()).map(([pid, agg]) => {
      const prod = this.products.find((p) => p.id === pid)!;
      return {
        id: randomUUID(),
        product_id: prod.id,
        sku_code: prod.sku_code,
        product_name: prod.name,
        color_name: prod.color_name,
        pack_spec: prod.pack_spec,
        unit: prod.unit,
        qty: agg.qty,
        unit_cost: agg.qty > 0 ? roundMoney(agg.totalCost / agg.qty) : prod.avg_cost_price,
        condition: "DAMAGED",
        supports_odd_lot_disposal: prod.supports_odd_lot_disposal,
        note: `Khu chờ hủy: ${agg.labels.join(", ")}`,
      };
    });

    const doc: InventoryDocumentRecord = {
      id: docId,
      document_no: docNo,
      doc_type: "OUTBOUND",
      doc_status: "NEW",
      outbound_reason: "DISPOSAL",
      doc_date: now.slice(0, 10),
      ref_order_code: null,
      supplier_code: null,
      supplier_name: null,
      external_doc_no: null,
      receiver_name: input.receiver_name?.trim() || "Hội đồng xuất hủy — Kho Xưởng Bình An",
      pickup_address: "Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM",
      is_disposal: true,
      is_leftover_return: false,
      allow_overdraft: false,
      override_reason: null,
      note: input.note?.trim() || `Gộp duyệt xuất hủy từ khu chờ hủy: ${allLabels}`,
      items,
      created_by: actor.userId,
      approved_by: null,
      approved_at: null,
      version: 1,
      updated_at: now,
    };

    for (const h of eligible) {
      h.status = "IN_DISPOSAL_SLIP";
      h.disposal_document_id = doc.id;
      h.disposal_document_no = doc.document_no;
    }

    this.documents.unshift(doc);
    this.recordAudit({
      actor,
      action_type: "DISPOSAL_BATCH_SLIP_CREATED",
      entity_table: "inventory_documents",
      entity_id: doc.id,
      new_values: { document_no: doc.document_no, lot_count: eligible.length, labels: allLabels },
      reason: doc.note,
    });
    this.cache.invalidateOnMutation({
      type: "outbound.created",
      entityId: doc.id,
      entityKey: `doc:${doc.id}`,
      prefixes: ["outbound", "disposals", "nxt"],
      version: 1,
      updated_at: now,
    });
    this.dispatchInAppNotificationSafe({
      eventType: "DISPOSAL_REQUESTED",
      title: `Phiếu xuất hủy gộp ${doc.document_no}`,
      body: `Gộp ${eligible.length} khúc từ khu chờ hủy (${allLabels}) — chờ xác nhận bước 2.`,
      entityType: "DISPOSAL",
      entityId: doc.id,
    });

    return { document: this.enrichOutboundDocument(doc), lot_count: eligible.length };
  }

  // ---------------------------------------------------------------------------
  // 6. NXT 13-Column Report & CSV Export (Strict v9 columns + nxt.view_cost)
  // ---------------------------------------------------------------------------
  public getNxtReport(
    actor: ActorContext,
    filter: { sku_q?: string; order_q?: string; from?: string; to?: string } = {},
  ): NxtRow[] {
    const perms = this.assertPerm(actor, "nxt.view_qty");
    const skuQ = (filter.sku_q ?? "").trim().toLowerCase();
    const orderQ = (filter.order_q ?? "").trim().toLowerCase();
    const from = filter.from ?? "";
    const to = filter.to ?? "";

    const fullRows: NxtRowFull[] = this.products
      .map((p): NxtRowFull => {
        const relatedOrders = this.orders.filter(
          (o) =>
            o.items.some((it) => it.product_id === p.id) &&
            (!from || o.order_date >= from) &&
            (!to || o.order_date <= to),
        );
        const orderCodes = relatedOrders.map((o) => o.order_no);

        let inboundVal = 0;
        const inboundQty = this.documents
          .filter(
            (d) =>
              (d.doc_type === "INBOUND" || d.doc_type === "RETURN_IN") &&
              d.doc_status === "CONFIRMED" &&
              (!from || d.doc_date >= from) &&
              (!to || d.doc_date <= to),
          )
          .reduce((sum, d) => {
            return (
              sum +
              d.items
                .filter((it) => it.product_id === p.id && it.condition === "GOOD")
                .reduce((s, it) => {
                  const c =
                    typeof it.unit_cost === "number" ? it.unit_cost : p.avg_cost_price || p.default_cost;
                  inboundVal += it.qty * c;
                  return s + it.qty;
                }, 0)
            );
          }, 0);

        const outboundQty = this.documents
          .filter(
            (d) =>
              d.doc_type === "OUTBOUND" &&
              d.doc_status === "CONFIRMED" &&
              (!from || d.doc_date >= from) &&
              (!to || d.doc_date <= to),
          )
          .reduce(
            (sum, d) =>
              sum +
              d.items
                .filter((it) => it.product_id === p.id)
                .reduce((s, it) => s + it.qty, 0),
            0,
          );

        const closingQty = roundQty(p.on_hand_qty);
        const openingQty = Math.max(0, roundQty(closingQty - inboundQty + outboundQty));
        const unitCost = roundMoney(p.avg_cost_price > 0 ? p.avg_cost_price : p.default_cost);

        return {
          product_id: p.id,
          sku_code: p.sku_code,
          width_cm: p.width_cm,
          product_name: p.name,
          color_hex: p.color_hex,
          pack_spec: p.pack_spec,
          unit: p.unit,
          unit_cost: unitCost,
          opening_qty: openingQty,
          opening_val: roundMoney(openingQty * unitCost),
          inbound_qty: roundQty(inboundQty),
          inbound_val: inboundQty > 0 ? roundMoney(inboundVal) : 0,
          outbound_qty: roundQty(outboundQty),
          outbound_val: roundMoney(outboundQty * unitCost),
          closing_qty: closingQty,
          closing_val: roundMoney(closingQty * unitCost),
          order_codes: orderCodes,
        };
      })
      .filter((row) => {
        const matchSku =
          !skuQ ||
          row.sku_code.toLowerCase().includes(skuQ) ||
          row.product_name.toLowerCase().includes(skuQ);
        const matchOrder =
          !orderQ ||
          (row.order_codes ?? []).some((c) => c.toLowerCase().includes(orderQ));
        return matchSku && matchOrder;
      });

    return rlsCostColumnMasking(perms, fullRows, this.rolePermMap);
  }

  public exportNxtCsv(
    actor: ActorContext,
    filter: { sku_q?: string; order_q?: string; from?: string; to?: string; format?: ExportFormat } = {},
  ): string {
    const perms = this.assertPerm(actor, "nxt.data_export");
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    const limits = this.getExportLimitsConfig();
    validateExportDateRange({
      from: filter.from,
      to: filter.to,
      maxDays: limits.export_max_days,
      resourceLabel: "Báo cáo Nhập – Xuất – Tồn",
    });
    const maxRows = getExportMaxRowsForFormat(limits, format);
    const canCost = hasPermission(perms, "nxt.view_cost");
    const rows = this.getNxtReport(actor, filter);
    assertExportRowLimit({
      fetchedCount: rows.length,
      maxRows,
      format,
      resourceLabel: "Báo cáo Nhập – Xuất – Tồn",
    });
    this.recordAudit({
      actor,
      action_type: "EXPORT_NXT",
      entity_table: "stock_movements",
      entity_id: "00000000-0000-0000-0000-000000000001",
      old_values: null,
      new_values: { format, row_count: rows.length, from: filter.from ?? null, to: filter.to ?? null, sku_q: filter.sku_q ?? null },
      reason: `Xuất báo cáo NXT (${format.toUpperCase()}, ${rows.length} dòng)`,
    });

    const headers = canCost
      ? [
          "Ma_SP",
          "Ten_San_Pham",
          "Quy_Cach",
          "DVT_Chinh",
          "Gia_Von",
          "SL_Dau_Ky",
          "Gia_Tri_Dau_Ky",
          "SL_Nhap",
          "Gia_Tri_Nhap",
          "SL_Xuat",
          "Gia_Tri_Xuat",
          "SL_Cuoi_Ky",
          "Gia_Tri_Cuoi_Ky",
        ]
      : [
          "Ma_SP",
          "Ten_San_Pham",
          "Quy_Cach",
          "DVT_Chinh",
          "SL_Dau_Ky",
          "SL_Nhap",
          "SL_Xuat",
          "SL_Cuoi_Ky",
        ];

    const lines = [
      headers.join(","),
      ...rows.map((r) => {
        const vals = canCost
          ? [
              r.sku_code,
              r.product_name,
              r.pack_spec,
              r.unit,
              (r as NxtRowFull).unit_cost,
              r.opening_qty,
              (r as NxtRowFull).opening_val,
              r.inbound_qty,
              (r as NxtRowFull).inbound_val,
              r.outbound_qty,
              (r as NxtRowFull).outbound_val,
              r.closing_qty,
              (r as NxtRowFull).closing_val,
            ]
          : [
              r.sku_code,
              r.product_name,
              r.pack_spec,
              r.unit,
              r.opening_qty,
              r.inbound_qty,
              r.outbound_qty,
              r.closing_qty,
            ];
        return vals.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",");
      }),
    ];
    return lines.join("\n");
  }

  public exportOrdersCsv(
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
  ): string {
    this.assertPerm(actor, "orders.view");
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    const limits = this.getExportLimitsConfig();
    validateExportDateRange({
      from: filter.from,
      to: filter.to,
      maxDays: limits.export_max_days,
      resourceLabel: "Đơn hàng",
    });
    const maxRows = getExportMaxRowsForFormat(limits, format);
    const rows = this.listOrders(actor, filter);
    assertExportRowLimit({
      fetchedCount: rows.length,
      maxRows,
      format,
      resourceLabel: "Đơn hàng",
    });
    this.recordAudit({
      actor,
      action_type: "EXPORT_ORDERS",
      entity_table: "orders",
      entity_id: "00000000-0000-0000-0000-000000000001",
      old_values: null,
      new_values: { format, row_count: rows.length, from: filter.from ?? null, to: filter.to ?? null },
      reason: `Xuất danh sách đơn hàng (${format.toUpperCase()}, ${rows.length} dòng)`,
    });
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
        ...rows.map((o) =>
          [
            o.order_no,
            o.order_date,
            o.customer_name,
            o.customer_phone,
            o.created_by_name ?? o.salesperson_name ?? "",
            o.order_status,
            o.fulfillment_status,
            o.payment_status,
            o.total_amount,
          ]
            .map(esc)
            .join(","),
        ),
      ].join("\n")
    );
  }

  public exportInboundCsv(
    actor: ActorContext,
    filter: { q?: string; status?: string; from?: string; to?: string; format?: ExportFormat } = {},
  ): string {
    this.assertPerm(actor, "inbound.view");
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    const limits = this.getExportLimitsConfig();
    validateExportDateRange({
      from: filter.from,
      to: filter.to,
      maxDays: limits.export_max_days,
      resourceLabel: "Phiếu nhập kho",
    });
    const maxRows = getExportMaxRowsForFormat(limits, format);
    const rows = this.listInboundReceipts(actor, filter);
    assertExportRowLimit({
      fetchedCount: rows.length,
      maxRows,
      format,
      resourceLabel: "Phiếu nhập kho",
    });
    this.recordAudit({
      actor,
      action_type: "EXPORT_INBOUND",
      entity_table: "inventory_documents",
      entity_id: "00000000-0000-0000-0000-000000000001",
      old_values: null,
      new_values: { format, row_count: rows.length, from: filter.from ?? null, to: filter.to ?? null },
      reason: `Xuất danh sách phiếu nhập kho (${format.toUpperCase()}, ${rows.length} dòng)`,
    });
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const headers = ["Mã phiếu", "Ngày nhập", "Loại nhập", "Nhà cung cấp", "Trạng thái", "Ghi chú"];
    return (
      "\uFEFF" +
      [
        headers.map(esc).join(","),
        ...rows.map((d) =>
          [
            d.document_no,
            d.doc_date,
            d.is_leftover_return ? "Vải dư nhập lại" : "Nhập NCC",
            d.supplier_name ?? d.supplier_code ?? "",
            d.doc_status,
            d.note ?? "",
          ]
            .map(esc)
            .join(","),
        ),
      ].join("\n")
    );
  }

  public exportOutboundCsv(
    actor: ActorContext,
    filter: { q?: string; reason?: string; status?: string; from?: string; to?: string; format?: ExportFormat } = {},
  ): string {
    this.assertPerm(actor, "outbound.view");
    const format: ExportFormat = filter.format === "xlsx" ? "xlsx" : "csv";
    const limits = this.getExportLimitsConfig();
    validateExportDateRange({
      from: filter.from,
      to: filter.to,
      maxDays: limits.export_max_days,
      resourceLabel: "Phiếu xuất kho",
    });
    const maxRows = getExportMaxRowsForFormat(limits, format);
    const rows = this.listOutboundSlips(actor, filter);
    assertExportRowLimit({
      fetchedCount: rows.length,
      maxRows,
      format,
      resourceLabel: "Phiếu xuất kho",
    });
    this.recordAudit({
      actor,
      action_type: "EXPORT_OUTBOUND",
      entity_table: "inventory_documents",
      entity_id: "00000000-0000-0000-0000-000000000001",
      old_values: null,
      new_values: { format, row_count: rows.length, from: filter.from ?? null, to: filter.to ?? null },
      reason: `Xuất danh sách phiếu xuất kho (${format.toUpperCase()}, ${rows.length} dòng)`,
    });
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const headers = ["Mã phiếu", "Ngày xuất", "Lý do xuất", "Đơn tham chiếu", "Người nhận", "Trạng thái", "Ghi chú"];
    return (
      "\uFEFF" +
      [
        headers.map(esc).join(","),
        ...rows.map((d) =>
          [
            d.document_no,
            d.doc_date,
            d.outbound_reason ?? (d.is_disposal ? "DISPOSAL" : "SALE"),
            d.source_order_code ?? d.ref_order_code ?? "",
            d.receiver_name ?? "",
            d.doc_status,
            d.note ?? "",
          ]
            .map(esc)
            .join(","),
        ),
      ].join("\n")
    );
  }

  // ---------------------------------------------------------------------------
  // 7. Users, Google OAuth Pending Approval & RBAC Matrix Management
  // ---------------------------------------------------------------------------
  public listWarehouses(actor: ActorContext): WarehouseSummary[] {
    this.getActorPermissions(actor);
    return [
      {
        id: BINH_AN_WAREHOUSE_ID,
        code: "KHO_BINH_AN",
        name: "Kho Bình An",
        is_default: true,
      },
    ];
  }

  public upsertOAuthPendingUser(input: {
    auth_user_id: string;
    email: string;
    full_name?: string;
    avatar_url?: string | null;
  }): { user: StaffUser; is_new: boolean } {
    const normEmail = input.email.trim().toLowerCase();
    const existing = this.users.find(
      (u) =>
        u.auth_user_id === input.auth_user_id ||
        (u.email && u.email.toLowerCase() === normEmail) ||
        u.account_identifier.toLowerCase() === normEmail,
    );
    if (existing) {
      if (!existing.auth_user_id) existing.auth_user_id = input.auth_user_id;
      if (!existing.email) existing.email = normEmail;
      if (input.avatar_url) existing.avatar_url = input.avatar_url;
      return { user: structuredClone(existing), is_new: false };
    }

    const now = new Date().toISOString();
    const newUser: StaffUser = {
      id: randomUUID(),
      auth_user_id: input.auth_user_id,
      email: normEmail,
      avatar_url: input.avatar_url ?? null,
      full_name: input.full_name?.trim() || normEmail.split("@")[0] || normEmail,
      account_identifier: normEmail,
      role: null,
      status: "PENDING_APPROVAL",
      default_warehouse_id: null,
      session_version: 1,
      approved_at: null,
      rejection_reason: null,
      version: 1,
      updated_at: now,
    };
    this.users.unshift(newUser);

    this.recordAudit({
      actor: { userId: newUser.id, role: "SALES" },
      action_type: "USER_OAUTH_REGISTERED_PENDING",
      entity_table: "inventory_users",
      entity_id: newUser.id,
      new_values: { email: normEmail, auth_user_id: input.auth_user_id, status: "PENDING_APPROVAL" },
      reason: "Đăng nhập Gmail lần đầu — chờ Admin phê duyệt",
    });

    this.cache.invalidateOnMutation({
      type: "user.oauth_pending",
      entityId: newUser.id,
      entityKey: `user:${newUser.id}`,
      prefixes: ["users"],
      version: 1,
      updated_at: now,
    });
    this.dispatchInAppNotificationSafe({
      eventType: "USER_PENDING_APPROVAL",
      title: `Tài khoản Gmail mới chờ duyệt: ${newUser.full_name}`,
      body: `${normEmail} vừa đăng nhập lần đầu và đang chờ Admin phê duyệt cấp quyền.`,
      entityType: "USER",
      entityId: newUser.id,
    });

    return { user: structuredClone(newUser), is_new: true };
  }

  public getUserSessionProfile(userIdOrAuthId: string): StaffUser | null {
    const u = this.users.find(
      (x) => x.id === userIdOrAuthId || (x.auth_user_id && x.auth_user_id === userIdOrAuthId),
    );
    return u ? structuredClone(u) : null;
  }

  public approveUser(
    actor: ActorContext,
    userId: string,
    input: { role: RoleKey; warehouse_id: string; note?: string | null },
  ): StaffUser {
    this.assertPerm(actor, "users.manage");
    const user = this.users.find((u) => u.id === userId);
    if (!user) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy nhân sự ${userId}.`, 404);
    }
    const oldSnap = { status: user.status, role: user.role, session_version: user.session_version };
    const now = new Date().toISOString();
    user.role = input.role;
    user.default_warehouse_id = input.warehouse_id;
    user.status = "ACTIVE";
    user.approved_at = now;
    user.rejection_reason = null;
    user.session_version += 1;
    user.version += 1;
    user.updated_at = now;

    this.recordAudit({
      actor,
      action_type: "USER_APPROVED",
      entity_table: "inventory_users",
      entity_id: user.id,
      old_values: oldSnap,
      new_values: {
        status: "ACTIVE",
        role: user.role,
        default_warehouse_id: user.default_warehouse_id,
        session_version: user.session_version,
      },
      reason: input.note ?? "Phê duyệt tài khoản & cấp quyền",
    });

    this.cache.invalidateOnMutation({
      type: "user.approved",
      entityId: user.id,
      entityKey: `user:${user.id}`,
      prefixes: ["users", "rbac", `session:${user.id}`],
      version: user.session_version,
      updated_at: now,
    });
    // FR-NOTI: USER_APPROVED targets ONLY the approved user directly
    this.dispatchInAppNotificationSafe({
      eventType: "USER_APPROVED",
      title: "Tài khoản của bạn đã được phê duyệt",
      body: `Quản trị viên đã phê duyệt tài khoản với vai trò ${user.role}. Bạn có thể bắt đầu sử dụng hệ thống Kho Xưởng Bình An.`,
      entityType: "USER",
      entityId: user.id,
      directRecipientUserId: user.id,
    });
    return structuredClone(user);
  }

  public rejectUser(
    actor: ActorContext,
    userId: string,
    input: { reason?: string | null } = {},
  ): StaffUser {
    this.assertPerm(actor, "users.manage");
    const user = this.users.find((u) => u.id === userId);
    if (!user) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy nhân sự ${userId}.`, 404);
    }
    const oldSnap = { status: user.status, role: user.role, session_version: user.session_version };
    const now = new Date().toISOString();
    user.status = "REJECTED";
    user.role = null;
    user.rejection_reason = input.reason?.trim() || "Không thuộc danh sách nhân sự được cấp quyền";
    user.session_version += 1;
    user.version += 1;
    user.updated_at = now;

    this.recordAudit({
      actor,
      action_type: "USER_REJECTED",
      entity_table: "inventory_users",
      entity_id: user.id,
      old_values: oldSnap,
      new_values: { status: "REJECTED", session_version: user.session_version },
      reason: user.rejection_reason,
    });

    this.cache.invalidateOnMutation({
      type: "user.rejected",
      entityId: user.id,
      entityKey: `user:${user.id}`,
      prefixes: ["users", "rbac", `session:${user.id}`],
      version: user.session_version,
      updated_at: now,
    });
    return structuredClone(user);
  }

  public getRbacMetadata(actor: ActorContext): {
    roles: RoleDefinition[];
    permissions: typeof RBAC_PERMISSIONS;
    role_permissions: Record<string, PermissionCode[]>;
    users: StaffUser[];
    pending_users: StaffUser[];
    warehouses: WarehouseSummary[];
  } {
    this.assertPerm(actor, "users.manage");
    const allUsers = this.users.map((u) => structuredClone(u));
    const countByRole = new Map<string, number>();
    for (const u of allUsers) {
      if (u.role) {
        countByRole.set(u.role, (countByRole.get(u.role) ?? 0) + 1);
      }
    }
    const allRoles: RoleDefinition[] = [...RBAC_ROLES, ...this.customRoles].map((r) => ({
      ...r,
      userCount: countByRole.get(r.key) ?? 0,
    }));
    const rolePermissions: Record<string, PermissionCode[]> = {};
    for (const r of allRoles) {
      rolePermissions[r.key] = Array.from(this.rolePermMap[r.key] ?? []);
    }
    return {
      roles: allRoles,
      permissions: RBAC_PERMISSIONS,
      role_permissions: rolePermissions,
      users: allUsers.filter((u) => u.status !== "PENDING_APPROVAL"),
      pending_users: allUsers.filter((u) => u.status === "PENDING_APPROVAL"),
      warehouses: this.listWarehouses(actor),
    };
  }

  public createRole(actor: ActorContext, input: CreateRoleInput): RoleDefinition & { permissions: PermissionCode[] } {
    this.assertPerm(actor, "users.manage");
    const code = input.role_code.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{1,49}$/.test(code) || code.toLowerCase() === "sysadmin") {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "Mã vai trò không hợp lệ (chỉ gồm A-Z, 0-9, _ và không được đặt là SYSADMIN).",
        400,
      );
    }
    const allRoles = [...RBAC_ROLES, ...this.customRoles];
    if (allRoles.some((r) => r.key.toUpperCase() === code)) {
      throw new InventoryError("ROLE_ALREADY_EXISTS", `Mã vai trò ${code} đã tồn tại.`, 409);
    }

    const validPermSet = new Set(RBAC_PERMISSIONS.map((p) => p.code));
    const granted = Array.from(new Set(input.permissions)).filter((p) => validPermSet.has(p));

    const def: RoleDefinition = {
      key: code,
      labelVi: input.display_name_vi.trim(),
      labelEn: (input.display_name_en?.trim() || input.display_name_vi.trim()),
      description: input.description?.trim() || null,
      isSystem: false,
      userCount: 0,
    };
    this.customRoles.push(def);
    this.rolePermMap[code] = new Set(granted);

    const now = new Date().toISOString();
    this.recordAudit({
      actor,
      action_type: "ROLE_CREATED",
      entity_table: "roles",
      entity_id: code,
      old_values: null,
      new_values: {
        role_code: code,
        display_name_vi: def.labelVi,
        description: def.description,
        permissions: granted,
      },
      reason: `Tạo vai trò tùy chỉnh ${code}`,
    });

    this.cache.invalidateOnMutation({
      type: "role.created",
      entityId: code,
      entityKey: `rbac:${code}`,
      prefixes: ["rbac", "users"],
      version: Date.now(),
      updated_at: now,
    });

    return { ...def, permissions: granted };
  }

  public updateRole(
    actor: ActorContext,
    roleCode: RoleKey,
    input: UpdateRoleInput,
  ): RoleDefinition & { permissions: PermissionCode[] } {
    this.assertPerm(actor, "users.manage");
    const code = roleCode.trim().toUpperCase();
    const customIdx = this.customRoles.findIndex((r) => r.key === code);
    const systemRole = RBAC_ROLES.find((r) => r.key === code);
    if (customIdx === -1 && !systemRole) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy vai trò ${code}.`, 404);
    }

    const oldPerms = Array.from(this.rolePermMap[code] ?? []);
    const validPermSet = new Set(RBAC_PERMISSIONS.map((p) => p.code));
    let nextPerms = oldPerms;
    if (input.permissions !== undefined) {
      nextPerms = Array.from(new Set(input.permissions)).filter((p) => validPermSet.has(p));
      if (code === "OWNER" && !nextPerms.includes("users.manage")) {
        throw new InventoryError(
          "OWNER_LOCKOUT_PREVENTED",
          "Không thể gỡ quyền users.manage của vai trò Chủ doanh nghiệp.",
          400,
        );
      }
      this.rolePermMap[code] = new Set(nextPerms);
    }

    let updatedDef: RoleDefinition;
    if (customIdx >= 0) {
      const target = this.customRoles[customIdx]!;
      if (input.display_name_vi?.trim()) target.labelVi = input.display_name_vi.trim();
      if (input.display_name_en?.trim()) target.labelEn = input.display_name_en.trim();
      if (input.description !== undefined) target.description = input.description?.trim() || null;
      updatedDef = { ...target };
    } else {
      updatedDef = { ...systemRole! };
    }

    // Bump session_version for all users currently holding this role so changes take effect real-time
    const now = new Date().toISOString();
    let affectedUsers = 0;
    for (const u of this.users) {
      if (u.role === code) {
        u.session_version += 1;
        u.version += 1;
        u.updated_at = now;
        affectedUsers += 1;
      }
    }

    this.recordAudit({
      actor,
      action_type: "ROLE_UPDATED",
      entity_table: "roles",
      entity_id: code,
      old_values: { permissions: oldPerms },
      new_values: {
        role_code: code,
        display_name_vi: updatedDef.labelVi,
        description: updatedDef.description ?? null,
        permissions: nextPerms,
        affected_users_session_bumped: affectedUsers,
      },
      reason: `Cập nhật vai trò ${code}`,
    });

    this.cache.invalidateOnMutation({
      type: "role.updated",
      entityId: code,
      entityKey: `rbac:${code}`,
      prefixes: ["rbac", "users", "nxt", "products", "orders", "inbound", "outbound"],
      version: Date.now(),
      updated_at: now,
    });

    return { ...updatedDef, permissions: nextPerms };
  }

  public deleteRole(actor: ActorContext, roleCode: RoleKey): { deleted: true; role_code: string } {
    this.assertPerm(actor, "users.manage");
    const code = roleCode.trim().toUpperCase();
    if (RBAC_ROLES.some((r) => r.key === code)) {
      throw new InventoryError(
        "CANNOT_DELETE_SYSTEM_ROLE",
        `Không thể xóa vai trò hệ thống mặc định (${code}).`,
        400,
      );
    }
    const idx = this.customRoles.findIndex((r) => r.key === code);
    if (idx === -1) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy vai trò tùy chỉnh ${code}.`, 404);
    }
    const assignedUsers = this.users.filter((u) => u.role === code);
    if (assignedUsers.length > 0) {
      throw new InventoryError(
        "ROLE_IN_USE",
        `Không thể xóa vai trò ${code} vì đang có ${assignedUsers.length} tài khoản sử dụng.`,
        409,
      );
    }

    const [removed] = this.customRoles.splice(idx, 1);
    const oldPerms = Array.from(this.rolePermMap[code] ?? []);
    delete this.rolePermMap[code];

    const now = new Date().toISOString();
    this.recordAudit({
      actor,
      action_type: "ROLE_DELETED",
      entity_table: "roles",
      entity_id: code,
      old_values: { role_code: code, display_name_vi: removed?.labelVi, permissions: oldPerms },
      new_values: null,
      reason: `Xóa vai trò tùy chỉnh ${code}`,
    });

    this.cache.invalidateOnMutation({
      type: "role.deleted",
      entityId: code,
      entityKey: `rbac:${code}`,
      prefixes: ["rbac", "users"],
      version: Date.now(),
      updated_at: now,
    });

    return { deleted: true, role_code: code };
  }

  public createUser(
    actor: ActorContext,
    input: {
      full_name: string;
      account_identifier: string;
      email?: string | null;
      role: RoleKey;
      default_warehouse_id?: string | null;
    },
  ): StaffUser {
    this.assertPerm(actor, "users.manage");
    const dup = this.users.find(
      (u) => u.account_identifier.toLowerCase() === input.account_identifier.trim().toLowerCase(),
    );
    if (dup) {
      throw new InventoryError("DUPLICATE_USER", "Tài khoản đăng nhập đã tồn tại.", 409);
    }
    const now = new Date().toISOString();
    const email =
      input.email?.trim().toLowerCase() ||
      (input.account_identifier.includes("@") ? input.account_identifier.trim().toLowerCase() : null);
    const user: StaffUser = {
      id: `u-${String(this.users.length + 1).padStart(2, "0")}`,
      auth_user_id: null,
      email,
      avatar_url: null,
      full_name: input.full_name.trim(),
      account_identifier: input.account_identifier.trim(),
      role: input.role,
      status: "ACTIVE",
      default_warehouse_id: input.default_warehouse_id ?? BINH_AN_WAREHOUSE_ID,
      session_version: 1,
      approved_at: now,
      rejection_reason: null,
      version: 1,
      updated_at: now,
    };
    this.users.push(user);
    return structuredClone(user);
  }

  public updateUserRole(actor: ActorContext, userId: string, newRole: RoleKey): StaffUser {
    this.assertPerm(actor, "users.manage");
    const user = this.users.find((u) => u.id === userId);
    if (!user) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy nhân sự ${userId}.`, 404);
    }
    const oldRole = user.role;
    user.role = newRole;
    user.session_version += 1; // Real-time session revocation/refresh!
    user.version += 1;
    user.updated_at = new Date().toISOString();

    this.recordAudit({
      actor,
      action_type: "USER_ROLE_CHANGED",
      entity_table: "inventory_users",
      entity_id: user.id,
      old_values: { role: oldRole, session_version: user.session_version - 1 },
      new_values: { role: newRole, session_version: user.session_version },
    });

    this.cache.invalidateOnMutation({
      type: "user.role_changed",
      entityId: user.id,
      entityKey: `user:${user.id}`,
      prefixes: ["users", "rbac", `session:${user.id}`],
      version: user.session_version,
      updated_at: user.updated_at,
    });

    return structuredClone(user);
  }

  public setUserStatus(
    actor: ActorContext,
    userId: string,
    status: "ACTIVE" | "SUSPENDED" | "LOCKED",
  ): StaffUser {
    this.assertPerm(actor, "users.manage");
    const normalized: "ACTIVE" | "SUSPENDED" = status === "LOCKED" ? "SUSPENDED" : status;
    const user = this.users.find((u) => u.id === userId);
    if (!user) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy nhân sự ${userId}.`, 404);
    }
    const oldStatus = user.status;
    user.status = normalized;
    user.session_version += 1; // Real-time session revocation!
    user.version += 1;
    user.updated_at = new Date().toISOString();

    this.recordAudit({
      actor,
      action_type: normalized === "SUSPENDED" ? "USER_SUSPENDED" : "USER_REACTIVATED",
      entity_table: "inventory_users",
      entity_id: user.id,
      old_values: { status: oldStatus },
      new_values: { status: normalized, session_version: user.session_version },
    });

    this.cache.invalidateOnMutation({
      type: "user.status_changed",
      entityId: user.id,
      entityKey: `user:${user.id}`,
      prefixes: ["users", "rbac", `session:${user.id}`],
      version: user.session_version,
      updated_at: user.updated_at,
    });

    return structuredClone(user);
  }

  public updateUserWarehouse(
    actor: ActorContext,
    userId: string,
    warehouseId: string,
  ): StaffUser {
    this.assertPerm(actor, "users.manage");
    const user = this.users.find((u) => u.id === userId);
    if (!user) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy nhân sự ${userId}.`, 404);
    }
    const cleanWh = warehouseId.trim();
    if (!cleanWh) {
      throw new InventoryError("VALIDATION_ERROR", "Vui lòng chọn kho mặc định hợp lệ.", 400);
    }
    const oldWh = user.default_warehouse_id;
    user.default_warehouse_id = cleanWh;
    user.session_version += 1;
    user.version += 1;
    user.updated_at = new Date().toISOString();

    this.recordAudit({
      actor,
      action_type: "USER_WAREHOUSE_CHANGED",
      entity_table: "inventory_users",
      entity_id: user.id,
      old_values: { default_warehouse_id: oldWh, session_version: user.session_version - 1 },
      new_values: { default_warehouse_id: cleanWh, session_version: user.session_version },
      reason: "Cập nhật kho mặc định từ cổng /sysadmin",
    });

    this.cache.invalidateOnMutation({
      type: "user.warehouse_changed",
      entityId: user.id,
      entityKey: `user:${user.id}`,
      prefixes: ["users", "rbac", `session:${user.id}`],
      version: user.session_version,
      updated_at: user.updated_at,
    });

    return structuredClone(user);
  }

  public revokeUserSession(
    actor: ActorContext,
    userId: string,
    reason?: string | null,
  ): StaffUser {
    this.assertPerm(actor, "users.manage");
    const user = this.users.find((u) => u.id === userId);
    if (!user) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy nhân sự ${userId}.`, 404);
    }
    const prevVersion = user.session_version;
    user.session_version += 1;
    user.version += 1;
    user.updated_at = new Date().toISOString();

    this.recordAudit({
      actor,
      action_type: "USER_SESSION_REVOKED",
      entity_table: "inventory_users",
      entity_id: user.id,
      old_values: { session_version: prevVersion, status: user.status },
      new_values: { session_version: user.session_version, status: user.status },
      reason: reason?.trim() || "Thu hồi phiên đăng nhập real-time từ cổng /sysadmin",
    });

    this.cache.invalidateOnMutation({
      type: "user.session_revoked",
      entityId: user.id,
      entityKey: `user:${user.id}`,
      prefixes: ["users", "rbac", `session:${user.id}`],
      version: user.session_version,
      updated_at: user.updated_at,
    });

    return structuredClone(user);
  }

  public listSysConfig(actor: ActorContext): SysConfigEntry[] {
    this.assertPerm(actor, "users.manage");
    return Array.from(this.sysConfig.values())
      .map((entry) => structuredClone(entry))
      .sort((a, b) => a.config_key.localeCompare(b.config_key));
  }

  public updateSysConfig(
    actor: ActorContext,
    input: SysConfigUpdateInput,
  ): SysConfigEntry[] {
    this.assertPerm(actor, "users.manage");
    const currentMap: Record<string, string> = {};
    for (const [k, v] of this.sysConfig.entries()) {
      currentMap[k] = v.config_value;
    }
    const updates = normalizeAndValidateSysConfigUpdates(input, currentMap);
    const nowIso = new Date().toISOString();
    const oldValues: Record<string, string | null> = {};
    const newValues: Record<string, string> = {};

    for (const { key, value } of updates) {
      const existing = this.sysConfig.get(key);
      oldValues[key] = existing?.config_value ?? null;
      newValues[key] = value;
      this.sysConfig.set(key, {
        config_key: key,
        config_value: value,
        description: existing?.description ?? null,
        updated_at: nowIso,
      });
      if (key === "sellable_rounding_mode" && (value === "FLOOR_METER" || value === "EXACT")) {
        this.sellableRoundingMode = value;
      }
    }

    this.recordAudit({
      actor,
      action_type: "UPDATE_SYS_CONFIG",
      entity_table: "sys_config",
      entity_id: "00000000-0000-0000-0000-000000000001",
      old_values: oldValues,
      new_values: newValues,
      reason: input.reason?.trim() || "Cập nhật tham số hệ thống sys_config",
    });

    this.cache.invalidateOnMutation({
      type: "sys_config.updated",
      entityId: "sys_config",
      entityKey: "sys_config",
      prefixes: ["sys_config", "products", "nxt"],
      version: Date.now(),
      updated_at: nowIso,
    });

    return this.listSysConfig(actor);
  }

  public listAuditLogs(
    actor: ActorContext,
    filter: AuditLogFilter = {},
  ): AuditLogEntry[] {
    this.assertPerm(actor, "users.manage");
    const limit = Math.min(Math.max(Number(filter.limit ?? 100) || 100, 1), 500);
    const q = (filter.q ?? "").trim().toLowerCase();
    const redact = filter.redact_business_data === true;

    return [...this.auditLogs]
      .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at))
      .filter((log) => {
        const effActorType = log.actor_type ?? (log.user_role === "SYSADMIN" ? "SYSADMIN" : "BUSINESS_USER");
        if (filter.actor_type && effActorType !== filter.actor_type) return false;
        if (filter.action_type && log.action_type !== filter.action_type) return false;
        if (filter.entity_table && log.entity_table !== filter.entity_table) return false;
        if (q) {
          const hay = `${effActorType} ${log.action_type} ${log.entity_table} ${log.entity_id} ${log.user_role} ${log.ip_address ?? ""} ${log.reason ?? ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .slice(0, limit)
      .map((log) => {
        const cloned = structuredClone(log);
        cloned.actor_type = cloned.actor_type ?? (cloned.user_role === "SYSADMIN" ? "SYSADMIN" : "BUSINESS_USER");
        cloned.occurred_at_vn = cloned.occurred_at_vn ?? formatVietnamTimestamp(cloned.occurred_at);
        if (redact) {
          cloned.old_values = redactBusinessDataFromAuditPayload(cloned.old_values);
          cloned.new_values = redactBusinessDataFromAuditPayload(cloned.new_values);
        }
        return cloned;
      });
  }

  public authenticateSysAdmin(
    username: string,
    password: string,
    ipAddress?: string | null,
  ): SysAdminAccountPublic {
    const cleanUser = username.trim().toLowerCase();
    const account = this.sysAdminAccounts.find((a) => a.username.toLowerCase() === cleanUser);
    if (!account || !verifySysAdminPassword(password, account.password_hash)) {
      throw new InventoryError(
        "INVALID_CREDENTIALS",
        "Tên đăng nhập hoặc mật khẩu SysAdmin không chính xác.",
        401,
      );
    }
    if (account.status !== "ACTIVE") {
      throw new InventoryError("ACCOUNT_SUSPENDED", "Tài khoản SysAdmin đang bị tạm khóa.", 403);
    }
    const nowIso = new Date().toISOString();
    const nowVn = formatVietnamTimestamp(nowIso);
    account.last_login_at = nowIso;
    account.updated_at = nowIso;

    this.auditLogs.push({
      id: randomUUID(),
      occurred_at: nowIso,
      occurred_at_vn: nowVn,
      actor_type: "SYSADMIN",
      user_id: null,
      user_role: "SYSADMIN",
      ip_address: ipAddress ?? null,
      action_type: "SYSADMIN_LOGIN",
      entity_table: "inventory_sysadmin_accounts",
      entity_id: account.id,
      old_values: null,
      new_values: {
        actor_type: "SYSADMIN",
        username: account.username,
        session_version: account.session_version,
        ip_address: ipAddress ?? null,
        occurred_at_utc7: nowVn,
      },
      reason: "Đăng nhập cổng quản trị /sysadmin",
    });

    const { password_hash: _ph, ...pub } = account;
    return structuredClone(pub);
  }

  public getSysAdminAccountById(sysadminId: string): SysAdminAccountPublic | null {
    const account = this.sysAdminAccounts.find((a) => a.id === sysadminId);
    if (!account) return null;
    const { password_hash: _ph, ...pub } = account;
    return structuredClone(pub);
  }

  public changeSysAdminPassword(
    sysadminId: string,
    input: ChangeSysAdminPasswordInput,
    ipAddress?: string | null,
  ): SysAdminAccountPublic {
    const account = this.sysAdminAccounts.find((a) => a.id === sysadminId);
    if (!account || account.status !== "ACTIVE") {
      throw new InventoryError("UNAUTHORIZED", "Phiên SysAdmin không hợp lệ.", 401);
    }
    if (!verifySysAdminPassword(input.current_password, account.password_hash)) {
      throw new InventoryError(
        "INVALID_CURRENT_PASSWORD",
        "Mật khẩu hiện tại không chính xác.",
        400,
      );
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

    const nowIso = new Date().toISOString();
    const prevMustChange = account.must_change_password;
    const prevSessionVer = account.session_version;

    account.password_hash = hashSysAdminPassword(input.new_password);
    account.must_change_password = false;
    account.session_version += 1;
    account.password_changed_at = nowIso;
    account.updated_at = nowIso;

    const nowVn = formatVietnamTimestamp(nowIso);
    this.auditLogs.push({
      id: randomUUID(),
      occurred_at: nowIso,
      occurred_at_vn: nowVn,
      actor_type: "SYSADMIN",
      user_id: null,
      user_role: "SYSADMIN",
      ip_address: ipAddress ?? null,
      action_type: "SYSADMIN_PASSWORD_CHANGED",
      entity_table: "inventory_sysadmin_accounts",
      entity_id: account.id,
      old_values: { must_change_password: prevMustChange, session_version: prevSessionVer },
      new_values: {
        actor_type: "SYSADMIN",
        must_change_password: false,
        session_version: account.session_version,
        ip_address: ipAddress ?? null,
        occurred_at_utc7: nowVn,
      },
      reason: "Đổi mật khẩu tài khoản quản trị /sysadmin",
    });

    this.cache.invalidateOnMutation({
      type: "sysadmin.password_changed",
      entityId: account.id,
      entityKey: `sysadmin:${account.id}`,
      prefixes: [`sysadmin_session:${account.id}`],
      version: account.session_version,
      updated_at: nowIso,
    });

    const { password_hash: _ph, ...pub } = account;
    return structuredClone(pub);
  }

  public toggleRolePermission(
    actor: ActorContext,
    role: RoleKey,
    permCode: PermissionCode,
    granted: boolean,
  ): PermissionCode[] {
    this.assertPerm(actor, "users.manage");
    if (role === "OWNER" && permCode === "users.manage" && !granted) {
      throw new InventoryError(
        "OWNER_LOCKOUT_PREVENTED",
        "Không thể gỡ quyền users.manage của vai trò Chủ doanh nghiệp.",
        400,
      );
    }
    const set = this.rolePermMap[role];
    if (!set) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy vai trò ${role}.`, 404);
    }
    const hadPerm = set.has(permCode);
    if (granted) set.add(permCode);
    else set.delete(permCode);

    // Bump session_version for every user currently holding that role so changes take effect real-time
    const now = new Date().toISOString();
    let affectedUsers = 0;
    for (const u of this.users) {
      if (u.role === role) {
        u.session_version += 1;
        u.version += 1;
        u.updated_at = now;
        affectedUsers += 1;
      }
    }

    this.recordAudit({
      actor,
      action_type: "ROLE_PERMISSION_TOGGLED",
      entity_table: "role_permissions",
      entity_id: role,
      old_values: { role, permission_code: permCode, granted: hadPerm },
      new_values: { role, permission_code: permCode, granted, affected_users_session_bumped: affectedUsers },
      reason: `${granted ? "Cấp" : "Gỡ"} quyền ${permCode} cho vai trò ${role}`,
    });

    this.cache.invalidateOnMutation({
      type: "rbac.updated",
      entityId: role,
      entityKey: `rbac:${role}`,
      prefixes: ["rbac", "nxt", "products", "orders", "inbound", "outbound"],
      version: Date.now(),
      updated_at: now,
    });

    return Array.from(set);
  }

  // ---------------------------------------------------------------------------
  // 8. Phase 2 Connector-Platform Ready Availability Lookup & Diagnostics
  // ---------------------------------------------------------------------------
  public getAvailability(skuCode: string): {
    sku: string;
    warehouse_code: string;
    available_qty: number;
    unit: string;
    timestamp: string;
  } {
    const matches = this.products.filter(
      (p) => p.sku_code.toLowerCase() === skuCode.trim().toLowerCase() && p.status === "ACTIVE",
    );
    if (matches.length === 0) {
      throw new InventoryError("NOT_FOUND", `SKU ${skuCode} không tồn tại.`, 404);
    }
    const available = matches.reduce(
      (sum, p) => sum + Math.max(0, roundQty(p.on_hand_qty - p.reserved_qty)),
      0,
    );
    return {
      sku: matches[0]!.sku_code,
      warehouse_code: "KHO_BINH_AN",
      available_qty: roundQty(available),
      unit: matches[0]!.unit,
      timestamp: new Date().toISOString(),
    };
  }

  public getStockMovements(): StockMovementEntry[] {
    return this.movements.map((m) => structuredClone(m));
  }

  public getAuditLogs(): AuditLogEntry[] {
    return this.auditLogs.map((a) => structuredClone(a));
  }

  // ---------------------------------------------------------------------------
  // 9. EOD WAC & NXT Daily Snapshot Job (22:00-23:59 UTC+7) + <= 1-Month Retroactive Approval
  // ---------------------------------------------------------------------------
  public getEodScheduleConfig(): EodJobScheduleConfig {
    return {
      ...EOD_JOB_SCHEDULE,
      window_start: this.sysConfig.get("eod_job_window_start")?.config_value ?? EOD_JOB_SCHEDULE.window_start,
      window_end: this.sysConfig.get("eod_job_window_end")?.config_value ?? EOD_JOB_SCHEDULE.window_end,
      timezone: this.sysConfig.get("eod_job_timezone")?.config_value ?? EOD_JOB_SCHEDULE.timezone,
      cron_local: this.sysConfig.get("eod_job_cron")?.config_value ?? EOD_JOB_SCHEDULE.cron_local,
      retroactive_max_months: Number(
        this.sysConfig.get("retroactive_edit_max_months")?.config_value ??
          EOD_JOB_SCHEDULE.retroactive_max_months,
      ),
    };
  }

  public listJobRuns(actor: ActorContext): InventoryJobRun[] {
    const perms = this.getActorPermissions(actor);
    if (!hasPermission(perms, "nxt.view_qty") && !hasPermission(perms, "users.manage")) {
      throw new InventoryError("FORBIDDEN", "Không có quyền xem lịch sử job cuối ngày.", 403);
    }
    return this.jobRuns.map((r) => structuredClone(r));
  }

  public listDailySnapshots(
    actor: ActorContext,
    filter: { from?: string; to?: string; sku_q?: string } = {},
  ): DailyInventorySnapshot[] {
    const perms = this.assertPerm(actor, "nxt.view_qty");
    const canCost = hasPermission(perms, "nxt.view_cost");
    const q = (filter.sku_q ?? "").trim().toLowerCase();

    return this.dailySnapshots
      .filter((s) => {
        if (filter.from && s.snapshot_date < filter.from) return false;
        if (filter.to && s.snapshot_date > filter.to) return false;
        if (q && !s.sku_code.toLowerCase().includes(q) && !s.product_name.toLowerCase().includes(q)) {
          return false;
        }
        return true;
      })
      .sort((a, b) =>
        a.snapshot_date === b.snapshot_date
          ? a.sku_code.localeCompare(b.sku_code)
          : b.snapshot_date.localeCompare(a.snapshot_date),
      )
      .map((s) => {
        const clone = structuredClone(s);
        if (!canCost) {
          delete clone.unit_cost;
          delete clone.opening_value;
          delete clone.inbound_value;
          delete clone.outbound_value;
          delete clone.closing_value;
        }
        return clone;
      });
  }

  public runEodWacAndSnapshotJob(
    actor: ActorContext,
    options: { target_date?: string; from_date?: string } = {},
  ): EodJobRunResult {
    const perms = this.getActorPermissions(actor);
    if (
      !hasPermission(perms, "inbound.confirm") &&
      !hasPermission(perms, "nxt.view_cost") &&
      !hasPermission(perms, "users.manage")
    ) {
      throw new InventoryError("FORBIDDEN", "Không có quyền chạy job chốt tồn & giá vốn cuối ngày.", 403);
    }

    const endDate = options.target_date || getVietnamTodayIso();
    const nowIso = new Date().toISOString();

    if (this.eodJobLocked) {
      const skipped: InventoryJobRun = {
        id: randomUUID(),
        warehouse_id: BINH_AN_WAREHOUSE_ID,
        job_name: EOD_JOB_SCHEDULE.job_name,
        schedule_window_tz: `${EOD_JOB_SCHEDULE.timezone} (${EOD_JOB_SCHEDULE.window_start}-${EOD_JOB_SCHEDULE.window_end})`,
        start_date: endDate,
        end_date: endDate,
        status: "SKIPPED_LOCKED",
        products_recalculated: 0,
        snapshots_upserted: 0,
        triggered_by: actor.userId,
        error_message: null,
        details: { reason: "Advisory lock busy" },
        started_at: nowIso,
        finished_at: nowIso,
      };
      this.jobRuns.unshift(skipped);
      return {
        job_run_id: skipped.id,
        status: "SKIPPED_LOCKED",
        warehouse_id: BINH_AN_WAREHOUSE_ID,
        start_date: endDate,
        end_date: endDate,
        products_recalculated: 0,
        snapshots_upserted: 0,
        schedule_window_tz: skipped.schedule_window_tz,
      };
    }

    this.eodJobLocked = true;
    try {
      const dirtyDates = this.dailySnapshots
        .filter((s) => s.is_dirty && s.snapshot_date <= endDate)
        .map((s) => s.snapshot_date)
        .sort();
      const earliestDirty = dirtyDates[0];
      let startDate = endDate;
      if (earliestDirty && earliestDirty < startDate) startDate = earliestDirty;
      if (options.from_date && options.from_date < startDate) startDate = options.from_date;

      const addDays = (iso: string, days: number): string => {
        const d = new Date(`${iso}T00:00:00.000Z`);
        d.setUTCDate(d.getUTCDate() + days);
        return d.toISOString().slice(0, 10);
      };

      let snapshotsUpserted = 0;
      const sortedProducts = [...this.products].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      for (const prod of sortedProducts) {
        const prevClean = this.dailySnapshots
          .filter((s) => s.product_id === prod.id && s.snapshot_date < startDate && !s.is_dirty)
          .sort((a, b) => b.snapshot_date.localeCompare(a.snapshot_date))[0];

        let runningQty: number;
        let runningCost: number;
        let carriedOpenVal: number;

        if (prevClean) {
          runningQty = prevClean.closing_qty;
          runningCost = prevClean.unit_cost ?? (prod.avg_cost_price || prod.default_cost);
          carriedOpenVal = prevClean.closing_value ?? roundMoney(runningQty * runningCost);
        } else {
          const futureIn = this.documents
            .filter(
              (d) =>
                (d.doc_type === "INBOUND" || d.doc_type === "RETURN_IN") &&
                d.doc_status === "CONFIRMED" &&
                d.doc_date >= startDate,
            )
            .reduce(
              (sum, d) =>
                sum +
                d.items
                  .filter((it) => it.product_id === prod.id && it.condition === "GOOD")
                  .reduce((s, it) => s + it.qty, 0),
              0,
            );
          const futureOut = this.documents
            .filter(
              (d) =>
                (d.doc_type === "OUTBOUND" || d.doc_type === "DISPOSAL") &&
                d.doc_status === "CONFIRMED" &&
                d.doc_date >= startDate,
            )
            .reduce(
              (sum, d) =>
                sum +
                d.items
                  .filter((it) => it.product_id === prod.id && it.condition === "GOOD")
                  .reduce((s, it) => s + it.qty, 0),
              0,
            );
          const futureEditAdj = this.movements
            .filter(
              (m) =>
                m.product_id === prod.id &&
                m.movement_type === "RETROACTIVE_COMPENSATION_EDIT" &&
                m.created_at.slice(0, 10) >= startDate,
            )
            .reduce((s, m) => s + m.qty_delta, 0);

          runningQty = Math.max(0, roundQty(prod.on_hand_qty - futureIn + futureOut - futureEditAdj));
          runningCost = roundMoney(prod.avg_cost_price > 0 ? prod.avg_cost_price : prod.default_cost);
          carriedOpenVal = roundMoney(runningQty * runningCost);
        }

        let day = startDate;
        while (day <= endDate) {
          const openQty = runningQty;
          const openVal = carriedOpenVal;
          let inQty = 0;
          let inVal = 0;

          const dayInDocs = this.documents
            .filter(
              (d) =>
                (d.doc_type === "INBOUND" || d.doc_type === "RETURN_IN") &&
                d.doc_status === "CONFIRMED" &&
                d.doc_date === day,
            )
            .sort((a, b) => a.updated_at.localeCompare(b.updated_at));

          for (const d of dayInDocs) {
            for (const it of d.items) {
              if (it.product_id !== prod.id || it.condition !== "GOOD") continue;
              const lineCost =
                typeof it.unit_cost === "number" ? it.unit_cost : prod.default_cost;
              runningCost = calcWeightedAverageCost(runningQty, runningCost, it.qty, lineCost, 0);
              runningQty = roundQty(runningQty + it.qty);
              inQty = roundQty(inQty + it.qty);
              inVal += roundMoney(it.qty * lineCost);
            }
          }

          const outQty = this.documents
            .filter(
              (d) =>
                (d.doc_type === "OUTBOUND" || d.doc_type === "DISPOSAL") &&
                d.doc_status === "CONFIRMED" &&
                d.doc_date === day,
            )
            .reduce(
              (sum, d) =>
                sum +
                d.items
                  .filter((it) => it.product_id === prod.id && it.condition === "GOOD")
                  .reduce((s, it) => s + it.qty, 0),
              0,
            );

          const adjDocsOnDay = new Set(
            this.documents
              .filter((d) => d.doc_type === "ADJUSTMENT" && d.doc_status === "CONFIRMED" && d.doc_date === day)
              .map((d) => d.id),
          );
          const adjQty = this.movements
            .filter(
              (m) =>
                m.product_id === prod.id &&
                m.movement_type === "RETROACTIVE_COMPENSATION_EDIT" &&
                m.document_id !== null &&
                adjDocsOnDay.has(m.document_id),
            )
            .reduce((s, m) => roundQty(s + m.qty_delta), 0);

          const outVal = roundMoney(outQty * runningCost);
          const closeQty = Math.max(0, roundQty(runningQty - outQty + adjQty));
          const closeVal = roundMoney(closeQty * runningCost);

          const existingIdx = this.dailySnapshots.findIndex(
            (s) => s.product_id === prod.id && s.snapshot_date === day,
          );
          const snapRecord: DailyInventorySnapshot = {
            id: existingIdx >= 0 ? this.dailySnapshots[existingIdx]!.id : randomUUID(),
            snapshot_date: day,
            warehouse_id: BINH_AN_WAREHOUSE_ID,
            product_id: prod.id,
            sku_code: prod.sku_code,
            width_cm: prod.width_cm,
            product_name: prod.name,
            unit: prod.unit,
            opening_qty: openQty,
            opening_value: openVal,
            inbound_qty: inQty,
            inbound_value: inVal,
            outbound_qty: outQty,
            outbound_value: outVal,
            closing_qty: closeQty,
            closing_value: closeVal,
            unit_cost: runningCost,
            is_dirty: false,
            computed_at: new Date().toISOString(),
          };
          if (existingIdx >= 0) {
            this.dailySnapshots[existingIdx] = snapRecord;
          } else {
            this.dailySnapshots.push(snapRecord);
          }
          snapshotsUpserted += 1;

          // Guarantee closing(D) == opening(D+1)
          runningQty = closeQty;
          carriedOpenVal = closeVal;
          day = addDays(day, 1);
        }

        prod.avg_cost_price = runningCost;
      }

      for (const job of this.recalcJobs) {
        if (job.status === "QUEUED" && job.effective_from_date >= startDate && job.effective_from_date <= endDate) {
          job.status = "COMPLETED";
          job.completed_at = new Date().toISOString();
        }
      }

      const runRecord: InventoryJobRun = {
        id: randomUUID(),
        warehouse_id: BINH_AN_WAREHOUSE_ID,
        job_name: EOD_JOB_SCHEDULE.job_name,
        schedule_window_tz: `${EOD_JOB_SCHEDULE.timezone} (${EOD_JOB_SCHEDULE.window_start}-${EOD_JOB_SCHEDULE.window_end})`,
        start_date: startDate,
        end_date: endDate,
        status: "COMPLETED",
        products_recalculated: sortedProducts.length,
        snapshots_upserted: snapshotsUpserted,
        triggered_by: actor.userId,
        error_message: null,
        details: { earliest_dirty: earliestDirty ?? null },
        started_at: nowIso,
        finished_at: new Date().toISOString(),
      };
      this.jobRuns.unshift(runRecord);

      return {
        job_run_id: runRecord.id,
        status: "COMPLETED",
        warehouse_id: BINH_AN_WAREHOUSE_ID,
        start_date: startDate,
        end_date: endDate,
        products_recalculated: runRecord.products_recalculated,
        snapshots_upserted: runRecord.snapshots_upserted,
        schedule_window_tz: runRecord.schedule_window_tz,
      };
    } finally {
      this.eodJobLocked = false;
    }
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
      reference_date?: string;
    },
  ): Promise<{ request: RetroactiveApprovalRequest; email_dispatch: RetroactiveEmailDispatch; one_time_token: string }> {
    this.getActorPermissions(actor);
    if (!input.reason || !input.reason.trim()) {
      throw new InventoryError("VALIDATION_ERROR", "Bắt buộc nhập lý do sửa/hủy hồi tố.", 400);
    }

    let entityId: string;
    let entityNo: string;
    let docDate: string;
    let oldValues: Record<string, unknown>;

    if (input.entity_type === "INBOUND" || input.entity_type === "OUTBOUND") {
      const doc = this.documents.find(
        (d) => d.id === input.entity_id || d.document_no === input.entity_id,
      );
      if (!doc) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy chứng từ ${input.entity_id}.`, 404);
      }
      entityId = doc.id;
      entityNo = doc.document_no;
      docDate = doc.doc_date;
      oldValues = {
        document_no: doc.document_no,
        doc_type: doc.doc_type,
        doc_status: doc.doc_status,
        doc_date: doc.doc_date,
        note: doc.note,
        items: doc.items.map((it) => ({
          id: it.id,
          product_id: it.product_id,
          sku_code: it.sku_code,
          qty: it.qty,
          unit_cost: it.unit_cost ?? null,
        })),
      };
    } else {
      const ord = this.orders.find(
        (o) => o.id === input.entity_id || o.order_no === input.entity_id,
      );
      if (!ord) {
        throw new InventoryError("NOT_FOUND", `Không tìm thấy đơn hàng ${input.entity_id}.`, 404);
      }
      entityId = ord.id;
      entityNo = ord.order_no;
      docDate = ord.order_date;
      oldValues = {
        order_no: ord.order_no,
        order_status: ord.order_status,
        order_date: ord.order_date,
        total_amount: ord.total_amount,
      };
    }

    const windowCheck = isWithinOneMonthRetroactiveWindow(docDate, input.reference_date);
    if (!windowCheck.allowed) {
      throw new InventoryError(
        "RETROACTIVE_PERIOD_EXCEEDED",
        `Không thể sửa/hủy chứng từ ${entityNo} ngày ${docDate} vì đã quá thời hạn 1 tháng (giới hạn từ ${windowCheck.cutoffDate} đến ${windowCheck.referenceDate}).`,
        400,
      );
    }

    const { rawToken, tokenHash, expiresAt } = generateOneTimeApprovalToken(24);
    const ownerEmail =
      input.approver_email?.trim() ||
      this.users.find((u) => u.role === "OWNER" && u.status === "ACTIVE")?.email ||
      "owner@binhan.vn";
    const nowIso = new Date().toISOString();

    const record: RetroactiveApprovalRequest & { approval_token_hash: string } = {
      id: randomUUID(),
      entity_type: input.entity_type,
      entity_id: entityId,
      entity_no: entityNo,
      document_date: docDate,
      action_type: input.action_type,
      status: "PENDING_APPROVAL",
      old_values: oldValues,
      new_values: input.new_values ?? {},
      reason: input.reason.trim(),
      approver_email: ownerEmail,
      requested_by: actor.userId,
      approved_by: null,
      approved_at: null,
      rejection_reason: null,
      approval_token_hash: tokenHash,
      token_expires_at: expiresAt,
      token_used_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    this.retroactiveRequests.unshift(record);

    this.recordAudit({
      actor,
      action_type: "RETROACTIVE_REQUEST_CREATED",
      entity_table: "retroactive_approval_requests",
      entity_id: record.id,
      old_values: oldValues,
      new_values: record.new_values,
      reason: record.reason,
    });

    this.dispatchInAppNotificationSafe({
      eventType: "RETROACTIVE_APPROVAL_REQUESTED",
      title: `Yêu cầu sửa/hủy hồi tố ${entityNo}`,
      body: `Chứng từ ngày ${docDate} • Hành động: ${input.action_type} • Lý do: ${record.reason}`,
      entityType: "RETROACTIVE_REQUEST",
      entityId: record.id,
    });

    const emailDispatch = await dispatchRetroactiveApprovalEmail({
      requestId: record.id,
      entityNo: record.entity_no,
      entityType: record.entity_type,
      actionType: record.action_type,
      documentDate: record.document_date,
      reason: record.reason,
      toEmail: ownerEmail,
      rawToken,
    });

    const { approval_token_hash: _hash, ...publicReq } = record;
    return {
      request: structuredClone(publicReq),
      email_dispatch: emailDispatch,
      one_time_token: rawToken,
    };
  }

  public listRetroactiveApprovalRequests(
    actor: ActorContext,
    filter: { status?: string } = {},
  ): RetroactiveApprovalRequest[] {
    this.getActorPermissions(actor);
    return this.retroactiveRequests
      .filter((r) => !filter.status || r.status === filter.status)
      .map((r) => {
        const { approval_token_hash: _h, ...pub } = r;
        return structuredClone(pub);
      });
  }

  public reviewRetroactiveApprovalRequest(
    actor: ActorContext,
    requestId: string,
    input: { decision: "APPROVE" | "REJECT"; token?: string | null; note?: string | null; reference_date?: string },
  ): {
    request: RetroactiveApprovalRequest;
    compensating_document_no: string | null;
    dirty_from_date: string | null;
  } {
    const perms = this.getActorPermissions(actor);
    const req = this.retroactiveRequests.find((r) => r.id === requestId);
    if (!req) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy yêu cầu duyệt hồi tố ${requestId}.`, 404);
    }

    const requiredPerm: PermissionCode =
      req.entity_type === "INBOUND"
        ? "inbound.cancel_approve"
        : req.entity_type === "OUTBOUND"
          ? "outbound.cancel_approve"
          : "orders.cancel_approve";

    if (!hasPermission(perms, requiredPerm)) {
      throw new InventoryError("FORBIDDEN", `Thiếu quyền ${requiredPerm} để duyệt yêu cầu hồi tố.`, 403);
    }

    if (req.status !== "PENDING_APPROVAL") {
      throw new InventoryError("VALIDATION_ERROR", `Yêu cầu ${requestId} đã được xử lý (${req.status}).`, 400);
    }

    if (input.token) {
      const providedHash = hashApprovalToken(input.token);
      if (req.token_used_at || req.approval_token_hash !== providedHash) {
        throw new InventoryError("APPROVAL_TOKEN_INVALID", "Token phê duyệt 1 lần không hợp lệ hoặc đã dùng.", 400);
      }
      if (new Date(req.token_expires_at).getTime() < Date.now()) {
        req.status = "EXPIRED";
        throw new InventoryError("APPROVAL_TOKEN_EXPIRED", "Liên kết phê duyệt đã hết hạn.", 400);
      }
    }

    const nowIso = new Date().toISOString();
    if (input.decision === "REJECT") {
      req.status = "REJECTED";
      req.rejection_reason = input.note?.trim() || "Người duyệt từ chối yêu cầu hồi tố";
      req.approved_by = actor.userId;
      req.approved_at = nowIso;
      req.token_used_at = nowIso;
      req.updated_at = nowIso;
      this.recordAudit({
        actor,
        action_type: "RETROACTIVE_REQUEST_REJECTED",
        entity_table: "retroactive_approval_requests",
        entity_id: req.id,
        old_values: { status: "PENDING_APPROVAL" },
        new_values: { status: "REJECTED" },
        reason: req.rejection_reason,
      });
      const { approval_token_hash: _h, ...pub } = req;
      return { request: structuredClone(pub), compensating_document_no: null, dirty_from_date: null };
    }

    const windowCheck = isWithinOneMonthRetroactiveWindow(req.document_date, input.reference_date);
    if (!windowCheck.allowed) {
      throw new InventoryError(
        "RETROACTIVE_PERIOD_EXCEEDED",
        `Chứng từ ${req.entity_no} ngày ${req.document_date} đã quá giới hạn 1 tháng.`,
        400,
      );
    }

    let compDocNo: string | null = null;
    const affectedProdIds: string[] = [];

    if (req.entity_type === "INBOUND" || req.entity_type === "OUTBOUND") {
      const doc = this.documents.find((d) => d.id === req.entity_id);
      if (doc) {
        compDocNo = `DC-${nowIso.slice(0, 10).replace(/-/g, "")}-${req.id.slice(0, 6)}`;
        const compDocId = randomUUID();
        this.documents.unshift({
          id: compDocId,
          document_no: compDocNo,
          doc_type: "ADJUSTMENT",
          doc_status: "CONFIRMED",
          outbound_reason: null,
          doc_date: req.document_date,
          ref_order_code: null,
          supplier_code: null,
          supplier_name: null,
          external_doc_no: null,
          receiver_name: null,
          pickup_address: null,
          is_leftover_return: false,
          allow_overdraft: false,
          override_reason: null,
          note: `Bút toán bù trừ bất biến cho ${req.action_type} ${req.entity_no}: ${req.reason}`,
          items: [],
          created_by: actor.userId,
          approved_by: actor.userId,
          approved_at: nowIso,
          version: 1,
          updated_at: nowIso,
        });

        for (const it of doc.items) {
          affectedProdIds.push(it.product_id);
          const prod = this.products.find((p) => p.id === it.product_id);
          if (!prod) continue;
          let delta = 0;
          if (req.action_type === "CANCEL") {
            delta = req.entity_type === "INBOUND" ? -it.qty : it.qty;
          } else if (typeof req.new_values.qty === "number") {
            delta =
              req.entity_type === "INBOUND"
                ? roundQty(req.new_values.qty - it.qty)
                : roundQty(it.qty - req.new_values.qty);
          }

          if (delta !== 0) {
            prod.on_hand_qty = Math.max(0, roundQty(prod.on_hand_qty + delta));
            prod.version += 1;
            prod.updated_at = nowIso;
            this.movements.push({
              id: randomUUID(),
              product_id: prod.id,
              sku_code: prod.sku_code,
              document_id: compDocId,
              order_id: null,
              movement_type: `RETROACTIVE_COMPENSATION_${req.action_type}`,
              bucket: "ON_HAND",
              qty_delta: delta,
              unit_cost: it.unit_cost ?? prod.avg_cost_price,
              balance_after: prod.on_hand_qty,
              created_by: actor.userId,
              created_at: nowIso,
            });
          }

          if (req.action_type === "EDIT" && typeof req.new_values.unit_cost === "number") {
            it.unit_cost = roundMoney(req.new_values.unit_cost);
          }
        }

        if (req.action_type === "CANCEL") {
          doc.doc_status = "CANCELLED";
          doc.note = `${doc.note ?? ""} [Hủy hồi tố đã duyệt: ${compDocNo}]`.trim();
        }
      }
    } else {
      const ord = this.orders.find((o) => o.id === req.entity_id);
      if (ord) {
        affectedProdIds.push(...ord.items.map((i) => i.product_id));
        if (req.action_type === "CANCEL") {
          ord.order_status = "CANCELLED";
          ord.cancel_reason = req.reason;
        }
      }
    }

    // Mark daily snapshots is_dirty = true from req.document_date onward
    for (const s of this.dailySnapshots) {
      if (s.snapshot_date >= req.document_date) {
        s.is_dirty = true;
      }
    }
    for (const pid of new Set(affectedProdIds)) {
      const exists = this.dailySnapshots.some(
        (s) => s.product_id === pid && s.snapshot_date === req.document_date,
      );
      if (!exists) {
        const prod = this.products.find((p) => p.id === pid);
        if (prod) {
          this.dailySnapshots.push({
            id: randomUUID(),
            snapshot_date: req.document_date,
            warehouse_id: BINH_AN_WAREHOUSE_ID,
            product_id: prod.id,
            sku_code: prod.sku_code,
            width_cm: prod.width_cm,
            product_name: prod.name,
            unit: prod.unit,
            opening_qty: 0,
            opening_value: 0,
            inbound_qty: 0,
            inbound_value: 0,
            outbound_qty: 0,
            outbound_value: 0,
            closing_qty: 0,
            closing_value: 0,
            unit_cost: prod.avg_cost_price,
            is_dirty: true,
            computed_at: nowIso,
          });
        }
      }
    }

    this.recalcJobs.unshift({
      id: randomUUID(),
      trigger_document_id: req.entity_type === "ORDER" ? null : req.entity_id,
      effective_from_date: req.document_date,
      status: "QUEUED",
      requested_by: actor.userId,
      reason: `Đã duyệt yêu cầu hồi tố ${req.entity_no} — chờ job cuối ngày 22:00-23:59 UTC+7`,
      created_at: nowIso,
      completed_at: null,
    });

    req.status = "APPROVED";
    req.approved_by = actor.userId;
    req.approved_at = nowIso;
    req.token_used_at = nowIso;
    req.updated_at = nowIso;

    this.recordAudit({
      actor,
      action_type: "RETROACTIVE_REQUEST_APPROVED",
      entity_table: "retroactive_approval_requests",
      entity_id: req.id,
      old_values: req.old_values,
      new_values: {
        status: "APPROVED",
        compensating_document_no: compDocNo,
        dirty_from_date: req.document_date,
        new_values: req.new_values,
      },
      reason: input.note?.trim() || req.reason,
    });

    this.cache.invalidateOnMutation({
      type: "inbound.retroactive_recalc_queued",
      entityId: req.id,
      entityKey: `retro:${req.id}`,
      prefixes: ["nxt", "products", "inbound", "outbound", "orders"],
      version: Date.now(),
      updated_at: nowIso,
    });

    const { approval_token_hash: _h, ...pub } = req;
    return {
      request: structuredClone(pub),
      compensating_document_no: compDocNo,
      dirty_from_date: req.document_date,
    };
  }

  public getMenuVisibilityConfig(): { map: MenuVisibilityMap; items: MenuVisibilityItem[] } {
    const raw: Partial<Record<MenuKey, boolean>> = {};
    const nowIso = new Date().toISOString();
    const items: MenuVisibilityItem[] = MENU_DEFINITIONS.map((def) => {
      const entry = this.menuVisibility.get(def.key);
      const isVisible = def.locked ? true : (entry?.is_visible ?? true);
      raw[def.key] = isVisible;
      return {
        menu_key: def.key,
        label_vi: def.labelVi,
        label_en: def.labelEn,
        is_visible: isVisible,
        locked: def.locked,
        updated_by: entry?.updated_by ?? null,
        updated_at: entry?.updated_at ?? nowIso,
      };
    });
    return {
      map: normalizeMenuVisibilityMap(raw),
      items,
    };
  }

  public updateMenuVisibilityConfig(
    actor: ActorContext,
    input: MenuVisibilityUpdateInput,
  ): { map: MenuVisibilityMap; items: MenuVisibilityItem[] } {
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

    const oldValues: Record<string, boolean> = {};
    const newValues: Record<string, boolean> = {};
    const nowIso = new Date().toISOString();
    const updatedBy = actor.sysAdminUsername ?? actor.userId ?? "sysadmin";

    for (const k of keys) {
      const nextVal = LOCKED_MENU_KEYS.has(k) ? true : Boolean(input.updates[k]);
      const prev = this.menuVisibility.get(k)?.is_visible ?? true;
      oldValues[k] = prev;
      newValues[k] = nextVal;
      this.menuVisibility.set(k, {
        is_visible: nextVal,
        updated_by: updatedBy,
        updated_at: nowIso,
      });
    }

    this.recordAudit({
      actor,
      action_type: "MENU_VISIBILITY_UPDATED",
      entity_table: "menu_visibility_config",
      entity_id: "menu_visibility_config",
      old_values: oldValues,
      new_values: newValues,
      reason: input.reason?.trim() || "SysAdmin cập nhật cấu hình hiển thị menu trái",
    });

    this.cache.invalidateOnMutation({
      type: "menu_visibility.updated",
      entityId: "menu_visibility_config",
      entityKey: "menu_visibility_config",
      prefixes: ["menu_visibility", "sys_config"],
      version: Date.now(),
      updated_at: nowIso,
    });

    return this.getMenuVisibilityConfig();
  }

  // ---------------------------------------------------------------------------
  // 10. FR-NOTI: In-App Notification Center & Role Recipient Matrix (No Web Push)
  // ---------------------------------------------------------------------------
  public listNotifications(
    actor: ActorContext,
    filter: { unread_only?: boolean; limit?: number } = {},
  ): NotificationListPayload {
    // Validate active session (non-sysadmin must be ACTIVE)
    this.getActorPermissions(actor);
    const limit = Math.min(Math.max(Number(filter.limit ?? 50) || 50, 1), 200);
    const mine = this.notifications.filter((n) =>
      actor.isSysAdmin
        ? true
        : n.recipient_user_id === actor.userId,
    );
    const unreadCount = mine.filter((n) => !n.is_read).length;
    const filtered = filter.unread_only ? mine.filter((n) => !n.is_read) : mine;
    return {
      items: filtered.slice(0, limit).map((n) => structuredClone(n)),
      unread_count: unreadCount,
    };
  }

  public markNotificationRead(actor: ActorContext, notificationId: string): NotificationRecord {
    this.getActorPermissions(actor);
    const target = this.notifications.find(
      (n) =>
        n.id === notificationId &&
        (actor.isSysAdmin || n.recipient_user_id === actor.userId),
    );
    if (!target) {
      throw new InventoryError("NOT_FOUND", `Không tìm thấy thông báo ${notificationId}.`, 404);
    }
    if (!target.is_read) {
      target.is_read = true;
      target.read_at = new Date().toISOString();
    }
    return structuredClone(target);
  }

  public markAllNotificationsRead(actor: ActorContext): { updated_count: number } {
    this.getActorPermissions(actor);
    const now = new Date().toISOString();
    let count = 0;
    for (const n of this.notifications) {
      if ((actor.isSysAdmin || n.recipient_user_id === actor.userId) && !n.is_read) {
        n.is_read = true;
        n.read_at = now;
        count += 1;
      }
    }
    return { updated_count: count };
  }

  public getNotificationRules(): NotificationRulesPayload {
    const roles = [...RBAC_ROLES, ...this.customRoles].map((r) => ({
      key: r.key,
      labelVi: r.labelVi,
      labelEn: r.labelEn,
    }));
    return {
      events: NOTIFICATION_EVENT_DEFINITIONS.map((e) => ({ ...e, default_roles: [...e.default_roles] })),
      roles,
      matrix: normalizeNotificationRoleMatrix(this.notificationRoleMatrix),
      updated_at: this.notificationRulesMeta.updated_at,
      updated_by: this.notificationRulesMeta.updated_by,
    };
  }

  public updateNotificationRules(
    actor: ActorContext,
    input: UpdateNotificationRulesInput,
  ): NotificationRulesPayload {
    const isSysAdmin =
      Boolean(actor.isSysAdmin) ||
      actor.userId === "sysadmin" ||
      String(actor.role).toUpperCase() === "SYSADMIN";
    if (!isSysAdmin) {
      this.assertPerm(actor, "users.manage");
    }

    const oldMatrix = structuredClone(this.notificationRoleMatrix);
    const merged: Partial<Record<string, readonly string[]>> = {
      ...this.notificationRoleMatrix,
      ...input.matrix,
    };
    const normalized = normalizeNotificationRoleMatrix(merged);
    const nowIso = new Date().toISOString();
    const updatedBy = actor.sysAdminUsername ?? actor.userId ?? "sysadmin";

    this.notificationRoleMatrix = normalized;
    this.notificationRulesMeta = { updated_at: nowIso, updated_by: updatedBy };

    this.recordAudit({
      actor,
      action_type: "NOTIFICATION_RULES_UPDATED",
      entity_table: "notification_role_rules",
      entity_id: "notification_role_rules",
      old_values: oldMatrix as unknown as Record<string, unknown>,
      new_values: normalized as unknown as Record<string, unknown>,
      reason: input.reason?.trim() || "Cập nhật ma trận người nhận thông báo theo vai trò",
    });

    this.cache.invalidateOnMutation({
      type: "notification_rules.updated",
      entityId: "notification_role_rules",
      entityKey: "notification_role_rules",
      prefixes: ["notifications", "sys_config"],
      version: Date.now(),
      updated_at: nowIso,
    });

    return this.getNotificationRules();
  }

  // ---------------------------------------------------------------------------
  // BRD Section 14.2 (FR-SYS-DEMO): Demo Data Management & Safe Cleanup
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

  private isDemoToolsLocked(): boolean {
    const raw = this.sysConfig.get("demo_tools_locked")?.config_value ?? "false";
    return raw.trim().toLowerCase() === "true";
  }

  private computeDemoCounts(): DemoTableCounts {
    const demoProducts = this.products.filter((p) => p.is_demo === true);
    const demoProductIds = new Set(demoProducts.map((p) => p.id));
    const demoLocations = this.locations.filter((l) => l.is_demo === true);
    const demoOrders = this.orders.filter((o) => o.is_demo === true);
    const demoOrderIds = new Set(demoOrders.map((o) => o.id));
    const demoDocs = this.documents.filter((d) => d.is_demo === true);
    const demoDocIds = new Set(demoDocs.map((d) => d.id));

    const demoOrderItemsCount = demoOrders.reduce((sum, o) => sum + o.items.length, 0);
    const demoDocItemsCount = demoDocs.reduce((sum, d) => sum + d.items.length, 0);
    const demoMovementsCount = this.movements.filter(
      (m) =>
        m.is_demo === true ||
        demoProductIds.has(m.product_id) ||
        (m.document_id !== null && demoDocIds.has(m.document_id)) ||
        (m.order_id !== null && demoOrderIds.has(m.order_id)),
    ).length;
    const demoHoldsCount = this.disposalHoldLots.filter(
      (h) => h.is_demo === true || demoProductIds.has(h.product_id) || demoDocIds.has(h.source_outbound_id),
    ).length;
    const demoNotificationsCount = this.notifications.filter((n) => n.is_demo === true).length;
    const demoSnapshotsCount = this.dailySnapshots.filter((s) => demoProductIds.has(s.product_id)).length;
    const demoRefundsCount = this.refunds.filter((r) => demoOrderIds.has(r.order_id)).length;

    return {
      products: demoProducts.length,
      storage_locations: demoLocations.length,
      stock_balances: demoProducts.length,
      orders: demoOrders.length,
      order_items: demoOrderItemsCount,
      inventory_documents: demoDocs.length,
      inventory_document_items: demoDocItemsCount,
      stock_movements: demoMovementsCount,
      disposal_hold_lots: demoHoldsCount,
      notifications: demoNotificationsCount,
      daily_inventory_snapshots: demoSnapshotsCount,
      refunds: demoRefundsCount,
    };
  }

  private sumDemoCounts(counts: DemoTableCounts): number {
    return (
      counts.products +
      counts.storage_locations +
      counts.stock_balances +
      counts.orders +
      counts.order_items +
      counts.inventory_documents +
      counts.inventory_document_items +
      counts.stock_movements +
      counts.disposal_hold_lots +
      counts.notifications +
      counts.daily_inventory_snapshots +
      counts.refunds
    );
  }

  public previewDemoData(actor: ActorContext): DemoDataPreview {
    this.assertStrictSysAdmin(actor);
    const counts = this.computeDemoCounts();
    return {
      tenant_id: this.tenantId,
      demo_tools_locked: this.isDemoToolsLocked(),
      total_rows: this.sumDemoCounts(counts),
      counts,
    };
  }

  public setDemoToolsLocked(
    actor: ActorContext,
    locked: boolean,
    reason?: string | null,
  ): DemoLockUpdateResult {
    this.assertStrictSysAdmin(actor);
    const prevLocked = this.isDemoToolsLocked();
    const nowIso = new Date().toISOString();
    const prevEntry = this.sysConfig.get("demo_tools_locked");
    this.sysConfig.set("demo_tools_locked", {
      config_key: "demo_tools_locked",
      config_value: locked ? "true" : "false",
      description:
        prevEntry?.description ??
        "Khóa công cụ khởi tạo & xóa dữ liệu demo sau khi Go-live (true/false)",
      updated_at: nowIso,
    });

    this.recordAudit({
      actor,
      action_type: locked ? "DEMO_TOOLS_LOCKED" : "DEMO_TOOLS_UNLOCKED",
      entity_table: "sys_config",
      entity_id: "demo_tools_locked",
      old_values: { demo_tools_locked: prevLocked },
      new_values: { demo_tools_locked: locked, tenant_id: this.tenantId },
      reason:
        reason?.trim() ||
        (locked
          ? "Khóa công cụ dữ liệu Demo sau Go-live (FR-SYS-DEMO)"
          : "Mở khóa công cụ dữ liệu Demo (FR-SYS-DEMO)"),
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

  public seedDemoData(actor: ActorContext, reason?: string | null): DemoSeedResult {
    this.assertStrictSysAdmin(actor);
    if (this.isDemoToolsLocked()) {
      throw new InventoryError(
        "DEMO_TOOLS_LOCKED",
        "Công cụ dữ liệu Demo đang bị khóa (demo_tools_locked = TRUE). Vui lòng mở khóa trong /sysadmin nếu cần thao tác.",
        409,
      );
    }

    const nowIso = new Date().toISOString();
    const today = getVietnamTodayIso();
    const dMinus1 = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
    const dMinus3 = new Date(Date.now() - 3 * 86400_000).toISOString().slice(0, 10);

    const ownerUser =
      this.users.find((u) => u.status === "ACTIVE" && (u.role === "OWNER" || u.role === "ADMIN")) ??
      this.users.find((u) => u.status === "ACTIVE") ??
      null;
    const mgrUser =
      this.users.find((u) => u.status === "ACTIVE" && u.role === "WAREHOUSE_MANAGER") ?? ownerUser;
    const staffUser =
      this.users.find((u) => u.status === "ACTIVE" && u.role === "WAREHOUSE_STAFF") ?? mgrUser;
    const salesUser =
      this.users.find((u) => u.status === "ACTIVE" && u.role === "SALES") ?? ownerUser;

    const uOwner = ownerUser?.id ?? actor.userId;
    const uMgr = mgrUser?.id ?? uOwner;
    const uStaff = staffUser?.id ?? uMgr;
    const uSales = salesUser?.id ?? uOwner;

    const inserted: DemoTableCounts = {
      products: 0,
      storage_locations: 0,
      stock_balances: 0,
      orders: 0,
      order_items: 0,
      inventory_documents: 0,
      inventory_document_items: 0,
      stock_movements: 0,
      disposal_hold_lots: 0,
      notifications: 0,
      daily_inventory_snapshots: 0,
      refunds: 0,
    };

    // 1. Demo Storage Locations
    const demoLocSpecs: Array<{ id: string; code: string; name: string }> = [
      { id: "demo-loc-ba01", code: "DEMO-BA01-1-280", name: "Vị trí demo DEMO-BA01-1-280" },
      { id: "demo-loc-ba02", code: "DEMO-BA02-12-320", name: "Vị trí demo DEMO-BA02-12-320" },
      { id: "demo-loc-ba03", code: "DEMO-BA03-2-280", name: "Vị trí demo DEMO-BA03-2-280" },
      { id: "demo-loc-ba04", code: "DEMO-BA04-5-320", name: "Vị trí demo DEMO-BA04-5-320" },
    ];
    for (const loc of demoLocSpecs) {
      if (!this.locations.some((l) => l.location_code === loc.code)) {
        this.locations.push({
          location_id: loc.id,
          warehouse_id: BINH_AN_WAREHOUSE_ID,
          location_code: loc.code,
          location_type: "SKU_LOCATION",
          aisle: null,
          rack: null,
          bin: null,
          name: loc.name,
          is_active: true,
          is_demo: true,
        });
        inserted.storage_locations += 1;
      }
    }
    const defaultLoc = this.locations.find((l) => l.location_code === "DEFAULT") ?? this.locations[0];

    // 2. Scenario 1: 5 Demo Products (4 FABRIC + 1 ACCESSORY)
    const demoProductsSpec: Product[] = [
      {
        id: "demo-prod-ba01-1",
        sku_code: "DEMO-BA01-1",
        width_cm: 280,
        raw_spec_label: "DEMO-BA01-1-280cm",
        name: "Vải Cotton Cản Sáng Demo – Trắng Kem",
        item_type: "FABRIC",
        category: "Vải rèm cản sáng",
        color_code: "1",
        color_name: "Trắng kem",
        color_hex: "#f5f0e6",
        composition: "100% Polyester",
        description: "Dữ liệu mẫu demo: vải rèm cản sáng khổ 280cm.",
        pack_spec: "Cây 50m",
        unit: "m",
        conversion_factor: 1,
        default_location_id: "demo-loc-ba01",
        location_code: "DEMO-BA01-1-280",
        min_stock_qty: 20,
        default_cost: 85000,
        avg_cost_price: 85000,
        sale_price: 120000,
        on_hand_qty: 150,
        reserved_qty: 0,
        damaged_qty: 0,
        unit_conversions: [],
        attributes: {},
        supports_odd_lot_disposal: true,
        status: "ACTIVE",
        version: 1,
        updated_at: nowIso,
        is_demo: true,
      },
      {
        id: "demo-prod-ba02-12",
        sku_code: "DEMO-BA02-12",
        width_cm: 320,
        raw_spec_label: "DEMO-BA02-12-320+-5cm",
        name: "Vải Gấm Rèm Demo – Xám Ghi",
        item_type: "FABRIC",
        category: "Vải gấm cao cấp",
        color_code: "12",
        color_name: "Xám ghi",
        color_hex: "#64748b",
        composition: "100% Polyester dệt 3 lớp",
        description: "Dữ liệu mẫu demo: vải gấm khổ 320cm ±5cm.",
        pack_spec: "Cây 40m",
        unit: "m",
        conversion_factor: 1,
        default_location_id: "demo-loc-ba02",
        location_code: "DEMO-BA02-12-320",
        min_stock_qty: 20,
        default_cost: 130000,
        avg_cost_price: 130000,
        sale_price: 175000,
        on_hand_qty: 120,
        reserved_qty: 30,
        damaged_qty: 0,
        unit_conversions: [],
        attributes: { tolerance_note: "±5cm" },
        supports_odd_lot_disposal: true,
        status: "ACTIVE",
        version: 1,
        updated_at: nowIso,
        is_demo: true,
      },
      {
        id: "demo-prod-ba03-2",
        sku_code: "DEMO-BA03-2",
        width_cm: 280,
        raw_spec_label: "DEMO-BA03-2-280cm",
        name: "Vải Linen Chống Nắng Demo – Be Sáng",
        item_type: "FABRIC",
        category: "Vải Linen tự nhiên",
        color_code: "2",
        color_name: "Be sáng",
        color_hex: "#e7dcc8",
        composition: "Linen pha Polyester",
        description: "Dữ liệu mẫu demo: vải linen khổ 280cm có mẫu khúc chờ hủy < 1m.",
        pack_spec: "Cây 50m",
        unit: "m",
        conversion_factor: 1,
        default_location_id: "demo-loc-ba03",
        location_code: "DEMO-BA03-2-280",
        min_stock_qty: 15,
        default_cost: 115000,
        avg_cost_price: 115000,
        sale_price: 155000,
        on_hand_qty: 79.35,
        reserved_qty: 0,
        damaged_qty: 0.65,
        unit_conversions: [],
        attributes: {},
        supports_odd_lot_disposal: true,
        status: "ACTIVE",
        version: 1,
        updated_at: nowIso,
        is_demo: true,
      },
      {
        id: "demo-prod-ba04-5",
        sku_code: "DEMO-BA04-5",
        width_cm: 320,
        raw_spec_label: "DEMO-BA04-5-320cm",
        name: "Vải Voan Mịn Demo – Trắng Sữa",
        item_type: "FABRIC",
        category: "Vải voan trang trí",
        color_code: "5",
        color_name: "Trắng sữa",
        color_hex: "#f8fafc",
        composition: "100% Voan mềm",
        description: "Dữ liệu mẫu demo: vải voan khổ 320cm cho phiếu nhập nháp.",
        pack_spec: "Cây 50m",
        unit: "m",
        conversion_factor: 1,
        default_location_id: "demo-loc-ba04",
        location_code: "DEMO-BA04-5-320",
        min_stock_qty: 15,
        default_cost: 65000,
        avg_cost_price: 65000,
        sale_price: 95000,
        on_hand_qty: 80,
        reserved_qty: 0,
        damaged_qty: 0,
        unit_conversions: [],
        attributes: {},
        supports_odd_lot_disposal: true,
        status: "ACTIVE",
        version: 1,
        updated_at: nowIso,
        is_demo: true,
      },
      {
        id: "demo-prod-pk01",
        sku_code: "DEMO-PK01",
        width_cm: null,
        raw_spec_label: null,
        name: "Thanh Ray Nhôm Trắng 2.4m (Demo)",
        item_type: "ACCESSORY",
        category: "Thanh ray & phụ kiện treo",
        color_code: null,
        color_name: "Trắng sơn tĩnh điện",
        color_hex: "#cbd5e1",
        composition: "Nhôm định hình",
        description: "Dữ liệu mẫu demo: phụ kiện không hỗ trợ xuất hủy vải lẻ.",
        pack_spec: "Hộp 10 cây",
        unit: "cây",
        conversion_factor: 10,
        default_location_id: defaultLoc?.location_id ?? null,
        location_code: defaultLoc?.location_code ?? "DEFAULT",
        min_stock_qty: 10,
        default_cost: 110000,
        avg_cost_price: 110000,
        sale_price: 160000,
        on_hand_qty: 60,
        reserved_qty: 6,
        damaged_qty: 0,
        unit_conversions: [],
        attributes: { length_m: 2.4, box_qty: 10 },
        supports_odd_lot_disposal: false,
        status: "ACTIVE",
        version: 1,
        updated_at: nowIso,
        is_demo: true,
      },
    ];

    for (const p of demoProductsSpec) {
      const exists = this.products.some(
        (cur) => cur.sku_code === p.sku_code && (cur.width_cm ?? 0) === (p.width_cm ?? 0),
      );
      if (!exists) {
        this.products.push(structuredClone(p));
        inserted.products += 1;
        inserted.stock_balances += 1;
      }
    }

    // 3. Scenario 2: GRN 1 (CONFIRMED) & GRN 2 (DRAFT)
    if (!this.documents.some((d) => d.document_no === "DEMO-PN001")) {
      const grnConf: InventoryDocumentRecord = {
        id: "demo-grn-001",
        document_no: "DEMO-PN001",
        doc_type: "INBOUND",
        doc_status: "CONFIRMED",
        outbound_reason: null,
        doc_date: dMinus3,
        ref_order_code: null,
        supplier_code: "NCC-01",
        supplier_name: "Nhà máy Dệt Minh Khai (Demo)",
        external_doc_no: "DEMO-HD001",
        receiver_name: null,
        pickup_address: null,
        is_disposal: false,
        is_leftover_return: false,
        allow_overdraft: false,
        override_reason: null,
        note: "Phiếu nhập đầu kỳ demo tạo tồn kho ban đầu cho 5 SKU DEMO.",
        items: [
          {
            id: "demo-grn-001-i1",
            product_id: "demo-prod-ba01-1",
            sku_code: "DEMO-BA01-1",
            product_name: "Vải Cotton Cản Sáng Demo – Trắng Kem",
            color_name: "Trắng kem",
            pack_spec: "Cây 50m",
            unit: "m",
            qty: 150,
            unit_cost: 85000,
            condition: "GOOD",
            supports_odd_lot_disposal: true,
            note: "3 cây nguyên",
            is_demo: true,
          },
          {
            id: "demo-grn-001-i2",
            product_id: "demo-prod-ba02-12",
            sku_code: "DEMO-BA02-12",
            product_name: "Vải Gấm Rèm Demo – Xám Ghi",
            color_name: "Xám ghi",
            pack_spec: "Cây 40m",
            unit: "m",
            qty: 120,
            unit_cost: 130000,
            condition: "GOOD",
            supports_odd_lot_disposal: true,
            note: "3 cây nguyên",
            is_demo: true,
          },
          {
            id: "demo-grn-001-i3",
            product_id: "demo-prod-ba03-2",
            sku_code: "DEMO-BA03-2",
            product_name: "Vải Linen Chống Nắng Demo – Be Sáng",
            color_name: "Be sáng",
            pack_spec: "Cây 50m",
            unit: "m",
            qty: 100,
            unit_cost: 115000,
            condition: "GOOD",
            supports_odd_lot_disposal: true,
            note: "2 cây nguyên",
            is_demo: true,
          },
          {
            id: "demo-grn-001-i4",
            product_id: "demo-prod-ba04-5",
            sku_code: "DEMO-BA04-5",
            product_name: "Vải Voan Mịn Demo – Trắng Sữa",
            color_name: "Trắng sữa",
            pack_spec: "Cây 50m",
            unit: "m",
            qty: 80,
            unit_cost: 65000,
            condition: "GOOD",
            supports_odd_lot_disposal: true,
            note: "Nhập đầu kỳ",
            is_demo: true,
          },
          {
            id: "demo-grn-001-i5",
            product_id: "demo-prod-pk01",
            sku_code: "DEMO-PK01",
            product_name: "Thanh Ray Nhôm Trắng 2.4m (Demo)",
            color_name: "Trắng sơn tĩnh điện",
            pack_spec: "Hộp 10 cây",
            unit: "cây",
            qty: 60,
            unit_cost: 110000,
            condition: "GOOD",
            supports_odd_lot_disposal: false,
            note: "6 hộp",
            is_demo: true,
          },
        ],
        created_by: uStaff,
        confirmed_by: uMgr,
        approved_by: uMgr,
        approved_at: nowIso,
        version: 1,
        updated_at: nowIso,
        is_demo: true,
      };
      this.documents.unshift(grnConf);
      inserted.inventory_documents += 1;
      inserted.inventory_document_items += grnConf.items.length;

      for (const it of grnConf.items) {
        this.movements.push({
          id: randomUUID(),
          product_id: it.product_id,
          sku_code: it.sku_code,
          document_id: grnConf.id,
          order_id: null,
          movement_type: "INBOUND",
          bucket: "ON_HAND",
          qty_delta: it.qty,
          unit_cost: it.unit_cost ?? null,
          balance_after: it.qty,
          created_by: uMgr,
          created_at: nowIso,
          is_demo: true,
        });
        inserted.stock_movements += 1;
      }
    }

    if (!this.documents.some((d) => d.document_no === "DEMO-PN002")) {
      const grnDraft: InventoryDocumentRecord = {
        id: "demo-grn-002",
        document_no: "DEMO-PN002",
        doc_type: "INBOUND",
        doc_status: "DRAFT",
        outbound_reason: null,
        doc_date: today,
        ref_order_code: null,
        supplier_code: "NCC-02",
        supplier_name: "Công ty Vải Á Châu (Demo)",
        external_doc_no: "DEMO-HD002",
        receiver_name: null,
        pickup_address: null,
        is_disposal: false,
        is_leftover_return: false,
        allow_overdraft: false,
        override_reason: null,
        note: "Phiếu nhập nháp (DRAFT) — sẵn sàng demo sửa, xóa hoặc xác nhận nhập kho.",
        items: [
          {
            id: "demo-grn-002-i1",
            product_id: "demo-prod-ba04-5",
            sku_code: "DEMO-BA04-5",
            product_name: "Vải Voan Mịn Demo – Trắng Sữa",
            color_name: "Trắng sữa",
            pack_spec: "Cây 50m",
            unit: "m",
            qty: 40,
            unit_cost: 68000,
            condition: "GOOD",
            supports_odd_lot_disposal: true,
            note: "Lô nhập bổ sung",
            is_demo: true,
          },
          {
            id: "demo-grn-002-i2",
            product_id: "demo-prod-pk01",
            sku_code: "DEMO-PK01",
            product_name: "Thanh Ray Nhôm Trắng 2.4m (Demo)",
            color_name: "Trắng sơn tĩnh điện",
            pack_spec: "Hộp 10 cây",
            unit: "cây",
            qty: 20,
            unit_cost: 112000,
            condition: "GOOD",
            supports_odd_lot_disposal: false,
            note: "2 hộp phụ kiện",
            is_demo: true,
          },
        ],
        created_by: uStaff,
        confirmed_by: null,
        approved_by: null,
        approved_at: null,
        version: 1,
        updated_at: nowIso,
        is_demo: true,
      };
      this.documents.unshift(grnDraft);
      inserted.inventory_documents += 1;
      inserted.inventory_document_items += grnDraft.items.length;
    }

    // 4. Scenario 3: Order DRAFT (DEMO-DH001)
    if (!this.orders.some((o) => o.order_no === "DEMO-DH001")) {
      const ordDraft: OrderRecord = {
        id: "demo-ord-001",
        order_no: "DEMO-DH001",
        order_date: today,
        delivery_date: null,
        payment_date: null,
        order_status: "DRAFT",
        fulfillment_status: "UNFULFILLED",
        payment_status: "UNPAID",
        customer_name: "Công ty Nội Thất Hoàng Gia (Demo)",
        customer_phone: "0908 100 201",
        customer_email: "demo.hoanggia@example.com",
        delivery_address: "18 Thảo Điền, TP. Thủ Đức, TP.HCM",
        pickup_address: "199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM",
        salesperson_name: "Nguyễn Ngọc Anh Tuấn",
        bank_account_info: "5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng",
        payment_method: "BANK_TRANSFER",
        discount_pct: 0,
        vat_pct: 0,
        shipping_fee: 50000,
        subtotal_amount: 3640000,
        discount_amount: 0,
        vat_amount: 0,
        total_amount: 3690000,
        cancel_reason: null,
        has_outbound: false,
        linked_outbound_id: null,
        linked_outbound_no: null,
        items: [
          {
            id: "demo-ord-001-i1",
            product_id: "demo-prod-ba01-1",
            sku_code: "DEMO-BA01-1",
            product_name: "Vải Cotton Cản Sáng Demo – Trắng Kem",
            color_name: "Trắng kem",
            pack_spec: "Cây 50m",
            unit: "m",
            sets_qty: 4,
            qty: 25,
            unit_price: 120000,
            total_price: 3000000,
            note: "Sẵn sàng bấm Xác nhận đơn để kiểm tra FLOOR_METER & sinh phiếu xuất DRAFT",
            is_demo: true,
          },
          {
            id: "demo-ord-001-i2",
            product_id: "demo-prod-pk01",
            sku_code: "DEMO-PK01",
            product_name: "Thanh Ray Nhôm Trắng 2.4m (Demo)",
            color_name: "Trắng sơn tĩnh điện",
            pack_spec: "Hộp 10 cây",
            unit: "cây",
            sets_qty: 0,
            qty: 4,
            unit_price: 160000,
            total_price: 640000,
            note: "Kèm bát treo tiêu chuẩn",
            is_demo: true,
          },
        ],
        created_by: uSales,
        confirmed_by: null,
        confirmed_at: null,
        version: 1,
        updated_at: nowIso,
        is_demo: true,
      };
      this.orders.unshift(ordDraft);
      inserted.orders += 1;
      inserted.order_items += ordDraft.items.length;
    }

    // 5. Scenario 4: Order CONFIRMED (DEMO-DH002) + linked DRAFT SALE Outbound Slip (DEMO-PX001)
    if (!this.orders.some((o) => o.order_no === "DEMO-DH002")) {
      const ordConf: OrderRecord = {
        id: "demo-ord-002",
        order_no: "DEMO-DH002",
        order_date: today,
        delivery_date: null,
        payment_date: null,
        order_status: "CONFIRMED",
        fulfillment_status: "UNFULFILLED",
        payment_status: "UNPAID",
        customer_name: "Rèm Cửa Minh Khang (Demo)",
        customer_phone: "0912 200 302",
        customer_email: "demo.minhkhang@example.com",
        delivery_address: "45 Nguyễn Văn Trỗi, Phú Nhuận, TP.HCM",
        pickup_address: "199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM",
        salesperson_name: "Nguyễn Ngọc Anh Tuấn",
        bank_account_info: "5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng",
        payment_method: "BANK_TRANSFER",
        discount_pct: 0,
        vat_pct: 0,
        shipping_fee: 0,
        subtotal_amount: 6210000,
        discount_amount: 0,
        vat_amount: 0,
        total_amount: 6210000,
        cancel_reason: null,
        has_outbound: true,
        linked_outbound_id: "demo-gin-001",
        linked_outbound_no: "DEMO-PX001",
        items: [
          {
            id: "demo-ord-002-i1",
            product_id: "demo-prod-ba02-12",
            sku_code: "DEMO-BA02-12",
            product_name: "Vải Gấm Rèm Demo – Xám Ghi",
            color_name: "Xám ghi",
            pack_spec: "Cây 40m",
            unit: "m",
            sets_qty: 5,
            qty: 30,
            unit_price: 175000,
            total_price: 5250000,
            note: "Có thể tick khúc dư chờ hủy khi xác nhận xuất kho",
            is_demo: true,
          },
          {
            id: "demo-ord-002-i2",
            product_id: "demo-prod-pk01",
            sku_code: "DEMO-PK01",
            product_name: "Thanh Ray Nhôm Trắng 2.4m (Demo)",
            color_name: "Trắng sơn tĩnh điện",
            pack_spec: "Hộp 10 cây",
            unit: "cây",
            sets_qty: 0,
            qty: 6,
            unit_price: 160000,
            total_price: 960000,
            note: "Phụ kiện không bật checkbox khúc dư hủy",
            is_demo: true,
          },
        ],
        created_by: uSales,
        confirmed_by: uOwner,
        confirmed_at: nowIso,
        version: 1,
        updated_at: nowIso,
        is_demo: true,
      };
      this.orders.unshift(ordConf);
      inserted.orders += 1;
      inserted.order_items += ordConf.items.length;

      this.movements.push(
        {
          id: randomUUID(),
          product_id: "demo-prod-ba02-12",
          sku_code: "DEMO-BA02-12",
          document_id: null,
          order_id: ordConf.id,
          movement_type: "ORDER_CONFIRMED_RESERVE",
          bucket: "RESERVED",
          qty_delta: 30,
          unit_cost: 130000,
          balance_after: 30,
          created_by: uOwner,
          created_at: nowIso,
          is_demo: true,
        },
        {
          id: randomUUID(),
          product_id: "demo-prod-pk01",
          sku_code: "DEMO-PK01",
          document_id: null,
          order_id: ordConf.id,
          movement_type: "ORDER_CONFIRMED_RESERVE",
          bucket: "RESERVED",
          qty_delta: 6,
          unit_cost: 110000,
          balance_after: 6,
          created_by: uOwner,
          created_at: nowIso,
          is_demo: true,
        },
      );
      inserted.stock_movements += 2;

      if (!this.documents.some((d) => d.document_no === "DEMO-PX001")) {
        const ginDraft: InventoryDocumentRecord = {
          id: "demo-gin-001",
          document_no: "DEMO-PX001",
          doc_type: "OUTBOUND",
          doc_status: "DRAFT",
          outbound_reason: "SALE",
          doc_date: today,
          source_order_id: ordConf.id,
          source_order_code: ordConf.order_no,
          ref_order_code: ordConf.order_no,
          supplier_code: null,
          supplier_name: null,
          external_doc_no: null,
          receiver_name: ordConf.customer_name,
          pickup_address: "Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM",
          is_disposal: false,
          is_leftover_return: false,
          allow_overdraft: false,
          override_reason: null,
          note: "Phiếu xuất bán DRAFT liên kết đơn DEMO-DH002 — sẵn sàng demo Xác nhận xuất kho.",
          items: [
            {
              id: "demo-gin-001-i1",
              product_id: "demo-prod-ba02-12",
              sku_code: "DEMO-BA02-12",
              product_name: "Vải Gấm Rèm Demo – Xám Ghi",
              color_name: "Xám ghi",
              pack_spec: "Cây 40m",
              unit: "m",
              qty: 30,
              unit_cost: null,
              condition: "GOOD",
              supports_odd_lot_disposal: true,
              note: "Cắt theo đơn DEMO-DH002",
              is_demo: true,
            },
            {
              id: "demo-gin-001-i2",
              product_id: "demo-prod-pk01",
              sku_code: "DEMO-PK01",
              product_name: "Thanh Ray Nhôm Trắng 2.4m (Demo)",
              color_name: "Trắng sơn tĩnh điện",
              pack_spec: "Hộp 10 cây",
              unit: "cây",
              qty: 6,
              unit_cost: null,
              condition: "GOOD",
              supports_odd_lot_disposal: false,
              note: "Phụ kiện đi kèm",
              is_demo: true,
            },
          ],
          created_by: uOwner,
          confirmed_by: null,
          approved_by: null,
          approved_at: null,
          version: 1,
          updated_at: nowIso,
          is_demo: true,
        };
        this.documents.unshift(ginDraft);
        inserted.inventory_documents += 1;
        inserted.inventory_document_items += ginDraft.items.length;
      }
    }

    // 6. Scenario 5: Order DISPATCHED (DEMO-DH003) + CONFIRMED GIN (DEMO-PX002) + Disposal Hold (DEMO-HUY001)
    if (!this.orders.some((o) => o.order_no === "DEMO-DH003")) {
      const ordDisp: OrderRecord = {
        id: "demo-ord-003",
        order_no: "DEMO-DH003",
        order_date: dMinus1,
        delivery_date: today,
        payment_date: dMinus1,
        order_status: "CONFIRMED",
        fulfillment_status: "DISPATCHED",
        payment_status: "PAID",
        customer_name: "Studio Kiến Trúc An Phú (Demo)",
        customer_phone: "0933 300 403",
        customer_email: "demo.anphu@example.com",
        delivery_address: "88 Song Hành, An Phú, TP. Thủ Đức, TP.HCM",
        pickup_address: "199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM",
        salesperson_name: "Nguyễn Ngọc Anh Tuấn",
        bank_account_info: "5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng",
        payment_method: "BANK_TRANSFER",
        discount_pct: 0,
        vat_pct: 0,
        shipping_fee: 0,
        subtotal_amount: 3100000,
        discount_amount: 0,
        vat_amount: 0,
        total_amount: 3100000,
        cancel_reason: null,
        has_outbound: true,
        linked_outbound_id: "demo-gin-002",
        linked_outbound_no: "DEMO-PX002",
        items: [
          {
            id: "demo-ord-003-i1",
            product_id: "demo-prod-ba03-2",
            sku_code: "DEMO-BA03-2",
            product_name: "Vải Linen Chống Nắng Demo – Be Sáng",
            color_name: "Be sáng",
            pack_spec: "Cây 50m",
            unit: "m",
            sets_qty: 3,
            qty: 20,
            unit_price: 155000,
            total_price: 3100000,
            note: "Đã xuất kho & ghi nhận khúc dư 0.65m vào Khu chờ hủy",
            is_demo: true,
          },
        ],
        created_by: uSales,
        confirmed_by: uOwner,
        confirmed_at: nowIso,
        version: 1,
        updated_at: nowIso,
        is_demo: true,
      };
      this.orders.unshift(ordDisp);
      inserted.orders += 1;
      inserted.order_items += ordDisp.items.length;

      if (!this.documents.some((d) => d.document_no === "DEMO-PX002")) {
        const ginConf: InventoryDocumentRecord = {
          id: "demo-gin-002",
          document_no: "DEMO-PX002",
          doc_type: "OUTBOUND",
          doc_status: "CONFIRMED",
          outbound_reason: "SALE",
          doc_date: today,
          source_order_id: ordDisp.id,
          source_order_code: ordDisp.order_no,
          ref_order_code: ordDisp.order_no,
          supplier_code: null,
          supplier_name: null,
          external_doc_no: null,
          receiver_name: ordDisp.customer_name,
          pickup_address: "Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM",
          is_disposal: false,
          is_leftover_return: false,
          allow_overdraft: false,
          override_reason: null,
          note: "Đã xuất bán 20m DEMO-BA03-2 và đưa khúc dư 0.65m vào Khu chờ hủy.",
          items: [
            {
              id: "demo-gin-002-i1",
              product_id: "demo-prod-ba03-2",
              sku_code: "DEMO-BA03-2",
              product_name: "Vải Linen Chống Nắng Demo – Be Sáng",
              color_name: "Be sáng",
              pack_spec: "Cây 50m",
              unit: "m",
              qty: 20,
              unit_cost: 115000,
              condition: "GOOD",
              supports_odd_lot_disposal: true,
              note: "Giao đủ 20m theo đơn DEMO-DH003",
              is_demo: true,
            },
          ],
          created_by: uOwner,
          confirmed_by: uMgr,
          approved_by: uMgr,
          approved_at: nowIso,
          version: 1,
          updated_at: nowIso,
          is_demo: true,
        };
        this.documents.unshift(ginConf);
        inserted.inventory_documents += 1;
        inserted.inventory_document_items += ginConf.items.length;

        this.movements.push(
          {
            id: randomUUID(),
            product_id: "demo-prod-ba03-2",
            sku_code: "DEMO-BA03-2",
            document_id: ginConf.id,
            order_id: ordDisp.id,
            movement_type: "OUTBOUND_SALE",
            bucket: "ON_HAND",
            qty_delta: -20,
            unit_cost: 115000,
            balance_after: 80,
            created_by: uMgr,
            created_at: nowIso,
            is_demo: true,
          },
          {
            id: randomUUID(),
            product_id: "demo-prod-ba03-2",
            sku_code: "DEMO-BA03-2",
            document_id: ginConf.id,
            order_id: ordDisp.id,
            movement_type: "OUTBOUND_DISPOSAL_HOLD",
            bucket: "ON_HAND",
            qty_delta: -0.65,
            unit_cost: 115000,
            balance_after: 79.35,
            created_by: uMgr,
            created_at: nowIso,
            is_demo: true,
          },
          {
            id: randomUUID(),
            product_id: "demo-prod-ba03-2",
            sku_code: "DEMO-BA03-2",
            document_id: ginConf.id,
            order_id: ordDisp.id,
            movement_type: "DISPOSAL_HOLD_IN",
            bucket: "DAMAGED",
            qty_delta: 0.65,
            unit_cost: 115000,
            balance_after: 0.65,
            created_by: uMgr,
            created_at: nowIso,
            is_demo: true,
          },
        );
        inserted.stock_movements += 3;
      }

      if (!this.disposalHoldLots.some((h) => h.label_code === "DEMO-HUY001")) {
        this.disposalHoldLots.unshift({
          id: "demo-hold-001",
          label_code: "DEMO-HUY001",
          source_outbound_id: "demo-gin-002",
          source_outbound_no: "DEMO-PX002",
          product_id: "demo-prod-ba03-2",
          sku_code: "DEMO-BA03-2",
          width_cm: 280,
          product_name: "Vải Linen Chống Nắng Demo – Be Sáng",
          color_hex: "#e7dcc8",
          unit: "m",
          location_code: "DEMO-BA03-2-280",
          qty: 0.65,
          reason: "SHORT_END_LT_1M",
          photo_url: null,
          note: "Khúc đầu/cuối cây < 1m phát sinh khi cắt đơn DEMO-DH003 (sẵn sàng duyệt gộp xuất hủy 2 bước).",
          status: "PENDING_DISPOSAL",
          disposal_document_id: null,
          disposal_document_no: null,
          created_at: nowIso,
          unit_cost: 115000,
          hold_value: roundMoney(0.65 * 115000),
          is_demo: true,
        });
        inserted.disposal_hold_lots += 1;
      }
    }

    // 7. Sample In-App Notifications (/notifications demo)
    const sampleNotis: Array<{
      id: string;
      recipient: string;
      event_type: NotificationEventType;
      title: string;
      body: string;
      entity_type: NotificationEntityType;
      entity_id: string;
    }> = [
      {
        id: "demo-noti-001",
        recipient: uOwner,
        event_type: "ORDER_CREATED",
        title: "[DEMO] Đơn hàng mới DEMO-DH001",
        body: "Khách hàng Công ty Nội Thất Hoàng Gia (Demo) • 3.690.000 đ — sẵn sàng xác nhận đơn.",
        entity_type: "ORDER",
        entity_id: "DEMO-DH001",
      },
      {
        id: "demo-noti-002",
        recipient: uMgr,
        event_type: "ORDER_CONFIRMED",
        title: "[DEMO] Đơn DEMO-DH002 đã xác nhận & sinh phiếu DEMO-PX001",
        body: "Phiếu xuất bán DEMO-PX001 (DRAFT) cho Rèm Cửa Minh Khang (Demo) đang chờ kho xác nhận xuất.",
        entity_type: "OUTBOUND",
        entity_id: "DEMO-PX001",
      },
      {
        id: "demo-noti-003",
        recipient: uOwner,
        event_type: "GRN_CREATED",
        title: "[DEMO] Phiếu nhập nháp DEMO-PN002 chờ duyệt",
        body: "Công ty Vải Á Châu (Demo) • 2 dòng hàng — có thể sửa, xóa hoặc xác nhận nhập kho.",
        entity_type: "INBOUND",
        entity_id: "DEMO-PN002",
      },
      {
        id: "demo-noti-004",
        recipient: uOwner,
        event_type: "DISPOSAL_REQUESTED",
        title: "[DEMO] Khúc vải lẻ DEMO-HUY001 (0.65m) vào Khu chờ hủy",
        body: "Phát sinh từ phiếu xuất DEMO-PX002 (DEMO-BA03-2) — kiểm tra và gộp duyệt tại /disposal.",
        entity_type: "DISPOSAL",
        entity_id: "DEMO-HUY001",
      },
    ];
    for (const n of sampleNotis) {
      if (!this.notifications.some((cur) => cur.is_demo === true && cur.entity_id === n.entity_id)) {
        this.notifications.unshift({
          id: n.id,
          recipient_user_id: n.recipient,
          event_type: n.event_type,
          title: n.title,
          body: n.body,
          entity_type: n.entity_type,
          entity_id: n.entity_id,
          is_read: false,
          read_at: null,
          created_at: nowIso,
          is_demo: true,
        });
        inserted.notifications += 1;
      }
    }

    this.recordAudit({
      actor,
      action_type: "DEMO_DATA_SEEDED",
      entity_table: "demo_data",
      entity_id: this.tenantId,
      old_values: null,
      new_values: {
        actor: actor.sysAdminUsername ?? actor.userId,
        tenant_id: this.tenantId,
        inserted_counts: inserted,
      },
      reason: reason?.trim() || "Khởi tạo dữ liệu mẫu Demo (FR-SYS-DEMO)",
    });

    this.cache.invalidateOnMutation({
      type: "demo.seeded",
      entityId: this.tenantId,
      entityKey: "demo_data",
      prefixes: ["products", "orders", "inbound", "outbound", "nxt", "availability", "disposals", "notifications"],
      version: Date.now(),
      updated_at: nowIso,
    });

    return {
      tenant_id: this.tenantId,
      seeded: true,
      inserted_counts: inserted,
      total_inserted: this.sumDemoCounts(inserted),
      current_preview: this.previewDemoData(actor),
    };
  }

  public cleanupDemoData(
    actor: ActorContext,
    confirmCode: string,
    reason?: string | null,
  ): DemoCleanupResult {
    this.assertStrictSysAdmin(actor);
    if (this.isDemoToolsLocked()) {
      throw new InventoryError(
        "DEMO_TOOLS_LOCKED",
        "Công cụ dữ liệu Demo đang bị khóa (demo_tools_locked = TRUE). Không thể xóa dữ liệu demo khi đã khóa Go-live.",
        409,
      );
    }
    if (confirmCode.trim() !== DEMO_CLEANUP_CONFIRM_CODE) {
      throw new InventoryError(
        "DEMO_CLEANUP_CONFIRM_MISMATCH",
        `Mã xác nhận không khớp. Vui lòng nhập chính xác ${DEMO_CLEANUP_CONFIRM_CODE} để xóa dữ liệu demo.`,
        400,
      );
    }

    const demoProductIds = new Set(this.products.filter((p) => p.is_demo === true).map((p) => p.id));
    const demoOrderIds = new Set(this.orders.filter((o) => o.is_demo === true).map((o) => o.id));
    const demoDocIds = new Set(this.documents.filter((d) => d.is_demo === true).map((d) => d.id));

    const deleted: DemoTableCounts = {
      products: 0,
      storage_locations: 0,
      stock_balances: 0,
      orders: 0,
      order_items: 0,
      inventory_documents: 0,
      inventory_document_items: 0,
      stock_movements: 0,
      disposal_hold_lots: 0,
      notifications: 0,
      daily_inventory_snapshots: 0,
      refunds: 0,
    };

    // Child -> Parent surgical deletion strictly for is_demo === true
    const beforeNoti = this.notifications.length;
    this.notifications = this.notifications.filter((n) => n.is_demo !== true);
    deleted.notifications = beforeNoti - this.notifications.length;

    const beforeHolds = this.disposalHoldLots.length;
    this.disposalHoldLots = this.disposalHoldLots.filter(
      (h) => h.is_demo !== true && !demoProductIds.has(h.product_id) && !demoDocIds.has(h.source_outbound_id),
    );
    deleted.disposal_hold_lots = beforeHolds - this.disposalHoldLots.length;

    const beforeRefunds = this.refunds.length;
    this.refunds = this.refunds.filter((r) => !demoOrderIds.has(r.order_id));
    deleted.refunds = beforeRefunds - this.refunds.length;

    const beforeMoves = this.movements.length;
    this.movements = this.movements.filter(
      (m) =>
        m.is_demo !== true &&
        !demoProductIds.has(m.product_id) &&
        !(m.document_id !== null && demoDocIds.has(m.document_id)) &&
        !(m.order_id !== null && demoOrderIds.has(m.order_id)),
    );
    deleted.stock_movements = beforeMoves - this.movements.length;

    const beforeSnaps = this.dailySnapshots.length;
    this.dailySnapshots = this.dailySnapshots.filter((s) => !demoProductIds.has(s.product_id));
    deleted.daily_inventory_snapshots = beforeSnaps - this.dailySnapshots.length;

    for (const d of this.documents) {
      if (d.is_demo === true) {
        deleted.inventory_documents += 1;
        deleted.inventory_document_items += d.items.length;
      }
    }
    this.documents = this.documents.filter((d) => d.is_demo !== true);

    for (const o of this.orders) {
      if (o.is_demo === true) {
        deleted.orders += 1;
        deleted.order_items += o.items.length;
      }
    }
    this.orders = this.orders.filter((o) => o.is_demo !== true);

    const beforeProds = this.products.length;
    this.products = this.products.filter((p) => p.is_demo !== true);
    deleted.products = beforeProds - this.products.length;
    deleted.stock_balances = deleted.products;

    const beforeLocs = this.locations.length;
    this.locations = this.locations.filter((l) => l.is_demo !== true);
    deleted.storage_locations = beforeLocs - this.locations.length;

    const nowIso = new Date().toISOString();
    this.recordAudit({
      actor,
      action_type: "DEMO_DATA_CLEANED",
      entity_table: "demo_data",
      entity_id: this.tenantId,
      old_values: {
        actor: actor.sysAdminUsername ?? actor.userId,
        tenant_id: this.tenantId,
        deleted_counts: deleted,
      },
      new_values: { confirm_code: DEMO_CLEANUP_CONFIRM_CODE, cleaned: true },
      reason: reason?.trim() || "Xóa toàn bộ dữ liệu Demo (FR-SYS-DEMO, xác nhận XOA-DEMO)",
    });

    this.cache.invalidateOnMutation({
      type: "demo.cleaned",
      entityId: this.tenantId,
      entityKey: "demo_data",
      prefixes: ["products", "orders", "inbound", "outbound", "nxt", "availability", "disposals", "notifications"],
      version: Date.now(),
      updated_at: nowIso,
    });

    return {
      tenant_id: this.tenantId,
      cleaned: true,
      deleted_counts: deleted,
      total_deleted: this.sumDemoCounts(deleted),
      current_preview: this.previewDemoData(actor),
    };
  }

  private maskDocumentCost(
    doc: InventoryDocumentRecord,
    canSeeCost: boolean,
  ): InventoryDocumentRecord {
    const cloned = structuredClone(doc);
    const confirmedBy = cloned.confirmed_by ?? (cloned.doc_status === "CONFIRMED" ? cloned.approved_by : null);
    cloned.created_by_name = this.resolveUserDisplayName(cloned.created_by);
    cloned.confirmed_by = confirmedBy ?? null;
    cloned.confirmed_by_name = this.resolveUserDisplayName(confirmedBy);
    if (!canSeeCost) {
      cloned.items = cloned.items.map((item) => {
        const { unit_cost: _uc, ...rest } = item;
        return rest;
      });
    }
    return cloned;
  }
}
