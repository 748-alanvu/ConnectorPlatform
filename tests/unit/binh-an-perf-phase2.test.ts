import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { InventoryCacheManager } from "@connector-platform/inventory";

describe("Phase 2 Performance Optimizations — Indexes, Safe Short-TTL Config Cache, Font & Code-Splitting", () => {
  it("supports short-TTL auto-expiration and immediate invalidation on mutation in InventoryCacheManager", () => {
    vi.useFakeTimers();
    try {
      const cache = new InventoryCacheManager();
      cache.set(
        "menu_visibility:tenant-1",
        { nxt: true, orders: true },
        { version: 1, updated_at: "2026-01-01T00:00:00Z", ttlMs: 20_000 },
      );
      cache.set(
        "sys_config:tenant-1",
        [{ config_key: "demo_tools_locked", config_value: "false" }],
        { version: 1, updated_at: "2026-01-01T00:00:00Z", ttlMs: 20_000 },
      );

      // Within TTL -> cache hit
      expect(cache.get<{ nxt: boolean }>("menu_visibility:tenant-1")?.data.nxt).toBe(true);
      expect(cache.get<Array<{ config_key: string }>>("sys_config:tenant-1")?.data).toHaveLength(1);

      // Mutation immediately invalidates matching prefix without waiting for TTL
      cache.invalidateOnMutation({
        type: "config.updated",
        entityId: "menu_visibility",
        entityKey: "menu_visibility:tenant-1",
        prefixes: ["menu_visibility"],
        version: 2,
        updated_at: "2026-01-01T00:00:05Z",
      });
      expect(cache.get("menu_visibility:tenant-1")).toBeUndefined();
      expect(cache.get("sys_config:tenant-1")).toBeDefined();

      // Advance past TTL -> auto-expired
      vi.advanceTimersByTime(20_001);
      expect(cache.get("sys_config:tenant-1")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses EXISTS checks, pagination defaults, include_items=false default, and config-only caching in pg-repository.ts", () => {
    const pgRepoSrc = fs.readFileSync(
      path.resolve(__dirname, "../../packages/inventory/src/pg-repository.ts"),
      "utf8",
    );

    // 1. listProducts uses EXISTS (...) instead of heavy GROUP BY subqueries for tx_count
    expect(pgRepoSrc).toContain("EXISTS (SELECT 1 FROM order_items oi WHERE oi.product_id = p.id)");
    expect(pgRepoSrc).toContain("EXISTS (SELECT 1 FROM inventory_document_items di WHERE di.product_id = p.id)");
    expect(pgRepoSrc).toContain("EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.product_id = p.id)");
    expect(pgRepoSrc).toContain("EXISTS (SELECT 1 FROM disposal_hold_lots dh WHERE dh.product_id = p.id)");

    // 2. listOrders & listDocuments enforce limit/offset defaults and include_items=false default
    expect(pgRepoSrc).toContain("const includeItems = filter.include_items === true;");
    expect(pgRepoSrc).toContain("LIMIT $");
    expect(pgRepoSrc).toContain("OFFSET $");

    // 3. Config-only short-TTL cache (20s) with immediate invalidation on mutations
    expect(pgRepoSrc).toContain("ttlMs: 20_000");
    expect(pgRepoSrc).toContain('prefixes: ["menu_visibility", "sys_config"]');
    expect(pgRepoSrc).toContain('prefixes: ["sys_config"]');
  });

  it("uses next/font/google self-hosted Be_Vietnam_Pro, next/dynamic code-splitting, and lazy item fetch on In/Zalo", () => {
    const layoutSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/app/layout.tsx"),
      "utf8",
    );
    const webAdminSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/WebAdminApp.tsx"),
      "utf8",
    );
    const pwaSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/PwaMobileApp.tsx"),
      "utf8",
    );
    const apiRouteSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/app/api/inventory/[...path]/route.ts"),
      "utf8",
    );

    // Self-hosted font via next/font/google (no external render-blocking Google Fonts <link>)
    expect(layoutSrc).toContain('import { Be_Vietnam_Pro } from "next/font/google"');
    expect(layoutSrc).toContain('variable: "--font-be-vietnam-pro"');
    expect(layoutSrc).not.toContain("fonts.googleapis.com");

    // Dynamic imports (ssr: false) for heavy modals & secondary tabs
    expect(webAdminSrc).toContain('import dynamic from "next/dynamic"');
    expect(webAdminSrc).toContain('dynamic(() => import("./sections/SlipPreviewModal")');
    expect(webAdminSrc).toContain('dynamic(() => import("./sections/DisposalSection")');
    expect(webAdminSrc).toContain('dynamic(() => import("./sections/EodRetroactiveSection")');
    expect(webAdminSrc).toContain('dynamic(() => import("./sections/UsersRbacSection")');
    expect(webAdminSrc).toContain("openSlipPreviewForDoc");

    // API list endpoints default include_items=false; PWA passes include_items=true explicitly
    expect(apiRouteSrc).toContain('include_items: sp.get("include_items") === "true"');
    expect(pwaSrc).toContain("include_items=true");
  });

  it("provides shared TableSkeleton, route-level streaming loading.tsx files, and non-flashing tab/mutation states", () => {
    const skeletonPath = path.resolve(
      __dirname,
      "../../apps/inventory/src/components/TableSkeleton.tsx",
    );
    const skeletonSrc = fs.readFileSync(skeletonPath, "utf8");
    expect(skeletonSrc).toContain("columns = 6");
    expect(skeletonSrc).toContain("rows = 6");
    expect(skeletonSrc).toContain("showToolbar = true");
    expect(skeletonSrc).toContain("showHeader = true");
    expect(skeletonSrc).toContain("animate-pulse");
    expect(skeletonSrc).toContain("InlineUpdatingIndicator");
    expect(skeletonSrc).toContain("Đang cập nhật...");

    const loadingRoutes = [
      { rel: "../../apps/inventory/src/app/loading.tsx", expectCols: "columns={13}" },
      { rel: "../../apps/inventory/src/app/available-stock/loading.tsx", expectCols: "columns={12}" },
      { rel: "../../apps/inventory/src/app/disposal/loading.tsx", expectCols: "columns={9}" },
      { rel: "../../apps/inventory/src/app/notifications/loading.tsx", expectCols: "columns={4}" },
      { rel: "../../apps/inventory/src/app/sysadmin/loading.tsx", expectCols: "columns={6}" },
      { rel: "../../apps/inventory/src/app/pwa/loading.tsx", expectCols: 'variant="mobile-cards"' },
    ];
    for (const r of loadingRoutes) {
      const src = fs.readFileSync(path.resolve(__dirname, r.rel), "utf8");
      expect(src).toContain("<TableSkeleton");
      expect(src).toContain(r.expectCols);
    }

    const webAdminSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/WebAdminApp.tsx"),
      "utf8",
    );
    const sysAdminSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/SysAdminPortal.tsx"),
      "utf8",
    );
    expect(webAdminSrc).toContain("isTabFirstLoad");
    expect(webAdminSrc).toContain("isTabUpdating");
    expect(webAdminSrc).toContain("<TableSkeleton");
    expect(webAdminSrc).toContain("<InlineUpdatingIndicator");

    expect(sysAdminSrc).toContain("<TableSkeleton");
    expect(sysAdminSrc).toContain("<InlineUpdatingIndicator");
  });
});
