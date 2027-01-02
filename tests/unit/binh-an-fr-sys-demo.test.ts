import { describe, expect, it } from "vitest";
import {
  BinhAnInventoryService,
  DEMO_CLEANUP_CONFIRM_CODE,
  InventoryError,
  type ActorContext,
  type DemoCleanupResult,
  type DemoDataPreview,
  type DemoLockUpdateResult,
  type DemoSeedResult,
} from "@connector-platform/inventory";
import { handleSysAdminApi } from "../../apps/inventory/src/lib/sysadmin-handler";

const SYSADMIN: ActorContext = {
  userId: "sysadmin",
  role: "OWNER",
  isSysAdmin: true,
  sysAdminUsername: "sysadmin",
  ipAddress: "127.0.0.1",
};

const OWNER: ActorContext = {
  userId: "u-01",
  role: "OWNER",
  isSysAdmin: false,
  ipAddress: "127.0.0.1",
};

function makeSysAdminReq(
  method: string,
  path: string,
  body?: unknown,
  roleHeader = "SYSADMIN",
): Request {
  const headers: Record<string, string> = {
    "x-inventory-role": roleHeader,
  };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return new Request(`http://localhost/api/sysadmin/${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("BRD Section 14.2 (FR-SYS-DEMO) — Demo Data Management & Safe Cleanup", () => {
  it("seeds 5 representative DEMO- scenarios idempotently with is_demo = TRUE, audit trail, and created_by/confirmed_by", async () => {
    const svc = new BinhAnInventoryService({ seed: true });

    const initialPreview = svc.previewDemoData(SYSADMIN);
    expect(initialPreview.demo_tools_locked).toBe(false);
    expect(initialPreview.total_rows).toBe(0);

    // First seed run
    const first = svc.seedDemoData(SYSADMIN, "Khởi tạo dữ liệu demo UAT");
    expect(first.seeded).toBe(true);
    expect(first.inserted_counts.products).toBe(5);
    expect(first.inserted_counts.storage_locations).toBe(4);
    expect(first.inserted_counts.orders).toBe(3);
    expect(first.inserted_counts.inventory_documents).toBe(4); // 2 GRN + 2 GIN
    expect(first.inserted_counts.disposal_hold_lots).toBe(1);
    expect(first.inserted_counts.notifications).toBe(4);
    expect(first.total_inserted).toBeGreaterThan(0);

    // Second seed run must be strictly idempotent (zero duplicates)
    const second = svc.seedDemoData(SYSADMIN, "Chạy lặp lần 2");
    expect(second.seeded).toBe(true);
    expect(second.total_inserted).toBe(0);
    expect(second.inserted_counts.products).toBe(0);
    expect(second.inserted_counts.orders).toBe(0);
    expect(second.inserted_counts.inventory_documents).toBe(0);
    expect(second.inserted_counts.disposal_hold_lots).toBe(0);
    expect(second.inserted_counts.notifications).toBe(0);
    expect(second.current_preview.counts.products).toBe(5);
    expect(second.current_preview.counts.orders).toBe(3);

    // Verify all 5 scenarios: 4 FABRIC (supports_odd_lot_disposal = true) + 1 ACCESSORY (false)
    const allProducts = svc.listProducts(SYSADMIN);
    const demoProducts = allProducts.filter((p) => p.sku_code.startsWith("DEMO-"));
    expect(demoProducts).toHaveLength(5);
    for (const p of demoProducts) {
      expect(p.is_demo).toBe(true);
    }
    const demoFabrics = demoProducts.filter((p) => p.item_type === "FABRIC");
    const demoAccessories = demoProducts.filter((p) => p.item_type === "ACCESSORY");
    expect(demoFabrics).toHaveLength(4);
    expect(demoFabrics.every((f) => f.supports_odd_lot_disposal === true)).toBe(true);
    expect(demoAccessories).toHaveLength(1);
    expect(demoAccessories[0]?.supports_odd_lot_disposal).toBe(false);

    // Verify Orders & created_by / confirmed_by
    const allOrders = svc.listOrders(SYSADMIN);
    const demoOrders = allOrders.filter((o) => o.order_no.startsWith("DEMO-"));
    expect(demoOrders).toHaveLength(3);
    const ordDraft = demoOrders.find((o) => o.order_no === "DEMO-DH001");
    const ordConf = demoOrders.find((o) => o.order_no === "DEMO-DH002");
    const ordDisp = demoOrders.find((o) => o.order_no === "DEMO-DH003");
    expect(ordDraft?.order_status).toBe("DRAFT");
    expect(ordDraft?.created_by).toBeTruthy();
    expect(ordConf?.order_status).toBe("CONFIRMED");
    expect(ordConf?.confirmed_by).toBeTruthy();
    expect(ordConf?.linked_outbound_no).toBe("DEMO-PX001");
    expect(ordDisp?.fulfillment_status).toBe("DISPATCHED");
    expect(ordDisp?.confirmed_by).toBeTruthy();

    // Verify Disposal Hold (< 1m) & Notifications
    const holdReport = svc.getDisposalHoldReport(SYSADMIN);
    expect(holdReport.items.some((h) => h.label_code === "DEMO-HUY001" && h.qty === 0.65)).toBe(true);

    const notis = svc.listNotifications(SYSADMIN);
    expect(notis.items.filter((n) => n.title.startsWith("[DEMO]"))).toHaveLength(4);

    // Verify Audit Log recorded DEMO_DATA_SEEDED
    const logs = svc.listAuditLogs(SYSADMIN, { action_type: "DEMO_DATA_SEEDED" });
    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(logs[0]?.actor_type).toBe("SYSADMIN");
    expect(logs[0]?.entity_table).toBe("demo_data");
  });

  it("safe cleanup deletes ONLY is_demo = TRUE rows (including live-generated demo children) and preserves real data 100%", async () => {
    const svc = new BinhAnInventoryService({ seed: true });

    // Record baseline real (is_demo = false) records + create an additional real product & order
    const realProduct = svc.createProduct(OWNER, {
      sku_code: "REAL-VA99",
      width_cm: 280,
      name: "Vải Thật Không Được Xóa",
      item_type: "FABRIC",
      default_cost: 90000,
      sale_price: 135000,
      on_hand_qty: 100,
    });
    const realOrder = svc.createOrderSnapshot(OWNER, {
      customer_name: "Khách Hàng Thật Production",
      customer_phone: "0909 999 888",
      items: [{ product_id: realProduct.id, qty: 10 }],
    });

    const realProductCountBefore = svc.listProducts(SYSADMIN).length;
    const realOrderCountBefore = svc.listOrders(SYSADMIN).length;
    const realInboundCountBefore = svc.listInboundReceipts(SYSADMIN).length;
    const realOutboundCountBefore = svc.listOutboundSlips(SYSADMIN).length;

    // Seed demo data
    svc.seedDemoData(SYSADMIN);

    // Run a REAL workflow action on DEMO-DH001 (Confirm Order -> auto-generates DRAFT SALE Outbound Slip)
    const demoDraftOrder = svc.listOrders(SYSADMIN).find((o) => o.order_no === "DEMO-DH001");
    expect(demoDraftOrder).toBeDefined();
    const confirmResult = await svc.confirmOrder(demoDraftOrder!.id, SYSADMIN);
    expect(confirmResult.order.order_status).toBe("CONFIRMED");
    expect(confirmResult.outbound_slip.doc_status).toBe("DRAFT");
    expect(confirmResult.outbound_slip.is_demo).toBe(true);

    // Preview must reflect all demo rows including the newly auto-created outbound slip
    const previewBeforeCleanup = svc.previewDemoData(SYSADMIN);
    expect(previewBeforeCleanup.counts.products).toBe(5);
    expect(previewBeforeCleanup.counts.orders).toBe(3);
    expect(previewBeforeCleanup.counts.inventory_documents).toBe(5); // 2 GRN + 2 seeded GIN + 1 live-confirmed GIN

    // Execute safe cleanup with exact XOA-DEMO confirmation code
    const cleanupRes = svc.cleanupDemoData(SYSADMIN, DEMO_CLEANUP_CONFIRM_CODE, "Dọn sạch demo trước Go-live");
    expect(cleanupRes.cleaned).toBe(true);
    expect(cleanupRes.deleted_counts.products).toBe(5);
    expect(cleanupRes.deleted_counts.orders).toBe(3);
    expect(cleanupRes.deleted_counts.inventory_documents).toBe(5);
    expect(cleanupRes.deleted_counts.disposal_hold_lots).toBe(1);
    expect(cleanupRes.current_preview.total_rows).toBe(0);

    // Real (is_demo = FALSE) records MUST remain 100% intact
    const productsAfter = svc.listProducts(SYSADMIN);
    const ordersAfter = svc.listOrders(SYSADMIN);
    expect(productsAfter).toHaveLength(realProductCountBefore);
    expect(ordersAfter).toHaveLength(realOrderCountBefore);
    expect(svc.listInboundReceipts(SYSADMIN)).toHaveLength(realInboundCountBefore);
    expect(svc.listOutboundSlips(SYSADMIN)).toHaveLength(realOutboundCountBefore);
    expect(productsAfter.some((p) => p.id === realProduct.id && p.sku_code === "REAL-VA99")).toBe(true);
    expect(ordersAfter.some((o) => o.id === realOrder.id)).toBe(true);
    expect(productsAfter.some((p) => p.sku_code.startsWith("DEMO-"))).toBe(false);
    expect(ordersAfter.some((o) => o.order_no.startsWith("DEMO-"))).toBe(false);

    // Audit log must record DEMO_DATA_CLEANED
    const cleanLogs = svc.listAuditLogs(SYSADMIN, { action_type: "DEMO_DATA_CLEANED" });
    expect(cleanLogs).toHaveLength(1);
    expect(cleanLogs[0]?.actor_type).toBe("SYSADMIN");
  });

  it("enforces XOA-DEMO confirmation code guard and demo_tools_locked = TRUE (409 Conflict) on both seed and cleanup", () => {
    const svc = new BinhAnInventoryService({ seed: true });
    svc.seedDemoData(SYSADMIN);

    // Wrong confirmation code must be rejected with 400 DEMO_CLEANUP_CONFIRM_MISMATCH
    try {
      svc.cleanupDemoData(SYSADMIN, "WRONG-CODE");
      expect.fail("Expected DEMO_CLEANUP_CONFIRM_MISMATCH error");
    } catch (err) {
      expect(err).toBeInstanceOf(InventoryError);
      expect((err as InventoryError).code).toBe("DEMO_CLEANUP_CONFIRM_MISMATCH");
      expect((err as InventoryError).statusCode).toBe(400);
    }

    // Lock demo tools (Go-live)
    const lockRes = svc.setDemoToolsLocked(SYSADMIN, true, "Đã Go-live production");
    expect(lockRes.demo_tools_locked).toBe(true);
    expect(svc.previewDemoData(SYSADMIN).demo_tools_locked).toBe(true);

    // Seed when locked -> 409 Conflict (DEMO_TOOLS_LOCKED)
    try {
      svc.seedDemoData(SYSADMIN);
      expect.fail("Expected DEMO_TOOLS_LOCKED on seed");
    } catch (err) {
      expect(err).toBeInstanceOf(InventoryError);
      expect((err as InventoryError).code).toBe("DEMO_TOOLS_LOCKED");
      expect((err as InventoryError).statusCode).toBe(409);
    }

    // Cleanup when locked -> 409 Conflict (DEMO_TOOLS_LOCKED), even with valid XOA-DEMO
    try {
      svc.cleanupDemoData(SYSADMIN, "XOA-DEMO");
      expect.fail("Expected DEMO_TOOLS_LOCKED on cleanup");
    } catch (err) {
      expect(err).toBeInstanceOf(InventoryError);
      expect((err as InventoryError).code).toBe("DEMO_TOOLS_LOCKED");
      expect((err as InventoryError).statusCode).toBe(409);
    }

    // Unlock restores operations
    svc.setDemoToolsLocked(SYSADMIN, false, "Mở lại để dọn demo");
    const cleaned = svc.cleanupDemoData(SYSADMIN, "XOA-DEMO");
    expect(cleaned.cleaned).toBe(true);
    expect(cleaned.current_preview.total_rows).toBe(0);
  });

  it("enforces strict sysadmin-only access (HTTP 403) and end-to-end API behavior on /api/sysadmin/demo/*", async () => {
    const svc = new BinhAnInventoryService({ seed: true });

    // Non-sysadmin business user (OWNER with users.manage) must be blocked with 403 on all /demo routes
    for (const [method, path, body] of [
      ["GET", "demo/preview", undefined],
      ["POST", "demo/seed", {}],
      ["POST", "demo/cleanup", { confirm_code: "XOA-DEMO" }],
      ["PATCH", "demo/lock", { locked: true }],
    ] as const) {
      const res = await handleSysAdminApi(
        makeSysAdminReq(method, path, body, "OWNER"),
        path.split("/"),
        svc,
        { oauthConfigured: false },
      );
      expect(res.status).toBe(403);
    }

    // SysAdmin: Preview -> Seed -> Mismatched Cleanup (400) -> Lock (200) -> Locked Seed/Cleanup (409) -> Unlock -> Cleanup (200)
    const previewRes = await handleSysAdminApi(
      makeSysAdminReq("GET", "demo/preview"),
      ["demo", "preview"],
      svc,
      { oauthConfigured: false },
    );
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as { data: DemoDataPreview };
    expect(previewJson.data.total_rows).toBe(0);

    const seedRes = await handleSysAdminApi(
      makeSysAdminReq("POST", "demo/seed", { reason: "Seed via API" }),
      ["demo", "seed"],
      svc,
      { oauthConfigured: false },
    );
    expect(seedRes.status).toBe(200);
    const seedJson = (await seedRes.json()) as { data: DemoSeedResult };
    expect(seedJson.data.inserted_counts.products).toBe(5);

    const badCleanupRes = await handleSysAdminApi(
      makeSysAdminReq("POST", "demo/cleanup", { confirm_code: "DELETE-ALL" }),
      ["demo", "cleanup"],
      svc,
      { oauthConfigured: false },
    );
    expect(badCleanupRes.status).toBe(400);

    const lockRes = await handleSysAdminApi(
      makeSysAdminReq("PATCH", "demo/lock", { locked: true }),
      ["demo", "lock"],
      svc,
      { oauthConfigured: false },
    );
    expect(lockRes.status).toBe(200);
    const lockJson = (await lockRes.json()) as { data: DemoLockUpdateResult };
    expect(lockJson.data.demo_tools_locked).toBe(true);

    const lockedSeedRes = await handleSysAdminApi(
      makeSysAdminReq("POST", "demo/seed", {}),
      ["demo", "seed"],
      svc,
      { oauthConfigured: false },
    );
    expect(lockedSeedRes.status).toBe(409);

    const lockedCleanupRes = await handleSysAdminApi(
      makeSysAdminReq("POST", "demo/cleanup", { confirm_code: "XOA-DEMO" }),
      ["demo", "cleanup"],
      svc,
      { oauthConfigured: false },
    );
    expect(lockedCleanupRes.status).toBe(409);

    await handleSysAdminApi(
      makeSysAdminReq("PATCH", "demo/lock", { locked: false }),
      ["demo", "lock"],
      svc,
      { oauthConfigured: false },
    );

    const okCleanupRes = await handleSysAdminApi(
      makeSysAdminReq("POST", "demo/cleanup", { confirm_code: "XOA-DEMO" }),
      ["demo", "cleanup"],
      svc,
      { oauthConfigured: false },
    );
    expect(okCleanupRes.status).toBe(200);
    const cleanupJson = (await okCleanupRes.json()) as { data: DemoCleanupResult };
    expect(cleanupJson.data.cleaned).toBe(true);
    expect(cleanupJson.data.current_preview.total_rows).toBe(0);
  });
});
