import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BinhAnInventoryService,
  DEFAULT_ROLE_PERMISSIONS,
  evaluateVisibleMenus,
  FR_PROD_DELETE_LOCKED_MESSAGE,
  FR_PROD_EDIT_LOCKED_MESSAGE,
  InventoryError,
  isMenuAccessible,
  type ActorContext,
} from "@connector-platform/inventory";
import { handleSysAdminApi } from "../../apps/inventory/src/lib/sysadmin-handler";

const OWNER: ActorContext = { userId: "u-01", role: "OWNER" };
const SALES: ActorContext = { userId: "u-05", role: "SALES" };
const WAREHOUSE_STAFF: ActorContext = { userId: "u-04", role: "WAREHOUSE_STAFF" };
const SYSADMIN: ActorContext = {
  userId: "sysadmin",
  role: "ADMIN",
  isSysAdmin: true,
  sysAdminUsername: "sysadmin",
};

describe("BRD Approved Specs: FR-PROD, FR-AVAIL, FR-SYS-MENU & Login Visuals", () => {
  it("FR-PROD: blocks 409 Conflict edits on sku_code/unit/pack_spec/conversion_factor when tx_count > 0, allows non-quantitative updates, and allows full edits when tx_count === 0", () => {
    const svc = new BinhAnInventoryService({ seed: true });

    // 1. Transacted product (prod-ba01-1-280 has orders & inbound receipts -> tx_count > 0)
    const transacted = svc.getProductById(OWNER, "prod-ba01-1-280");
    expect((transacted.tx_count ?? 0) > 0).toBe(true);

    for (const lockedPatch of [
      { sku_code: "BA01-1-NEW" },
      { unit: "yard" },
      { pack_spec: "Cây 60m" },
      { conversion_factor: 2 },
    ]) {
      let caught: unknown;
      try {
        svc.updateProduct(OWNER, "prod-ba01-1-280", lockedPatch);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(InventoryError);
      expect((caught as InventoryError).statusCode).toBe(409);
      expect((caught as InventoryError).code).toBe("PRODUCT_TX_EDIT_LOCKED");
      expect((caught as InventoryError).message).toBe(FR_PROD_EDIT_LOCKED_MESSAGE);
    }

    // 2. Non-quantitative edits (name, raw_spec_label, location_code, description, status) are allowed when tx_count > 0
    const updated = svc.updateProduct(OWNER, "prod-ba01-1-280", {
      name: "Vải Cotton Lạnh – Trắng Tinh (Mới)",
      raw_spec_label: "BA01-1-280+-5cm",
      location_code: "BA01-1-280-B",
      description: "Ghi chú cập nhật",
      status: "ARCHIVED",
    });
    expect(updated.name).toBe("Vải Cotton Lạnh – Trắng Tinh (Mới)");
    expect(updated.raw_spec_label).toBe("BA01-1-280+-5cm");
    expect(updated.location_code).toBe("BA01-1-280-B");
    expect(updated.description).toBe("Ghi chú cập nhật");
    expect(updated.status).toBe("ARCHIVED");

    // 3. Delete guard when tx_count > 0 returns 409 Conflict with exact BRD Vietnamese message
    let delErr: unknown;
    try {
      svc.deleteProductGuard(OWNER, "prod-ba01-1-280");
    } catch (err) {
      delErr = err;
    }
    expect(delErr).toBeInstanceOf(InventoryError);
    expect((delErr as InventoryError).statusCode).toBe(409);
    expect((delErr as InventoryError).code).toBe("PRODUCT_HAS_TRANSACTIONS");
    expect((delErr as InventoryError).message).toBe(FR_PROD_DELETE_LOCKED_MESSAGE);

    // 4. Unused product (tx_count === 0) CAN update code/unit/pack_spec/conversion_factor AND be deleted
    const fresh = svc.createProduct(OWNER, {
      sku_code: "BA-FRESH-01",
      width_cm: 280,
      name: "Vải mới chưa giao dịch",
      pack_spec: "Cây 50m",
      unit: "m",
      conversion_factor: 1,
      default_cost: 70000,
    });
    const freshPublic = svc.getProductById(OWNER, fresh.id);
    expect(freshPublic.tx_count).toBe(0);

    const editedFresh = svc.updateProduct(OWNER, fresh.id, {
      sku_code: "BA-FRESH-01-RENAMED",
      unit: "cây",
      pack_spec: "Cây 40m",
      conversion_factor: 40,
    });
    expect(editedFresh.sku_code).toBe("BA-FRESH-01-RENAMED");
    expect(editedFresh.unit).toBe("cây");
    expect(editedFresh.pack_spec).toBe("Cây 40m");
    expect(editedFresh.conversion_factor).toBe(40);

    const deleted = svc.deleteProductGuard(OWNER, fresh.id);
    expect(deleted.deleted).toBe(true);
  });

  it("FR-AVAIL: paginates and filters available stock accurately and masks default_cost for SALES/WAREHOUSE_STAFF", () => {
    const svc = new BinhAnInventoryService({ seed: true });

    const page1 = svc.listAvailableStock(OWNER, { page: 1, page_size: 3 });
    expect(page1.items.length).toBe(3);
    expect(page1.total).toBeGreaterThanOrEqual(3);
    expect(page1.total_pages).toBe(Math.ceil(page1.total / 3));
    expect(page1.can_view_cost).toBe(true);
    for (const row of page1.items) {
      expect(row.available_qty).toBeCloseTo(Math.max(0, row.on_hand_qty - row.reserved_qty), 2);
      expect(typeof row.default_cost).toBe("number");
    }

    // Search + item_type filter
    const fabricSearch = svc.listAvailableStock(OWNER, { q: "BA01-1", item_type: "FABRIC" });
    expect(fabricSearch.items.length).toBeGreaterThan(0);
    expect(fabricSearch.items.every((r) => r.sku_code.includes("BA01-1") && r.item_type === "FABRIC")).toBe(true);

    // Role permission masking on default_cost
    const salesView = svc.listAvailableStock(SALES, { page: 1, page_size: 5 });
    expect(salesView.can_view_cost).toBe(false);
    expect(salesView.items.every((r) => !("default_cost" in r))).toBe(true);

    const staffView = svc.listAvailableStock(WAREHOUSE_STAFF, { page: 1, page_size: 5 });
    expect(staffView.can_view_cost).toBe(false);
    expect(staffView.items.every((r) => !("default_cost" in r))).toBe(true);
  });

  it("FR-SYS-MENU: allows ONLY sysadmin to toggle left-sidebar visibility, protects users menu, and intersects visibility with RBAC", async () => {
    const svc = new BinhAnInventoryService({ seed: true });

    // 1. Non-sysadmin (even OWNER) cannot update menu_visibility_config
    expect(() =>
      svc.updateMenuVisibilityConfig(OWNER, { updates: { orders: false } }),
    ).toThrow(InventoryError);
    try {
      svc.updateMenuVisibilityConfig(OWNER, { updates: { orders: false } });
    } catch (err) {
      expect((err as InventoryError).statusCode).toBe(403);
    }

    // 2. Safeguard: even sysadmin cannot disable `users` menu
    let lockErr: unknown;
    try {
      svc.updateMenuVisibilityConfig(SYSADMIN, { updates: { users: false } });
    } catch (err) {
      lockErr = err;
    }
    expect(lockErr).toBeInstanceOf(InventoryError);
    expect((lockErr as InventoryError).statusCode).toBe(400);
    expect((lockErr as InventoryError).code).toBe("MENU_LOCKED");

    // 3. Sysadmin toggles `orders` and `eod` off via /api/sysadmin/menu-visibility
    const loginRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "sysadmin", password: "abcd@1234" }),
      }),
      ["auth", "login"],
      svc,
    );
    expect(loginRes.status).toBe(200);
    const cookiePair = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    const patchRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/menu-visibility", {
        method: "PATCH",
        headers: { cookie: cookiePair, "content-type": "application/json" },
        body: JSON.stringify({ updates: { orders: false, eod: false } }),
      }),
      ["menu-visibility"],
      svc,
    );
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { data: { map: Record<string, boolean> } };
    expect(patchJson.data.map.orders).toBe(false);
    expect(patchJson.data.map.eod).toBe(false);
    expect(patchJson.data.map.users).toBe(true);
    expect(patchJson.data.map.available_stock).toBe(true);

    // 4. Sidebar renders item ONLY when BOTH menu_visibility_config[key] === true AND role has permission
    const ownerMenus = evaluateVisibleMenus(patchJson.data.map, DEFAULT_ROLE_PERMISSIONS.OWNER);
    expect(ownerMenus).not.toContain("orders");
    expect(ownerMenus).not.toContain("eod");
    expect(ownerMenus).toContain("available_stock");
    expect(ownerMenus).toContain("users");

    const salesMenus = evaluateVisibleMenus(patchJson.data.map, DEFAULT_ROLE_PERMISSIONS.SALES);
    expect(salesMenus).not.toContain("orders"); // disabled by tenant config
    expect(salesMenus).not.toContain("users"); // lacks users.manage perm
    expect(salesMenus).toContain("available_stock");
    expect(salesMenus).toContain("products");

    expect(isMenuAccessible("orders", patchJson.data.map, DEFAULT_ROLE_PERMISSIONS.OWNER)).toEqual({
      allowed: false,
      reason: "MENU_DISABLED",
    });
    expect(isMenuAccessible("users", patchJson.data.map, DEFAULT_ROLE_PERMISSIONS.SALES)).toEqual({
      allowed: false,
      reason: "FORBIDDEN",
    });
  });

  it("verifies FR-AVAIL 12 exact columns, FR-PROD Master Data UI, and refined Login card visual details", () => {
    const webAdminUi = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/WebAdminApp.tsx"),
      "utf8",
    );
    const loginPage = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/app/login/page.tsx"),
      "utf8",
    );
    const globalsCss = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/app/globals.css"),
      "utf8",
    );

    // FR-AVAIL exact 12 column headers & Phase 2 disabled Lịch sử tooltip
    expect(webAdminUi).toContain("Tồn khả dụng");
    expect(webAdminUi).toContain('title="Sẽ mở ở Phase 2"');
    const expectedAvailCols = [
      "<th>Mã SP</th>",
      "<th>Khổ (cm)</th>",
      "<th>Tem gốc</th>",
      "<th>Vị trí kho</th>",
      "<th>Tên sản phẩm</th>",
      "<th>Loại</th>",
      "<th>Quy cách / ĐVT</th>",
      '<th className="num">Tồn thực tế</th>',
      '<th className="num">Tồn tạm giữ</th>',
      '<th className="num">Khả dụng bán</th>',
      '<th className="num">Giá vốn mặc định</th>',
      '<th className="num">Lịch sử</th>',
    ];
    let lastPos = webAdminUi.indexOf('section === "available_stock"');
    expect(lastPos).toBeGreaterThan(-1);
    for (const col of expectedAvailCols) {
      const nextPos = webAdminUi.indexOf(col, lastPos);
      expect(nextPos).toBeGreaterThan(lastPos);
      lastPos = nextPos;
    }

    // Login page 4-color Google SVG inside white circular badge + single-line button + enlarged logo box
    expect(loginPage).toContain("#4285F4");
    expect(loginPage).toContain("#34A853");
    expect(loginPage).toContain("#FBBC05");
    expect(loginPage).toContain("#EA4335");
    expect(loginPage).toContain("google-icon-badge");
    expect(loginPage).toContain("google-signin-btn");
    expect(loginPage).toContain("google-signin-label");
    expect(loginPage).toContain("auth-logo-box");
    expect(loginPage).toContain("Đăng nhập bằng Google (Gmail )");
    expect(globalsCss).toContain("width: 112px;");
    expect(globalsCss).toContain("width: 128px;");
    expect(globalsCss).toContain("border-radius: 24px;");
    expect(globalsCss).toContain("white-space: nowrap;");
  });
});
