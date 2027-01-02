import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BinhAnInventoryService,
  EXPORT_LIMIT_BOUNDS,
  EXPORT_LIMIT_DEFAULTS,
  InventoryError,
  assertExportRowLimit,
  normalizeAndValidateSysConfigUpdates,
  validateExportDateRange,
  type ActorContext,
} from "@connector-platform/inventory";
import {
  ClientListCache,
  DEFAULT_LIST_STALE_TIME_MS,
  buildClientCacheKey,
  resolveMutationGroupFromPath,
} from "../../apps/inventory/src/lib/client-list-cache";
import {
  TOAST_DURATION_MS,
  TOAST_MAX_VISIBLE,
  TOAST_PALETTES,
  inferToastVariant,
  resolveToastVariantFromApiError,
} from "../../apps/inventory/src/components/ToastMessageBox";

const OWNER_ACTOR: ActorContext = {
  userId: "user-owner",
  role: "OWNER",
  isSysAdmin: true,
  ipAddress: "127.0.0.1",
};

const SALES_ACTOR: ActorContext = {
  userId: "user-sales",
  role: "SALES",
  ipAddress: "127.0.0.1",
};

describe("Configurable Export Limits & Direct-from-DB Export Enforcement", () => {
  it("validates sys_config export limit bounds (defaults, min/max, non-integers) and invalidates sys_config cache immediately", () => {
    expect(EXPORT_LIMIT_DEFAULTS).toEqual({
      export_max_days: 185,
      export_max_rows_csv: 10000,
      export_max_rows_xlsx: 5000,
    });
    expect(EXPORT_LIMIT_BOUNDS.export_max_days).toEqual({ min: 1, max: 366 });
    expect(EXPORT_LIMIT_BOUNDS.export_max_rows_csv).toEqual({ min: 100, max: 50000 });
    expect(EXPORT_LIMIT_BOUNDS.export_max_rows_xlsx).toEqual({ min: 100, max: 25000 });

    // Out of bounds -> HTTP 400
    expect(() => normalizeAndValidateSysConfigUpdates({ export_max_days: 0 })).toThrow(InventoryError);
    expect(() => normalizeAndValidateSysConfigUpdates({ export_max_days: 367 })).toThrow(InventoryError);
    expect(() => normalizeAndValidateSysConfigUpdates({ export_max_days: 30.5 })).toThrow(InventoryError);
    expect(() => normalizeAndValidateSysConfigUpdates({ export_max_rows_csv: 99 })).toThrow(InventoryError);
    expect(() => normalizeAndValidateSysConfigUpdates({ export_max_rows_csv: 50001 })).toThrow(InventoryError);
    expect(() => normalizeAndValidateSysConfigUpdates({ export_max_rows_xlsx: 50 })).toThrow(InventoryError);
    expect(() => normalizeAndValidateSysConfigUpdates({ export_max_rows_xlsx: 25001 })).toThrow(InventoryError);

    // Valid update persists and immediately invalidates sys_config cache
    const svc = new BinhAnInventoryService();
    svc.cache.set("sys_config:tenant-1", [{ config_key: "export_max_days", config_value: "185" }], {
      version: 1,
      updated_at: "2026-01-01T00:00:00Z",
      ttlMs: 20_000,
    });
    expect(svc.cache.get("sys_config:tenant-1")).toBeDefined();

    svc.updateSysConfig(OWNER_ACTOR, {
      export_max_days: 90,
      export_max_rows_csv: 2500,
      export_max_rows_xlsx: 1200,
    });
    expect(svc.cache.get("sys_config:tenant-1")).toBeUndefined();
    expect(svc.getExportLimitsConfig()).toEqual({
      export_max_days: 90,
      export_max_rows_csv: 2500,
      export_max_rows_xlsx: 1200,
    });
  });

  it("blocks over-date-range exports (HTTP 400), blocks over-row-limit without silent truncation, preserves cost masking, and logs audit entries", () => {
    // 1. Over date range -> 400 EXPORT_DATE_RANGE_EXCEEDED
    expect(() =>
      validateExportDateRange({
        from: "2026-01-01",
        to: "2026-07-10", // 191 days > 185
        maxDays: 185,
        resourceLabel: "Đơn hàng",
      }),
    ).toThrow(/vượt quá giới hạn tối đa 185 ngày/);

    // Inclusive boundary: 2026-01-01 -> 2026-01-31 = 31 days <= 31 passes
    expect(() =>
      validateExportDateRange({
        from: "2026-01-01",
        to: "2026-01-31",
        maxDays: 31,
        resourceLabel: "Đơn hàng",
      }),
    ).not.toThrow();

    // Reversed range -> 400
    expect(() =>
      validateExportDateRange({
        from: "2026-05-01",
        to: "2026-04-01",
        maxDays: 185,
        resourceLabel: "NXT",
      }),
    ).toThrow(InventoryError);

    // 2. Over row limit (LIMIT max + 1) -> HTTP 400, NEVER silently truncates
    expect(() =>
      assertExportRowLimit({
        fetchedCount: 10001,
        maxRows: 10000,
        format: "csv",
        resourceLabel: "Tồn khả dụng",
      }),
    ).toThrow(/không tự cắt bớt dữ liệu/);
    expect(() =>
      assertExportRowLimit({
        fetchedCount: 5001,
        maxRows: 5000,
        format: "xlsx",
        resourceLabel: "Đơn hàng",
      }),
    ).toThrow(/XLSX/);

    // 3. Service-level export enforcement + cost masking + audit log recording
    const svc = new BinhAnInventoryService();
    svc.updateSysConfig(OWNER_ACTOR, { export_max_days: 30 });

    // Date-ranged exports enforce export_max_days
    expect(() =>
      svc.exportNxtCsv(OWNER_ACTOR, { from: "2026-01-01", to: "2026-03-01" }),
    ).toThrow(/vượt quá giới hạn tối đa 30 ngày/);
    expect(() =>
      svc.exportOrdersCsv(OWNER_ACTOR, { from: "2026-01-01", to: "2026-03-01" }),
    ).toThrow(/vượt quá giới hạn tối đa 30 ngày/);
    expect(() =>
      svc.exportInboundCsv(OWNER_ACTOR, { from: "2026-01-01", to: "2026-03-01" }),
    ).toThrow(/vượt quá giới hạn tối đa 30 ngày/);
    expect(() =>
      svc.exportOutboundCsv(OWNER_ACTOR, { from: "2026-01-01", to: "2026-03-01" }),
    ).toThrow(/vượt quá giới hạn tối đa 30 ngày/);

    // Products & Available Stock are NOT date-restricted and preserve nxt.view_cost masking
    const availCsvForSales = svc.exportAvailableStockCsv(SALES_ACTOR, {});
    expect(availCsvForSales).toContain("TỔNG CỘNG");
    expect(availCsvForSales).not.toContain("Giá vốn mặc định");

    const availCsvForOwner = svc.exportAvailableStockCsv(OWNER_ACTOR, {});
    expect(availCsvForOwner).toContain("Giá vốn mặc định");

    const nxtCsvValid = svc.exportNxtCsv(OWNER_ACTOR, { from: "2026-12-01", to: "2026-12-30" });
    expect(nxtCsvValid).toContain("Gia_Von");

    // Audit log records export actions
    const auditLogs = svc.listAuditLogs(OWNER_ACTOR, { limit: 20 });
    const actions = auditLogs.map((l) => l.action_type);
    expect(actions).toContain("EXPORT_AVAILABLE_STOCK");
    expect(actions).toContain("EXPORT_NXT");
  });
});

