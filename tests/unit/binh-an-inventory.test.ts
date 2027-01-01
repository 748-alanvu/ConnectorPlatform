import { describe, expect, it } from "vitest";
import {
  BinhAnInventoryService,
  calcFloorSellableQty,
  calcLeftoverReturnCost,
  calcOddLotRemainder,
  calcOrderTotals,
  calcWeightedAverageCost,
  calcWeightedAverageCostBatch,
  canRefundOrder,
  InventoryError,
  RBAC_PERMISSIONS,
  RBAC_ROLES,
  resolvePermissionsForRole,
  rlsCostColumnMasking,
  stateTransitionGuard,
  type ActorContext,
  type NxtRowFull,
} from "@connector-platform/inventory";

const OWNER: ActorContext = { userId: "u-01", role: "OWNER" };
const ACCOUNTANT: ActorContext = { userId: "u-02", role: "ACCOUNTANT" };
const MANAGER: ActorContext = { userId: "u-03", role: "WAREHOUSE_MANAGER" };
const STAFF: ActorContext = { userId: "u-04", role: "WAREHOUSE_STAFF" };
const SALES: ActorContext = { userId: "u-05", role: "SALES" };

describe("Xưởng Kho Bình An — Sprint 1 Dev Unit Tests (11/11 UT)", () => {
  // ---------------------------------------------------------------------------
  // UT-COST-01: calcWeightedAverageCost(oldQty, oldCost, inQty, inCost)
  // ---------------------------------------------------------------------------
  it("UT-COST-01: computes accurate weighted average cost for oldQty=0, oldQty>0, multi-line SKU, and zero-qty without divide-by-zero", () => {
    // oldQty = 0 -> takes incoming cost directly
    expect(calcWeightedAverageCost(0, 0, 50, 92000)).toBe(92000);
    // oldQty > 0 -> ((100 * 85000) + (50 * 100000)) / 150 = 90000
    expect(calcWeightedAverageCost(100, 85000, 50, 100000)).toBe(90000);
    // Fractional rounding (HALF_UP): ((10 * 80000) + (3 * 95000)) / 13 = 83461.538... -> 83462
    expect(calcWeightedAverageCost(10, 80000, 3, 95000)).toBe(83462);
    // Multiple lines of same SKU in 1 receipt
    const batch = calcWeightedAverageCostBatch(100, 85000, [
      { qty: 40, unitCost: 90000 },
      { qty: 60, unitCost: 95000 },
    ]);
    expect(batch.newQty).toBe(200);
    // (8,500,000 + 3,600,000 + 5,700,000) / 200 = 89,000
    expect(batch.newAvgCost).toBe(89000);
    // Zero total qty guard (no NaN / divide-by-zero)
    expect(calcWeightedAverageCost(0, 85000, 0, 0)).toBe(85000);
  });

  // ---------------------------------------------------------------------------
  // UT-COST-02: calcLeftoverReturnCost(sku)
  // ---------------------------------------------------------------------------
  it("UT-COST-02: always uses SKU default_cost for leftover fabric returns (never 0 VND dilution)", async () => {
    expect(calcLeftoverReturnCost({ default_cost: 135000 })).toBe(135000);

    const svc = new BinhAnInventoryService();
    const receipt = svc.createInboundReceipt(MANAGER, {
      is_leftover_return: true,
      items: [{ product_id: "prod-ba02-12-320", qty: 12.5, unit_cost: 0 }],
    });
    expect(receipt.doc_type).toBe("RETURN_IN");
    expect(receipt.items[0]?.unit_cost).toBe(135000);

    const confirmed = await svc.confirmInboundReceipt(receipt.id, MANAGER);
    expect(confirmed.document.doc_status).toBe("CONFIRMED");
    const prod = svc.getProductById(OWNER, "prod-ba02-12-320");
    expect(prod.on_hand_qty).toBe(232.5);
    expect(prod.avg_cost_price).toBe(135000);
  });

  // ---------------------------------------------------------------------------
  // UT-ORD-01: calcOrderTotals(items, discountPct, vatPct, shippingFee)
  // ---------------------------------------------------------------------------
  it("UT-ORD-01: computes exact order subtotal, discount (CK%), VAT (GTGT%), and shipping fee across edge cases", () => {
    // CK% = 0, GTGT% = 0, shipping = 0
    const plain = calcOrderTotals([{ qty: 26.5, unit_price: 68000 }], 0, 0, 0);
    expect(plain.subtotal).toBe(1802000);
    expect(plain.discountAmount).toBe(0);
    expect(plain.vatAmount).toBe(0);
    expect(plain.total).toBe(1802000);

    // Fractional CK% (5.5%), fractional GTGT% (8%), shipping > 0
    const complex = calcOrderTotals(
      [
        { qty: 10.5, unit_price: 115000 }, // 1,207,500
        { qty: 2, unit_price: 160000 }, // 320,000 -> subtotal 1,527,500
      ],
      5.5, // discount = round(84,012.5) = 84,013 -> afterDiscount = 1,443,487
      8, // vat = round(115,478.96) = 115,479
      50000,
    );
    expect(complex.subtotal).toBe(1527500);
    expect(complex.discountAmount).toBe(84013);
    expect(complex.afterDiscount).toBe(1443487);
    expect(complex.vatAmount).toBe(115479);
    expect(complex.shippingFee).toBe(50000);
    expect(complex.total).toBe(1443487 + 115479 + 50000);
  });

  // ---------------------------------------------------------------------------
  // UT-TX-01: confirmInboundReceipt(receiptId) — Deadlock-free product_id ASC locking
  // ---------------------------------------------------------------------------
  it("UT-TX-01: locks products strictly in product_id ASC order during concurrent inbound confirmations with zero deadlock", async () => {
    const svc = new BinhAnInventoryService();
    // Receipt A lists prod-ba03 first then prod-ba01; Receipt B lists prod-ba01 first then prod-ba03
    const rA = svc.createInboundReceipt(MANAGER, {
      items: [
        { product_id: "prod-ba03-2-280", qty: 20, unit_cost: 120000 },
        { product_id: "prod-ba01-1-280", qty: 50, unit_cost: 90000 },
      ],
    });
    const rB = svc.createInboundReceipt(MANAGER, {
      items: [
        { product_id: "prod-ba01-1-280", qty: 30, unit_cost: 95000 },
        { product_id: "prod-ba03-2-280", qty: 10, unit_cost: 125000 },
      ],
    });

    const [resA, resB] = await Promise.all([
      svc.confirmInboundReceipt(rA.id, OWNER),
      svc.confirmInboundReceipt(rB.id, MANAGER),
    ]);

    expect(resA.document.doc_status).toBe("CONFIRMED");
    expect(resB.document.doc_status).toBe("CONFIRMED");
    // Both confirmations locked product IDs strictly in ascending order
    expect(resA.locked_product_ids_asc).toEqual(["prod-ba01-1-280", "prod-ba03-2-280"]);
    expect(resB.locked_product_ids_asc).toEqual(["prod-ba01-1-280", "prod-ba03-2-280"]);
    expect(svc.lockManager.lockAcquisitionLog).toEqual([
      ["prod-ba01-1-280", "prod-ba03-2-280"],
      ["prod-ba01-1-280", "prod-ba03-2-280"],
    ]);

    // 100% of supplier quantities added (400 + 50 + 30 = 480; 180 + 20 + 10 = 210)
    expect(svc.getProductById(OWNER, "prod-ba01-1-280").on_hand_qty).toBe(480);
    expect(svc.getProductById(OWNER, "prod-ba03-2-280").on_hand_qty).toBe(210);
  });

  // ---------------------------------------------------------------------------
  // UT-TX-02: confirmInboundReceiptIdempotency(receiptId)
  // ---------------------------------------------------------------------------
  it("UT-TX-02: confirms an inbound receipt idempotently — repeated calls only post stock and ledger ONCE", async () => {
    const svc = new BinhAnInventoryService();
    const beforeQty = svc.getProductById(OWNER, "prod-pk-ray-24").on_hand_qty; // 80
    const receipt = svc.createInboundReceipt(STAFF, {
      items: [{ product_id: "prod-pk-ray-24", qty: 25, unit_cost: 112000 }],
    });

    const first = await svc.confirmInboundReceipt(receipt.id, MANAGER);
    const second = await svc.confirmInboundReceipt(receipt.id, MANAGER);

    expect(first.idempotent_replay).toBe(false);
    expect(second.idempotent_replay).toBe(true);
    expect(svc.getProductById(OWNER, "prod-pk-ray-24").on_hand_qty).toBe(beforeQty + 25);

    const ledgerEntries = svc
      .getStockMovements()
      .filter((m) => m.document_id === receipt.id);
    expect(ledgerEntries).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // UT-TX-03: recalculateFromRetroactiveEdit(date)
  // ---------------------------------------------------------------------------
  it("UT-TX-03: offloads retroactive inbound edit/cancel recalculation to an async background job without blocking UI", async () => {
    const svc = new BinhAnInventoryService();
    let backgroundRan = false;
    svc.onRetroactiveRecalcJob(async () => {
      backgroundRan = true;
    });

    const res = svc.recalculateFromRetroactiveEdit("2026-12-20", OWNER, {
      documentId: "doc-pn-001",
      reason: "Điều chỉnh đơn giá nhập hồi tố ngày 20/12",
    });

    // Returns immediately in QUEUED state before background microtask completes
    expect(res.queuedAsync).toBe(true);
    expect(res.job.status).toBe("QUEUED");
    expect(res.job.effective_from_date).toBe("2026-12-20");
    expect(backgroundRan).toBe(false);

    // Wait for async background job to run
    await new Promise((r) => setTimeout(r, 10));
    expect(backgroundRan).toBe(true);
    const jobs = svc.listRecalcJobs();
    expect(jobs[0]?.status).toBe("COMPLETED");
  });

  // ---------------------------------------------------------------------------
  // UT-SNAP-01: createOrderSnapshot(orderPayload)
  // ---------------------------------------------------------------------------
  it("UT-SNAP-01: freezes unit_price, pack_spec, and unit on order_items when master product changes afterwards", () => {
    const svc = new BinhAnInventoryService();
    const created = svc.createOrderSnapshot(SALES, {
      customer_name: "Khách Test Snapshot",
      customer_phone: "0901 222 333",
      items: [{ product_id: "prod-ba01-1-280", qty: 10, unit_price: 115000, pack_spec: "Cây 50m", unit: "m" }],
    });

    // Owner updates non-quantitative fields (sale_price, name) afterwards;
    // changing unit/pack_spec on a transacted product is blocked with 409 Conflict (FR-PROD)
    svc.updateProduct(OWNER, "prod-ba01-1-280", {
      sale_price: 145000,
      name: "Vải Cotton Lạnh – Trắng Tinh (Đổi tên)",
    });

    const reloaded = svc.getOrderById(OWNER, created.id);
    expect(reloaded.items[0]?.unit_price).toBe(115000);
    expect(reloaded.items[0]?.pack_spec).toBe("Cây 50m");
    expect(reloaded.items[0]?.unit).toBe("m");
  });

  // ---------------------------------------------------------------------------
  // UT-SNAP-02: deleteProductGuard(productId)
  // ---------------------------------------------------------------------------
  it("UT-SNAP-02: rejects hard delete for products referenced by orders/inbound/outbound and allows deleting unused SKUs", () => {
    const svc = new BinhAnInventoryService();
    // prod-ba01-1-280 has existing orders & inbound receipts -> hard delete must fail
    expect(() => svc.deleteProductGuard(OWNER, "prod-ba01-1-280")).toThrow(InventoryError);
    try {
      svc.deleteProductGuard(OWNER, "prod-ba01-1-280");
    } catch (err) {
      expect((err as InventoryError).code).toBe("PRODUCT_HAS_TRANSACTIONS");
    }

    // Archiving a transacted product succeeds with products.manage_approve
    const archived = svc.archiveProduct(MANAGER, "prod-ba01-1-280", "Ngừng kinh doanh mẫu cũ");
    expect(archived.status).toBe("ARCHIVED");

    // A brand-new unused SKU can be hard-deleted cleanly
    const unused = svc.createProduct(MANAGER, {
      sku_code: "BA99-99",
      width_cm: 280,
      name: "Vải thử nghiệm chưa giao dịch",
      default_cost: 70000,
    });
    const del = svc.deleteProductGuard(MANAGER, unused.id);
    expect(del.deleted).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // UT-RBAC-01: rlsCostColumnMasking(role)
  // ---------------------------------------------------------------------------
  it("UT-RBAC-01: omits unit_cost and all valuation fields from NXT payload for SALES and WAREHOUSE_STAFF", () => {
    const sampleRows: NxtRowFull[] = [
      {
        product_id: "prod-1",
        sku_code: "BA01-1",
        width_cm: 280,
        product_name: "Vải Cotton",
        color_hex: "#fff",
        pack_spec: "Cây 50m",
        unit: "m",
        unit_cost: 85000,
        opening_qty: 300,
        opening_val: 25500000,
        inbound_qty: 100,
        inbound_val: 8500000,
        outbound_qty: 50,
        outbound_val: 4250000,
        closing_qty: 350,
        closing_val: 29750000,
      },
    ];

    for (const restrictedRole of ["SALES", "WAREHOUSE_STAFF"] as const) {
      const masked = rlsCostColumnMasking(restrictedRole, sampleRows);
      expect(masked).toHaveLength(1);
      const row = masked[0] as Record<string, unknown>;
      expect(row).not.toHaveProperty("unit_cost");
      expect(row).not.toHaveProperty("opening_val");
      expect(row).not.toHaveProperty("inbound_val");
      expect(row).not.toHaveProperty("outbound_val");
      expect(row).not.toHaveProperty("closing_val");
      expect(row.closing_qty).toBe(350);
    }

    // OWNER and ACCOUNTANT receive full cost & valuation columns
    const ownerRows = rlsCostColumnMasking("OWNER", sampleRows);
    expect((ownerRows[0] as NxtRowFull).unit_cost).toBe(85000);
    expect((ownerRows[0] as NxtRowFull).closing_val).toBe(29750000);
  });

  // ---------------------------------------------------------------------------
  // UT-RBAC-02: stateTransitionGuard(doc, userPerms)
  // ---------------------------------------------------------------------------
  it("UT-RBAC-02: blocks direct UPDATE/DELETE when status !== NEW without *_approve permission", () => {
    const staffPerms = resolvePermissionsForRole("WAREHOUSE_STAFF");
    const salesPerms = resolvePermissionsForRole("SALES");
    const managerPerms = resolvePermissionsForRole("WAREHOUSE_MANAGER");

    // NEW status allowed for creator
    expect(stateTransitionGuard({ kind: "inbound", status: "NEW" }, staffPerms, "UPDATE").allowed).toBe(true);
    expect(stateTransitionGuard({ kind: "order", status: "NEW" }, salesPerms, "DELETE").allowed).toBe(true);

    // Post-NEW blocked without *_approve
    expect(() =>
      stateTransitionGuard({ kind: "inbound", status: "CONFIRMED" }, staffPerms, "UPDATE"),
    ).toThrow(/STATE_GUARD_VIOLATION|đã qua Mới/);

    expect(() =>
      stateTransitionGuard({ kind: "order", status: "PROCESSING" }, salesPerms, "DELETE"),
    ).toThrow(/STATE_GUARD_VIOLATION|đã qua Mới/);

    // Allowed when holding *_approve
    expect(
      stateTransitionGuard({ kind: "inbound", status: "CONFIRMED" }, managerPerms, "UPDATE").allowed,
    ).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // UT-CACHE-01: cacheInvalidationOnMutation(event)
  // ---------------------------------------------------------------------------
  it("UT-CACHE-01: emits immediate cache invalidation events and checks updated_at/version on mutations", async () => {
    const svc = new BinhAnInventoryService();
    const receivedEvents: string[] = [];
    svc.cache.subscribe((ev) => {
      receivedEvents.push(ev.type);
    });

    // Populate cache entry
    svc.cache.set("nxt:2026-12", [{ cached: true }], { version: 1, updated_at: "2026-12-29T00:00:00Z" });
    expect(svc.cache.get("nxt:2026-12")).toBeDefined();

    // Mutate product -> cache purged immediately & event emitted
    const created = svc.createProduct(OWNER, {
      sku_code: "BA05-1",
      width_cm: 280,
      name: "Vải mới cache test",
      default_cost: 90000,
    });
    expect(svc.cache.get("nxt:2026-12")).toBeUndefined();
    expect(receivedEvents).toContain("product.created");

    // Stale version conflict check prevents silent overwrite
    svc.updateProduct(OWNER, created.id, { name: "Vải cập nhật v2", expected_version: 1 });
    expect(() =>
      svc.updateProduct(OWNER, created.id, { name: "Ghi đè cũ", expected_version: 1 }),
    ).toThrow(/STALE_VERSION_CONFLICT|đã thay đổi/);

    // Confirm inbound receipt -> emits inbound.confirmed
    const inb = svc.createInboundReceipt(MANAGER, {
      items: [{ product_id: created.id, qty: 10, unit_cost: 90000 }],
    });
    await svc.confirmInboundReceipt(inb.id, MANAGER);
    expect(receivedEvents).toContain("inbound.confirmed");

    // Refund order -> emits order.refunded
    svc.executeRefund(ACCOUNTANT, "ord-2026-001", { amount: 3820000, method: "BANK_TRANSFER" });
    expect(receivedEvents).toContain("order.refunded");
  });
});

describe("Xưởng Kho Bình An — Sprint 1 Business Rules & QC Coverage Checks", () => {
  it("enforces exact 26 atomic permissions x 6 default system roles (including ADMIN), width_cm variant uniqueness, raw_spec_label & storage_locations", () => {
    expect(RBAC_PERMISSIONS).toHaveLength(26);
    expect(RBAC_ROLES).toHaveLength(6);

    const svc = new BinhAnInventoryService();
    // Same sku_code BA01-3 with different width_cm (280 & 320) coexist cleanly
    const ba013 = svc.listProducts(OWNER, { q: "BA01-3" });
    expect(ba013.map((p) => p.width_cm).sort()).toEqual([280, 320]);

    // Duplicate (sku_code, width_cm) is rejected
    expect(() =>
      svc.createProduct(OWNER, { sku_code: "BA01-3", width_cm: 280, name: "Trùng khổ", default_cost: 90000 }),
    ).toThrow(/DUPLICATE_SKU_VARIANT|Đã tồn tại/);

    // Verbatim raw_spec_label & SKU_LOCATION with empty aisle/rack/bin
    const ba0212 = svc.getProductById(OWNER, "prod-ba02-12-320");
    expect(ba0212.raw_spec_label).toBe("BA02-12-320+-5cm");
    expect(ba0212.location_code).toBe("BA02-12-320-5");
    const locs = svc.listLocations(OWNER);
    const skuLoc = locs.find((l) => l.location_code === "BA02-12-320-5");
    expect(skuLoc?.location_type).toBe("SKU_LOCATION");
    expect(skuLoc?.aisle).toBeNull();
    expect(skuLoc?.rack).toBeNull();
    expect(skuLoc?.bin).toBeNull();
  });

  it("enforces real-time session revocation on role change / user lock (TC-RBAC-01) and refund & overdraft guards (TC-ORD-04, TC-OUT-01)", async () => {
    const svc = new BinhAnInventoryService();

    // TC-RBAC-01: Locking user immediately revokes their active session
    svc.setUserStatus(OWNER, "u-05", "LOCKED");
    expect(() => svc.listOrders({ userId: "u-05", role: "SALES", sessionVersion: 1 })).toThrow(
      /ACCOUNT_LOCKED|tạm khóa/,
    );
    svc.setUserStatus(OWNER, "u-05", "ACTIVE");
    // Old sessionVersion=1 is now stale after status toggle bumped session_version
    expect(() => svc.listOrders({ userId: "u-05", role: "SALES", sessionVersion: 1 })).toThrow(
      /SESSION_REVOKED|thay đổi/,
    );

    // TC-ORD-04: Refund only enabled for CANCELLED + PAID + orders.refund
    const cancelledPaid = svc.getOrderById(OWNER, "ord-2026-001");
    expect(canRefundOrder(cancelledPaid, resolvePermissionsForRole("SALES"))).toBe(false);
    expect(canRefundOrder(cancelledPaid, resolvePermissionsForRole("ACCOUNTANT"))).toBe(true);
    expect(() =>
      svc.executeRefund(SALES, "ord-2026-001", { amount: 100000, method: "CASH" }),
    ).toThrow(/FORBIDDEN|không có quyền/);

    // TC-OUT-01: Overdraft blocked for normal confirm; Manager/Owner must supply reason
    const overSlip = svc.createOutboundSlip(MANAGER, {
      receiver_name: "Khách gấp",
      items: [{ product_id: "prod-pk-ray-24", qty: 999 }],
    });
    await expect(svc.confirmOutboundSlip(overSlip.id, MANAGER)).rejects.toThrow(/INSUFFICIENT_STOCK|không đủ tồn/);
    await expect(
      svc.confirmOutboundSlip(overSlip.id, MANAGER, { allow_overdraft: true, override_reason: "" }),
    ).rejects.toThrow(/OVERRIDE_REASON_REQUIRED|Bắt buộc nhập lý do/);

    const approved = await svc.confirmOutboundSlip(overSlip.id, MANAGER, {
      allow_overdraft: true,
      override_reason: "Khách dự án cần giao gấp, hàng nhập bổ sung chiều nay",
    });
    expect(approved.document.doc_status).toBe("CONFIRMED");
    expect(approved.document.allow_overdraft).toBe(true);
  });

  it("searches orders by code, customer name, phone with/without spaces, and SKU (TC-ORD-02)", () => {
    const svc = new BinhAnInventoryService();
    expect(svc.listOrders(OWNER, { q: "0942454939" }).map((o) => o.order_no)).toContain("DH-2026-005");
    expect(svc.listOrders(OWNER, { q: "0942 454 939" }).map((o) => o.order_no)).toContain("DH-2026-005");
    expect(svc.listOrders(OWNER, { q: "Ngọc Diễm" }).map((o) => o.order_no)).toContain("DH-2026-005");
    expect(svc.listOrders(OWNER, { q: "BA02-12" }).map((o) => o.order_no)).toContain("DH-2026-002");
  });

  it("enforces personal Gmail OAuth PENDING_APPROVAL isolation, Admin approval with role & warehouse, rejection, session_version bump & audit logs", () => {
    const svc = new BinhAnInventoryService();
    const warehouses = svc.listWarehouses(OWNER);
    expect(warehouses.length).toBeGreaterThan(0);
    const defaultWhId = warehouses[0]!.id;

    // 1. First-time Gmail login creates PENDING_APPROVAL user with role=null
    const pendingRes = svc.upsertOAuthPendingUser({
      auth_user_id: "00000000-0000-0000-0000-000000000901",
      email: "nhanvien.moi@gmail.com",
      full_name: "Nguyễn Văn Mới",
    });
    expect(pendingRes.is_new).toBe(true);
    expect(pendingRes.user.status).toBe("PENDING_APPROVAL");
    expect(pendingRes.user.role).toBeNull();
    expect(pendingRes.user.session_version).toBe(1);

    // 2. PENDING_APPROVAL user is blocked from reading any inventory data
    const pendingActor: ActorContext = {
      userId: pendingRes.user.id,
      role: "SALES",
      sessionVersion: 1,
    };
    expect(() => svc.listProducts(pendingActor)).toThrow(/ACCOUNT_PENDING_APPROVAL|chờ Admin/);
    expect(() => svc.listOrders(pendingActor)).toThrow(/ACCOUNT_PENDING_APPROVAL|chờ Admin/);
    expect(() => svc.getNxtReport(pendingActor)).toThrow(/ACCOUNT_PENDING_APPROVAL|chờ Admin/);

    // 3. Pending user appears in Admin pending_users queue
    const metaBefore = svc.getRbacMetadata(OWNER);
    expect(metaBefore.pending_users.map((u) => u.id)).toContain(pendingRes.user.id);

    // 4. Non-admin cannot approve
    expect(() =>
      svc.approveUser(SALES, pendingRes.user.id, { role: "SALES", warehouse_id: defaultWhId }),
    ).toThrow(/FORBIDDEN|không có quyền/);

    // 5. Admin approves user -> ACTIVE + role + warehouse + session_version bumped to 2
    const approved = svc.approveUser(OWNER, pendingRes.user.id, {
      role: "SALES",
      warehouse_id: defaultWhId,
      note: "Cấp quyền Sale kho chính",
    });
    expect(approved.status).toBe("ACTIVE");
    expect(approved.role).toBe("SALES");
    expect(approved.default_warehouse_id).toBe(defaultWhId);
    expect(approved.session_version).toBe(2);

    // Old sessionVersion=1 is revoked; refreshed sessionVersion=2 accesses allowed SALES endpoints with cost masked
    expect(() => svc.listProducts(pendingActor)).toThrow(/SESSION_REVOKED|thay đổi/);
    const activeSalesActor: ActorContext = {
      userId: approved.id,
      role: "SALES",
      sessionVersion: approved.session_version,
    };
    expect(svc.listProducts(activeSalesActor).length).toBeGreaterThan(0);
    const nxt = svc.getNxtReport(activeSalesActor);
    expect(nxt.length).toBeGreaterThan(0);
    expect("unit_cost" in nxt[0]!).toBe(false);

    // 6. Second Gmail user rejected by Admin -> REJECTED + session_version bumped + blocked
    const rejectCandidate = svc.upsertOAuthPendingUser({
      auth_user_id: "00000000-0000-0000-0000-000000000902",
      email: "stranger@gmail.com",
      full_name: "Người Lạ",
    });
    const rejected = svc.rejectUser(OWNER, rejectCandidate.user.id, {
      reason: "Không phải nhân sự Xưởng Kho Bình An",
    });
    expect(rejected.status).toBe("REJECTED");
    expect(rejected.role).toBeNull();
    expect(rejected.session_version).toBe(2);
    expect(() =>
      svc.listProducts({ userId: rejected.id, role: "SALES", sessionVersion: 2 }),
    ).toThrow(/ACCOUNT_REJECTED|từ chối/);

    // 7. Audit logs capture registration, approval, and rejection
    const actions = svc.auditLogs.map((a) => a.action_type);
    expect(actions).toContain("USER_OAUTH_REGISTERED_PENDING");
    expect(actions).toContain("USER_APPROVED");
    expect(actions).toContain("USER_REJECTED");
  });

  it("enforces FLOOR_METER whole-meter sellable rounding, odd-lot (< 1m) disposal suggestions, 2-step IS_DISPOSAL workflow, cost masking & Ton_Tam_Giu CSV header", async () => {
    // 1. FLOOR_METER rounding math (DB stays NUMERIC(12,2), sellable rounds down to integer meters for FABRIC)
    expect(calcFloorSellableQty(0.5, "FABRIC", "FLOOR_METER")).toBe(0);
    expect(calcFloorSellableQty(1.5, "FABRIC", "FLOOR_METER")).toBe(1);
    expect(calcFloorSellableQty(26.95, "FABRIC", "FLOOR_METER")).toBe(26);
    expect(calcFloorSellableQty(2.5, "ACCESSORY", "FLOOR_METER")).toBe(2.5);
    expect(calcOddLotRemainder(0.5, "FABRIC")).toBe(0.5);
    expect(calcOddLotRemainder(120.5, "FABRIC")).toBe(0.5);
    expect(calcOddLotRemainder(120.0, "FABRIC")).toBe(0);
    expect(calcOddLotRemainder(10.5, "ACCESSORY")).toBe(0);

    const svc = new BinhAnInventoryService();

    // 2. Seeded prod-ba01-3-320 has 120.5m -> detected as 0.5m odd lot (< 1m) with cost visible to OWNER/MANAGER
    const ownerOverview = svc.getOddLotDisposalOverview(OWNER);
    expect(ownerOverview.rounding_mode).toBe("FLOOR_METER");
    const ba013Sug = ownerOverview.suggestions.find((s) => s.product_id === "prod-ba01-3-320");
    expect(ba013Sug).toBeDefined();
    expect(ba013Sug?.on_hand_qty).toBe(120.5);
    expect(ba013Sug?.sellable_floor_qty).toBe(120);
    expect(ba013Sug?.odd_lot_qty).toBe(0.5);
    expect(ba013Sug?.unit_cost).toBe(102000);
    expect(ba013Sug?.estimated_disposal_value).toBe(51000);

    // 3. SALES and WAREHOUSE_STAFF NEVER see unit_cost or disposal valuation (nxt.view_cost masking)
    const salesOverview = svc.getOddLotDisposalOverview(SALES);
    const salesSug = salesOverview.suggestions.find((s) => s.product_id === "prod-ba01-3-320");
    expect(salesSug?.odd_lot_qty).toBe(0.5);
    expect("unit_cost" in (salesSug ?? {})).toBe(false);
    expect("estimated_disposal_value" in (salesSug ?? {})).toBe(false);
    expect("total_disposed_value" in salesOverview.summary).toBe(false);

    // 4. 2-step disposal workflow: Step 1 creates NEW slip with is_disposal=true, Step 2 confirms & deducts 0.5m
    const slip = svc.createOddLotDisposalSlip(MANAGER, { product_id: "prod-ba01-3-320" });
    expect(slip.is_disposal).toBe(true);
    expect(slip.outbound_reason).toBe("DISPOSAL");
    expect(slip.doc_status).toBe("NEW");
    expect(slip.items[0]?.qty).toBe(0.5);

    const midOverview = svc.getOddLotDisposalOverview(OWNER);
    expect(midOverview.summary.pending_slip_count).toBe(1);
    expect(midOverview.suggestions.find((s) => s.product_id === "prod-ba01-3-320")?.has_pending_disposal_slip).toBe(true);

    const confirmed = await svc.confirmOutboundSlip(slip.id, MANAGER);
    expect(confirmed.document.doc_status).toBe("CONFIRMED");
    expect(svc.getProductById(OWNER, "prod-ba01-3-320").on_hand_qty).toBe(120);
    expect(svc.getProductById(OWNER, "prod-ba01-3-320").odd_lot_qty).toBe(0);

    const afterOverview = svc.getOddLotDisposalOverview(OWNER);
    expect(afterOverview.suggestions.some((s) => s.product_id === "prod-ba01-3-320")).toBe(false);
    expect(afterOverview.summary.confirmed_slip_count).toBe(1);
    expect(afterOverview.summary.total_disposed_qty).toBe(0.5);
    expect(afterOverview.summary.total_disposed_value).toBe(51000);

    // 5. CSV export labels reserved_qty as Ton_Tam_Giu (no Cho_Giao)
    const csv = svc.exportProductsCsv(OWNER);
    expect(csv.split("\n")[0]).toContain("Ton_Tam_Giu");
    expect(csv.split("\n")[0]).toContain("Kha_Dung_Ban_FLOOR");
    expect(csv).not.toContain("Cho_Giao");
  });

  it("enforces opt-in DISPOSAL_HOLD on outbound confirmation, blocks supports_odd_lot_disposal=false products, masks cost, and supports 2-step batch disposal approval", async () => {
    const svc = new BinhAnInventoryService();

    // 1. Verify default supports_odd_lot_disposal flags (FABRIC=true, ACCESSORY/SERVICE=false)
    expect(svc.getProductById(OWNER, "prod-ba01-1-280").supports_odd_lot_disposal).toBe(true);
    expect(svc.getProductById(OWNER, "prod-pk-ray-24").supports_odd_lot_disposal).toBe(false);
    expect(svc.getProductById(OWNER, "prod-dv-may-01").supports_odd_lot_disposal).toBe(false);

    // 2. Normal outbound confirmation WITHOUT opt-in has ZERO impact on damaged_qty or disposal_hold_lots
    const beforeNormal = svc.getProductById(OWNER, "prod-ba01-1-280");
    const normalSlip = svc.createOutboundSlip(MANAGER, {
      receiver_name: "Khách bình thường",
      items: [{ product_id: "prod-ba01-1-280", qty: 10 }],
    });
    expect(normalSlip.items[0]?.supports_odd_lot_disposal).toBe(true);
    await svc.confirmOutboundSlip(normalSlip.id, MANAGER);
    const afterNormal = svc.getProductById(OWNER, "prod-ba01-1-280");
    expect(afterNormal.on_hand_qty).toBe(beforeNormal.on_hand_qty - 10);
    expect(afterNormal.damaged_qty).toBe(beforeNormal.damaged_qty);
    expect(svc.getDisposalHoldReport(OWNER).items).toHaveLength(0);

    // 3. Attempting DISPOSAL_HOLD for ACCESSORY (supports_odd_lot_disposal = false) is STRICTLY blocked
    const accSlip = svc.createOutboundSlip(MANAGER, {
      receiver_name: "Khách mua phụ kiện",
      items: [{ product_id: "prod-pk-ray-24", qty: 2 }],
    });
    expect(accSlip.items[0]?.supports_odd_lot_disposal).toBe(false);
    await expect(
      svc.confirmOutboundSlip(accSlip.id, MANAGER, {
        disposal_holds: [{ product_id: "prod-pk-ray-24", qty: 1, reason: "DEFECT" }],
      }),
    ).rejects.toMatchObject({ code: "DISPOSAL_HOLD_NOT_SUPPORTED" });

    // 4. Opt-in DISPOSAL_HOLD on FABRIC moves measured remnant (0.75m) into damaged_qty with HUY-YYMMDD-STT label
    const beforeHold = svc.getProductById(OWNER, "prod-ba01-1-280");
    const fabricSlip = svc.createOutboundSlip(MANAGER, {
      receiver_name: "Khách cắt vải rèm",
      items: [{ product_id: "prod-ba01-1-280", qty: 20 }],
    });
    const confirmRes = await svc.confirmOutboundSlip(fabricSlip.id, MANAGER, {
      disposal_holds: [
        {
          product_id: "prod-ba01-1-280",
          qty: 0.75,
          reason: "SHORT_END_LT_1M",
          photo_url: "https://example.com/remnant.jpg",
          note: "Khúc cuối cây sau khi cắt",
        },
      ],
    });
    expect(confirmRes.disposal_holds_created).toHaveLength(1);
    const createdLot = confirmRes.disposal_holds_created![0]!;
    expect(createdLot.label_code).toMatch(/^HUY-\d{6}-\d{3}$/);
    expect(createdLot.source_outbound_id).toBe(fabricSlip.id);
    expect(createdLot.status).toBe("PENDING_DISPOSAL");

    const afterHold = svc.getProductById(OWNER, "prod-ba01-1-280");
    expect(afterHold.on_hand_qty).toBe(beforeHold.on_hand_qty - 20.75);
    expect(afterHold.damaged_qty).toBe(beforeHold.damaged_qty + 0.75);

    // 5. Khu chờ hủy report exposes valuation to OWNER/ACCOUNTANT and strictly masks it for WAREHOUSE_STAFF/SALES
    const ownerReport = svc.getDisposalHoldReport(OWNER);
    expect(ownerReport.summary.pending_hold_count).toBe(1);
    expect(ownerReport.summary.pending_hold_qty).toBe(0.75);
    expect(ownerReport.summary.pending_hold_value).toBe(63750); // 0.75 * 85,000

    const staffReport = svc.getDisposalHoldReport(STAFF);
    expect(staffReport.summary.pending_hold_qty).toBe(0.75);
    expect("pending_hold_value" in staffReport.summary).toBe(false);
    expect("unit_cost" in staffReport.items[0]!).toBe(false);
    expect("hold_value" in staffReport.items[0]!).toBe(false);

    // 6. Batch 2-step disposal approval: Step 1 (ACCOUNTANT creates batch PXH slip) -> Step 2 (MANAGER confirms)
    const batch = svc.createBatchDisposalSlipFromHolds(ACCOUNTANT, { hold_ids: [createdLot.id] });
    expect(batch.lot_count).toBe(1);
    expect(batch.document.is_disposal).toBe(true);
    expect(batch.document.doc_status).toBe("NEW");
    expect(batch.document.items[0]?.condition).toBe("DAMAGED");

    await svc.confirmOutboundSlip(batch.document.id, MANAGER);
    const afterBatchDispose = svc.getProductById(OWNER, "prod-ba01-1-280");
    expect(afterBatchDispose.damaged_qty).toBe(beforeHold.damaged_qty);

    const finalReport = svc.getDisposalHoldReport(OWNER);
    expect(finalReport.summary.pending_hold_count).toBe(0);
    expect(finalReport.summary.disposed_count).toBe(1);
    expect(finalReport.summary.disposed_qty).toBe(0.75);
    expect(finalReport.summary.disposed_value).toBe(63750);
  });

  it("blocks retroactive edits > 1 month (RETROACTIVE_PERIOD_EXCEEDED), enforces 1-time email token approval marking is_dirty=true, and runs EOD 22:00-23:59 snapshot job guaranteeing closing(D) == opening(D+1)", async () => {
    const svc = new BinhAnInventoryService();
    const refDate = "2026-12-30";
    const oldDate = "2026-11-15"; // > 1 month before 2026-12-30
    const dayD = "2026-12-28";
    const dayD1 = "2026-12-29";

    // Create a clean test SKU to verify exact WAC & closing(D) == opening(D+1)
    const sku = svc.createProduct(OWNER, {
      sku_code: "BA-EOD-01",
      width_cm: 280,
      name: "Vải Test EOD Snapshot",
      default_cost: 100000,
      on_hand_qty: 0,
    });

    // 1. Document older than 1 month MUST be hard-blocked with RETROACTIVE_PERIOD_EXCEEDED
    const oldInb = svc.createInboundReceipt(MANAGER, {
      doc_date: oldDate,
      items: [{ product_id: sku.id, qty: 10, unit_cost: 100000 }],
    });
    await svc.confirmInboundReceipt(oldInb.id, MANAGER);

    await expect(
      svc.createRetroactiveApprovalRequest(MANAGER, {
        entity_type: "INBOUND",
        entity_id: oldInb.id,
        action_type: "EDIT",
        new_values: { unit_cost: 110000 },
        reason: "Thử sửa chứng từ quá 1 tháng",
        reference_date: refDate,
      }),
    ).rejects.toMatchObject({ code: "RETROACTIVE_PERIOD_EXCEEDED" });

    // 2. Recent transactions on Day D (+50m @ 100k) and Day D+1 (-15m)
    const dayDInb = svc.createInboundReceipt(MANAGER, {
      doc_date: dayD,
      items: [{ product_id: sku.id, qty: 50, unit_cost: 100000 }],
    });
    await svc.confirmInboundReceipt(dayDInb.id, MANAGER);

    const dayD1Out = svc.createOutboundSlip(MANAGER, {
      doc_date: dayD1,
      receiver_name: "KH Test EOD",
      items: [{ product_id: sku.id, qty: 15 }],
    });
    await svc.confirmOutboundSlip(dayD1Out.id, MANAGER);

    // Run EOD snapshot job for Day D..Day D+1
    const firstRun = svc.runEodWacAndSnapshotJob(OWNER, { from_date: dayD, target_date: dayD1 });
    expect(firstRun.status).toBe("COMPLETED");
    expect(firstRun.schedule_window_tz).toContain("22:00-23:59");

    const snaps1 = svc.listDailySnapshots(OWNER, { from: dayD, to: dayD1, sku_q: "BA-EOD-01" });
    const snapD = snaps1.find((s) => s.snapshot_date === dayD)!;
    const snapD1 = snaps1.find((s) => s.snapshot_date === dayD1)!;
    expect(snapD.closing_qty).toBe(60); // 10 (oldDate) + 50 (dayD)
    expect(snapD1.opening_qty).toBe(snapD.closing_qty);
    expect(snapD1.opening_value).toBe(snapD.closing_value);
    expect(snapD1.closing_qty).toBe(45); // 60 - 15
    expect(snapD.is_dirty).toBe(false);
    expect(snapD1.is_dirty).toBe(false);

    // SALES must NOT see cost/value columns in daily snapshots
    const salesSnaps = svc.listDailySnapshots(SALES, { from: dayD, to: dayD1, sku_q: "BA-EOD-01" });
    expect(salesSnaps.length).toBe(2);
    expect("unit_cost" in salesSnaps[0]!).toBe(false);
    expect("closing_value" in salesSnaps[0]!).toBe(false);

    // 3. Submit valid <= 1-month retroactive EDIT request on Day D inbound (unit_cost 100k -> 120k, qty 50 -> 40)
    const retroCreated = await svc.createRetroactiveApprovalRequest(MANAGER, {
      entity_type: "INBOUND",
      entity_id: dayDInb.id,
      action_type: "EDIT",
      new_values: { qty: 40, unit_cost: 120000 },
      reason: "NCC điều chỉnh hóa đơn nhập ngày 28/12",
      approver_email: "owner@binhan.vn",
      reference_date: refDate,
    });
    expect(retroCreated.request.status).toBe("PENDING_APPROVAL");
    expect(retroCreated.email_dispatch.approval_url).toContain(`/approvals/retroactive?request_id=${retroCreated.request.id}`);

    // Wrong actor or invalid token blocked
    expect(() =>
      svc.reviewRetroactiveApprovalRequest(SALES, retroCreated.request.id, {
        decision: "APPROVE",
        token: retroCreated.one_time_token,
        reference_date: refDate,
      }),
    ).toThrow(/Thiếu quyền|FORBIDDEN/);

    expect(() =>
      svc.reviewRetroactiveApprovalRequest(OWNER, retroCreated.request.id, {
        decision: "APPROVE",
        token: "forged-token",
        reference_date: refDate,
      }),
    ).toThrow(/Token phê duyệt 1 lần không hợp lệ|APPROVAL_TOKEN_INVALID/);

    // Authenticated OWNER approves with valid 1-time token -> compensating entry + marks is_dirty=true + audit log
    const approved = svc.reviewRetroactiveApprovalRequest(OWNER, retroCreated.request.id, {
      decision: "APPROVE",
      token: retroCreated.one_time_token,
      reference_date: refDate,
    });
    expect(approved.request.status).toBe("APPROVED");
    expect(approved.dirty_from_date).toBe(dayD);
    expect(approved.compensating_document_no).toMatch(/^DC-/);

    const dirtySnaps = svc.listDailySnapshots(OWNER, { from: dayD, to: dayD1, sku_q: "BA-EOD-01" });
    expect(dirtySnaps.every((s) => s.is_dirty)).toBe(true);

    // 4. Re-running EOD job automatically picks up dirty date (dayD), clears is_dirty, recalculates WAC & keeps closing(D) == opening(D+1)
    const secondRun = svc.runEodWacAndSnapshotJob(OWNER, { target_date: dayD1 });
    expect(secondRun.start_date).toBe(dayD);
    expect(secondRun.end_date).toBe(dayD1);

    const snaps2 = svc.listDailySnapshots(OWNER, { from: dayD, to: dayD1, sku_q: "BA-EOD-01" });
    const snapD2 = snaps2.find((s) => s.snapshot_date === dayD)!;
    const snapD12 = snaps2.find((s) => s.snapshot_date === dayD1)!;
    expect(snapD2.is_dirty).toBe(false);
    expect(snapD12.is_dirty).toBe(false);
    expect(snapD2.closing_qty).toBe(50); // 10 + 50 + (-10 edit compensation)
    expect(snapD12.opening_qty).toBe(snapD2.closing_qty);
    expect(snapD12.opening_value).toBe(snapD2.closing_value);
    expect(snapD12.closing_qty).toBe(35); // 50 - 15
    expect(snapD2.unit_cost).toBeGreaterThan(100000);
    expect(svc.listJobRuns(OWNER).length).toBeGreaterThanOrEqual(2);
    expect(svc.getAuditLogs().some((a) => a.action_type === "RETROACTIVE_REQUEST_APPROVED")).toBe(true);
  });
});