describe("Client Memory Cache (SWR) — Scoping, Stale Time, Invalidation Matrix & Full Wipe", () => {
  it("scopes cache keys strictly by tenant_id + warehouse_id + user_id + resource + canonical filters", () => {
    const scopeA = { tenantId: "t1", warehouseId: "w1", userId: "u1" };
    const scopeB = { tenantId: "t2", warehouseId: "w1", userId: "u1" };
    const scopeWh2 = { tenantId: "t1", warehouseId: "w2", userId: "u1" };
    const scopeUser2 = { tenantId: "t1", warehouseId: "w1", userId: "u2" };

    // Key-order independent filter serialization
    const k1 = buildClientCacheKey(scopeA, "orders", { q: "BA01", status: "DRAFT" });
    const k2 = buildClientCacheKey(scopeA, "orders", { status: "DRAFT", q: "BA01" });
    expect(k1).toBe(k2);

    // Strictly isolated across tenant, warehouse, user, and resource
    expect(k1).not.toBe(buildClientCacheKey(scopeB, "orders", { q: "BA01", status: "DRAFT" }));
    expect(k1).not.toBe(buildClientCacheKey(scopeWh2, "orders", { q: "BA01", status: "DRAFT" }));
    expect(k1).not.toBe(buildClientCacheKey(scopeUser2, "orders", { q: "BA01", status: "DRAFT" }));
    expect(k1).not.toBe(buildClientCacheKey(scopeA, "products", { q: "BA01", status: "DRAFT" }));
  });

  it("enforces 25s staleTime, exact mutation invalidation matrix, detail row patching, and full wipe on logout/demo/401", () => {
    expect(DEFAULT_LIST_STALE_TIME_MS).toBe(25_000);
    const cache = new ClientListCache(DEFAULT_LIST_STALE_TIME_MS);
    const scope = { tenantId: "t1", warehouseId: "w1", userId: "u1" };
    const t0 = 1_700_000_000_000;

    const kOrders = buildClientCacheKey(scope, "orders", {});
    const kAvail = buildClientCacheKey(scope, "available-stock", { page: 1 });
    const kNxt = buildClientCacheKey(scope, "nxt", {});
    const kOutbound = buildClientCacheKey(scope, "outbound", {});
    const kInbound = buildClientCacheKey(scope, "inbound", {});
    const kProducts = buildClientCacheKey(scope, "products", {});
    const kNoti = buildClientCacheKey(scope, "notifications", {});

    const seedAll = () => {
      cache.set(kOrders, [{ id: "o1", status: "DRAFT", version: 1 }], "orders", t0);
      cache.set(kAvail, { items: [{ id: "p1" }] }, "available-stock", t0);
      cache.set(kNxt, [{ sku: "BA01" }], "nxt", t0);
      cache.set(kOutbound, [{ id: "px1" }], "outbound", t0);
      cache.set(kInbound, [{ id: "pn1" }], "inbound", t0);
      cache.set(kProducts, [{ id: "p1", name: "Old" }], "products", t0);
      cache.set(kNoti, { items: [] }, "notifications", t0);
    };

    // 1. Fresh within 25s, stale at >= 25s (still returns cached data for SWR display)
    seedAll();
    expect(cache.get(kOrders, t0 + 24_999)?.isStale).toBe(false);
    const staleHit = cache.get<Array<{ id: string }>>(kOrders, t0 + 25_000);
    expect(staleHit?.isStale).toBe(true);
    expect(staleHit?.data[0]?.id).toBe("o1");

    // 2. Order mutation invalidates: orders, available-stock, nxt, outbound, notifications
    cache.invalidateForMutation("order");
    expect(cache.get(kOrders)).toBeNull();
    expect(cache.get(kAvail)).toBeNull();
    expect(cache.get(kNxt)).toBeNull();
    expect(cache.get(kOutbound)).toBeNull();
    expect(cache.get(kNoti)).toBeNull();
    expect(cache.get(kProducts)).not.toBeNull();
    expect(cache.get(kInbound)).not.toBeNull();

    // 3. Inbound (GRN) mutation invalidates: inbound, available-stock, nxt, products
    seedAll();
    cache.invalidateForMutation("inbound");
    expect(cache.get(kInbound)).toBeNull();
    expect(cache.get(kAvail)).toBeNull();
    expect(cache.get(kNxt)).toBeNull();
    expect(cache.get(kProducts)).toBeNull();
    expect(cache.get(kOrders)).not.toBeNull();

    // 4. Product mutation invalidates: products, available-stock, nxt
    seedAll();
    cache.invalidateForMutation("product");
    expect(cache.get(kProducts)).toBeNull();
    expect(cache.get(kAvail)).toBeNull();
    expect(cache.get(kNxt)).toBeNull();
    expect(cache.get(kOrders)).not.toBeNull();
    expect(cache.get(kInbound)).not.toBeNull();

    // 5. Patch single row in list cache when closing Always-Fresh Detail
    seedAll();
    cache.patchResourceData<Array<{ id: string; status: string; version: number }>>("orders", (list) =>
      list.map((o) => (o.id === "o1" ? { ...o, status: "CONFIRMED", version: 2 } : o)),
    );
    expect(cache.get<Array<{ id: string; status: string; version: number }>>(kOrders)?.data[0]).toEqual({
      id: "o1",
      status: "CONFIRMED",
      version: 2,
    });

    // 6. Demo seed/cleanup & Logout/401/SESSION_REVOKED wipe ENTIRE cache immediately
    expect(resolveMutationGroupFromPath("/api/sysadmin/demo/seed")).toBe("all");
    expect(resolveMutationGroupFromPath("/api/sysadmin/demo/cleanup")).toBe("all");
    expect(cache.size()).toBeGreaterThan(0);
    cache.clearAll();
    expect(cache.size()).toBe(0);
  });

  it("wires configurable export limits in SysAdminPortal and SWR + Always-Fresh Detail + cache wipe in WebAdminApp", () => {
    const sysAdminSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/SysAdminPortal.tsx"),
      "utf8",
    );
    const webAdminSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/WebAdminApp.tsx"),
      "utf8",
    );

    expect(sysAdminSrc).toContain("export_max_days");
    expect(sysAdminSrc).toContain("export_max_rows_csv");
    expect(sysAdminSrc).toContain("export_max_rows_xlsx");
    expect(sysAdminSrc).toContain("inventoryListCache.clearAll(true)");

    expect(webAdminSrc).toContain("buildClientCacheKey");
    expect(webAdminSrc).toContain("inventoryListCache.invalidateForApiPath");
    expect(webAdminSrc).toContain("inventoryListCache.clearAll(true)");
    expect(webAdminSrc).toContain("closeOrderDetail");
    expect(webAdminSrc).toContain("closeProductDetail");
    expect(webAdminSrc).toContain("closeDocDetail");
    expect(webAdminSrc).toContain('window.addEventListener("focus"');
  });

  it("standardizes ToastMessageBox palettes, durations, export-limit warning mapping, and removes legacy navy .toast", () => {
    expect(TOAST_MAX_VISIBLE).toBe(3);
    expect(TOAST_DURATION_MS).toEqual({
      success: 3500,
      info: 4000,
      warning: 6000,
      error: 8000,
    });
    expect(TOAST_PALETTES.success).toEqual({ bg: "#ECFDF5", border: "#A7F3D0", text: "#065F46", accent: "#059669" });
    expect(TOAST_PALETTES.info).toEqual({ bg: "#EFF6FF", border: "#BFDBFE", text: "#1E3A8A", accent: "#1D4ED8" });
    expect(TOAST_PALETTES.warning).toEqual({ bg: "#FFFBEB", border: "#FDE68A", text: "#78350F", accent: "#D97706" });
    expect(TOAST_PALETTES.error).toEqual({ bg: "#FEF2F2", border: "#FECACA", text: "#7F1D1D", accent: "#DC2626" });

    // Export limit errors map to warning (not harsh error)
    expect(resolveToastVariantFromApiError("EXPORT_DATE_RANGE_EXCEEDED")).toBe("warning");
    expect(resolveToastVariantFromApiError("EXPORT_ROW_LIMIT_EXCEEDED")).toBe("warning");
    expect(resolveToastVariantFromApiError("INTERNAL_ERROR")).toBe("error");
    expect(inferToastVariant("Dữ liệu vượt quá giới hạn 10.000 dòng")).toBe("warning");
    expect(inferToastVariant("Đã lưu thành công")).toBe("success");
    expect(inferToastVariant("Không thể tải dữ liệu")).toBe("error");

    const webAdminSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/WebAdminApp.tsx"),
      "utf8",
    );
    const sysAdminSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/SysAdminPortal.tsx"),
      "utf8",
    );
    const pwaSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/PwaMobileApp.tsx"),
      "utf8",
    );
    const globalsCss = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/app/globals.css"),
      "utf8",
    );

    expect(webAdminSrc).toContain("<ToastMessageBox");
    expect(webAdminSrc).not.toContain('className="toast"');
    expect(sysAdminSrc).toContain("<ToastMessageBox");
    expect(pwaSrc).toContain("<ToastMessageBox");
    expect(pwaSrc).not.toContain('className="toast"');

    expect(globalsCss).toContain(".toast-stack");
    expect(globalsCss).toContain(".toast-item--warning");
    expect(globalsCss).not.toMatch(/^\.toast\s*\{/m);
  });
});
