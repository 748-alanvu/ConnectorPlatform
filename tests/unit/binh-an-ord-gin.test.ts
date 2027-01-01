import { describe, expect, it } from "vitest";
import {
  BinhAnInventoryService,
  InventoryError,
  type ActorContext,
} from "@connector-platform/inventory";

const OWNER: ActorContext = { userId: "u-01", role: "OWNER" };
const MANAGER: ActorContext = { userId: "u-03", role: "WAREHOUSE_MANAGER" };
const SALES: ActorContext = { userId: "u-05", role: "SALES" };

describe("FR-ORD-GIN (BRD Section 13.5) — Order Lifecycle, Outbound Sync, Cloning & Unified Filter", () => {
  it("1. Creates DRAFT/UNFULFILLED/UNPAID order, validates FLOOR_METER on confirm (409 on shortage + audited override), increments reserved_qty, idempotently auto-creates 1 DRAFT SALE outbound slip, and syncs DISPATCHED on outbound confirmation", async () => {
    const svc = new BinhAnInventoryService();

    // prod-ba01-3-320 in seed has on_hand_qty = 120.5, reserved_qty = 0 -> FLOOR_METER sellable = 120m
    const beforeProd = svc.getProductById(OWNER, "prod-ba01-3-320");
    expect(beforeProd.on_hand_qty).toBe(120.5);
    expect(beforeProd.reserved_qty).toBe(0);
    const outboundCountBefore = svc.listOutboundSlips(OWNER).length;

    // Step 1: Create Order -> strictly DRAFT / UNFULFILLED / UNPAID, zero reserved_qty change, zero outbound slip
    const draftOrder = svc.createOrderSnapshot(SALES, {
      customer_name: "Khách Test FR-ORD-GIN",
      customer_phone: "0908 111 222",
      delivery_address: "123 Cộng Hòa, Tân Bình, TP.HCM",
      items: [
        {
          product_id: "prod-ba01-3-320",
          qty: 120.5, // exceeds FLOOR_METER available (120m) by 0.5m!
          unit_price: 145000,
          note: "Cắt nguyên cây cho phòng khách",
        },
      ],
    });
    expect(draftOrder.order_status).toBe("DRAFT");
    expect(draftOrder.fulfillment_status).toBe("UNFULFILLED");
    expect(draftOrder.payment_status).toBe("UNPAID");
    expect(draftOrder.has_outbound).toBe(false);
    expect(draftOrder.linked_outbound_id).toBeNull();
    expect(draftOrder.items[0]?.note).toBe("Cắt nguyên cây cho phòng khách");

    expect(svc.getProductById(OWNER, "prod-ba01-3-320").reserved_qty).toBe(0);
    expect(svc.listOutboundSlips(OWNER)).toHaveLength(outboundCountBefore);

    // Step 2a: Confirming 120.5m when FLOOR_METER sellable is 120m MUST reject with 409 Conflict listing SKU shortage
    await expect(svc.confirmOrder(draftOrder.id, SALES)).rejects.toMatchObject({
      code: "INSUFFICIENT_STOCK",
      statusCode: 409,
    });

    // Sales without override permission cannot force overdraft
    await expect(
      svc.confirmOrder(draftOrder.id, SALES, {
        allow_overdraft: true,
        override_reason: "Khách cần gấp",
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN_OVERDRAFT",
      statusCode: 403,
    });

    // Owner with override permission MUST still provide mandatory reason
    await expect(
      svc.confirmOrder(draftOrder.id, OWNER, {
        allow_overdraft: true,
        override_reason: "",
      }),
    ).rejects.toMatchObject({
      code: "OVERRIDE_REASON_REQUIRED",
      statusCode: 400,
    });

    // Create a normal order within FLOOR_METER availability (30m <= 120m)
    const normalOrder = svc.createOrderSnapshot(SALES, {
      customer_name: "Nội thất Minh Anh",
      customer_phone: "0909 555 666",
      delivery_address: "Q.7, TP.HCM",
      items: [
        {
          product_id: "prod-ba01-3-320",
          qty: 30,
          unit_price: 145000,
          note: "Giao buổi sáng",
        },
      ],
    });

    // Step 2b: Confirm Order -> atomically CONFIRMED + reserved_qty += 30 + auto-create 1 DRAFT SALE outbound slip
    const firstConfirm = await svc.confirmOrder(normalOrder.id, SALES);
    expect(firstConfirm.idempotent_replay).toBe(false);
    expect(firstConfirm.order.order_status).toBe("CONFIRMED");
    expect(firstConfirm.order.fulfillment_status).toBe("UNFULFILLED");
    expect(firstConfirm.order.linked_outbound_id).toBe(firstConfirm.outbound_slip.id);
    expect(firstConfirm.order.linked_outbound_no).toBe(firstConfirm.outbound_slip.document_no);

    expect(firstConfirm.outbound_slip.doc_type).toBe("OUTBOUND");
    expect(firstConfirm.outbound_slip.outbound_reason).toBe("SALE");
    expect(firstConfirm.outbound_slip.doc_status).toBe("DRAFT");
    expect(firstConfirm.outbound_slip.source_order_id).toBe(normalOrder.id);
    expect(firstConfirm.outbound_slip.source_order_code).toBe(normalOrder.order_no);
    expect(firstConfirm.outbound_slip.items[0]?.qty).toBe(30);
    expect(firstConfirm.outbound_slip.items[0]?.note).toBe("Giao buổi sáng");

    expect(svc.getProductById(OWNER, "prod-ba01-3-320").reserved_qty).toBe(30);

    // Step 2c: Idempotent replay -> repeated confirmOrder NEVER double-reserves or creates a second slip
    const secondConfirm = await svc.confirmOrder(normalOrder.id, SALES);
    expect(secondConfirm.idempotent_replay).toBe(true);
    expect(secondConfirm.outbound_slip.id).toBe(firstConfirm.outbound_slip.id);
    expect(svc.getProductById(OWNER, "prod-ba01-3-320").reserved_qty).toBe(30);
    const linkedSlips = svc
      .listOutboundSlips(OWNER)
      .filter((d) => d.source_order_id === normalOrder.id && d.doc_status !== "CANCELLED");
    expect(linkedSlips).toHaveLength(1);

    // Step 2d: Override confirmation with mandatory reason records audit log
    const overrideRes = await svc.confirmOrder(draftOrder.id, OWNER, {
      allow_overdraft: true,
      override_reason: "Chủ DN duyệt giữ hàng, lô vải mới về kho chiều nay",
    });
    expect(overrideRes.order.order_status).toBe("CONFIRMED");
    expect(
      svc.listAuditLogs(OWNER).some(
        (a) =>
          a.action_type === "ORDER_CONFIRM_OVERDRAFT_APPROVED" &&
          a.entity_id === draftOrder.id &&
          a.reason?.includes("Chủ DN duyệt"),
      ),
    ).toBe(true);

    // Step 3: Warehouse confirms dispatch on normalOrder's outbound slip -> deducts on_hand_qty,
    // releases reserved_qty, and syncs linked Order fulfillment_status -> DISPATCHED
    const beforeDispatch = svc.getProductById(OWNER, "prod-ba01-3-320");
    const dispatchRes = await svc.confirmOutboundSlip(firstConfirm.outbound_slip.id, MANAGER);
    expect(dispatchRes.document.doc_status).toBe("CONFIRMED");

    const afterDispatchProd = svc.getProductById(OWNER, "prod-ba01-3-320");
    expect(afterDispatchProd.on_hand_qty).toBe(beforeDispatch.on_hand_qty - 30);
    expect(afterDispatchProd.reserved_qty).toBe(beforeDispatch.reserved_qty - 30);

    const syncedOrder = svc.getOrderById(OWNER, normalOrder.id);
    expect(syncedOrder.fulfillment_status).toBe("DISPATCHED");
  });

  it("2. Cancelling an UNFULFILLED confirmed order releases reserved_qty and transitions linked DRAFT outbound slip to CANCELLED", async () => {
    const svc = new BinhAnInventoryService();

    const prodBefore = svc.getProductById(OWNER, "prod-ba01-1-280");
    const order = svc.createOrderSnapshot(SALES, {
      customer_name: "Khách hủy trước xuất",
      customer_phone: "0911 222 333",
      items: [{ product_id: "prod-ba01-1-280", qty: 25, unit_price: 115000 }],
    });

    const confirmed = await svc.confirmOrder(order.id, SALES);
    expect(svc.getProductById(OWNER, "prod-ba01-1-280").reserved_qty).toBe(prodBefore.reserved_qty + 25);
    expect(confirmed.outbound_slip.doc_status).toBe("DRAFT");

    // Pre-dispatch cancel -> releases reserved_qty & cancels linked DRAFT outbound slip atomically
    const cancelled = await svc.cancelOrder(order.id, OWNER, {
      reason: "Khách đổi mẫu vải trước khi cắt",
    });
    expect(cancelled.idempotent_replay).toBe(false);
    expect(cancelled.released_reserved).toBe(true);
    expect(cancelled.order.order_status).toBe("CANCELLED");
    expect(cancelled.cancelled_outbound_slip?.id).toBe(confirmed.outbound_slip.id);
    expect(cancelled.cancelled_outbound_slip?.doc_status).toBe("CANCELLED");
    expect(svc.getProductById(OWNER, "prod-ba01-1-280").reserved_qty).toBe(prodBefore.reserved_qty);

    // Confirming a cancelled outbound slip must be blocked
    await expect(
      svc.confirmOutboundSlip(confirmed.outbound_slip.id, MANAGER),
    ).rejects.toBeInstanceOf(InventoryError);

    // Cancelling an already DISPATCHED order must be rejected with 409 ORDER_ALREADY_DISPATCHED
    const order2 = svc.createOrderSnapshot(SALES, {
      customer_name: "Khách đã xuất kho",
      customer_phone: "0911 444 555",
      items: [{ product_id: "prod-ba01-1-280", qty: 10, unit_price: 115000 }],
    });
    const conf2 = await svc.confirmOrder(order2.id, SALES);
    await svc.confirmOutboundSlip(conf2.outbound_slip.id, MANAGER);
    await expect(svc.cancelOrder(order2.id, OWNER, { reason: "Hủy muộn" })).rejects.toMatchObject({
      code: "ORDER_ALREADY_DISPATCHED",
      statusCode: 409,
    });
  });

  it("3. Order cloning copies customer, items, qty & notes, resets status/code/date/links, leaves reserved_qty untouched, and returns live available_qty", async () => {
    const svc = new BinhAnInventoryService();

    // Seeded ord-2026-002 is SHIPPING / SHIPPING / PAID with has_outbound = true
    const source = svc.getOrderById(OWNER, "ord-2026-002");
    expect(source.order_status).toBe("SHIPPING");
    expect(source.payment_status).toBe("PAID");

    // Also create a confirmed order with custom item notes to verify note cloning
    const notedOrder = svc.createOrderSnapshot(SALES, {
      customer_name: "Khách hàng Thân Thiết",
      customer_phone: "0903 777 888",
      customer_email: "vip@example.com",
      delivery_address: "99 Hai Bà Trưng, Q.1, TP.HCM",
      items: [
        {
          product_id: "prod-ba02-12-320",
          qty: 12,
          unit_price: 175000,
          note: "Chừa biên 5cm may định hình",
        },
      ],
    });
    await svc.confirmOrder(notedOrder.id, SALES);
    const reservedBeforeClone = svc.getProductById(OWNER, "prod-ba02-12-320").reserved_qty;

    const clonedRes = svc.cloneOrder(SALES, notedOrder.id);
    const cloned = clonedRes.order;

    // Preserved fields
    expect(cloned.customer_name).toBe("Khách hàng Thân Thiết");
    expect(cloned.customer_phone).toBe("0903 777 888");
    expect(cloned.customer_email).toBe("vip@example.com");
    expect(cloned.delivery_address).toBe("99 Hai Bà Trưng, Q.1, TP.HCM");
    expect(cloned.items).toHaveLength(1);
    expect(cloned.items[0]?.sku_code).toBe("BA02-12");
    expect(cloned.items[0]?.qty).toBe(12);
    expect(cloned.items[0]?.unit_price).toBe(175000);
    expect(cloned.items[0]?.note).toBe("Chừa biên 5cm may định hình");

    // Strictly reset fields
    expect(cloned.id).not.toBe(notedOrder.id);
    expect(cloned.order_no).not.toBe(notedOrder.order_no);
    expect(cloned.order_status).toBe("DRAFT");
    expect(cloned.fulfillment_status).toBe("UNFULFILLED");
    expect(cloned.payment_status).toBe("UNPAID");
    expect(cloned.delivery_date).toBeNull();
    expect(cloned.payment_date).toBeNull();
    expect(cloned.has_outbound).toBe(false);
    expect(cloned.linked_outbound_id).toBeNull();
    expect(cloned.linked_outbound_no).toBeNull();

    // No reservation change on clone
    expect(svc.getProductById(OWNER, "prod-ba02-12-320").reserved_qty).toBe(reservedBeforeClone);

    // Live real-time available_qty returned for review
    expect(clonedRes.line_availability).toHaveLength(1);
    const lineAvail = clonedRes.line_availability[0]!;
    expect(lineAvail.product_id).toBe("prod-ba02-12-320");
    expect(lineAvail.available_qty).toBe(
      svc.getProductById(OWNER, "prod-ba02-12-320").on_hand_qty - reservedBeforeClone,
    );

    // Cloning a PAID / SHIPPING historical order also resets payment & fulfillment strictly
    const clonedPaid = svc.cloneOrder(SALES, source.id);
    expect(clonedPaid.order.order_status).toBe("DRAFT");
    expect(clonedPaid.order.fulfillment_status).toBe("UNFULFILLED");
    expect(clonedPaid.order.payment_status).toBe("UNPAID");
    expect(clonedPaid.order.has_outbound).toBe(false);
    expect(clonedPaid.order.linked_outbound_id).toBeNull();
    expect(clonedPaid.order.customer_name).toBe(source.customer_name);
    expect(clonedPaid.order.items.map((i) => i.sku_code)).toEqual(source.items.map((i) => i.sku_code));
  });

  it("4. Unified outbound list filters accurately by reason combined with search, status, and date range", async () => {
    const svc = new BinhAnInventoryService();

    // Create slips across different reasons
    const sampleSlip = svc.createOutboundSlip(MANAGER, {
      doc_date: "2026-12-28",
      outbound_reason: "SAMPLE",
      receiver_name: "Showroom Quận 2",
      items: [{ product_id: "prod-ba01-1-280", qty: 3 }],
    });
    const returnSupSlip = svc.createOutboundSlip(MANAGER, {
      doc_date: "2026-12-28",
      outbound_reason: "RETURN_SUPPLIER",
      receiver_name: "Nhà máy Dệt Minh Khai",
      items: [{ product_id: "prod-ba02-12-320", qty: 10 }],
    });
    const disposalSlip = svc.createOutboundSlip(MANAGER, {
      doc_date: "2026-12-29",
      outbound_reason: "DISPOSAL",
      is_disposal: true,
      receiver_name: "Hội đồng hủy",
      items: [{ product_id: "prod-ba01-3-320", qty: 0.5 }],
    });

    // Filter by reason = SAMPLE
    const sampleOnly = svc.listOutboundSlips(OWNER, { reason: "SAMPLE" });
    expect(sampleOnly.length).toBeGreaterThanOrEqual(2);
    expect(sampleOnly.every((d) => d.outbound_reason === "SAMPLE")).toBe(true);
    expect(sampleOnly.map((d) => d.id)).toContain(sampleSlip.id);

    // Filter by reason = RETURN_SUPPLIER
    const returnSupOnly = svc.listOutboundSlips(OWNER, { reason: "RETURN_SUPPLIER" });
    expect(returnSupOnly).toHaveLength(1);
    expect(returnSupOnly[0]?.id).toBe(returnSupSlip.id);

    // Filter by reason = DISPOSAL
    const disposalOnly = svc.listOutboundSlips(OWNER, { reason: "DISPOSAL" });
    expect(disposalOnly).toHaveLength(1);
    expect(disposalOnly[0]?.id).toBe(disposalSlip.id);

    // Combined filter: reason + status + search + date range
    const combined = svc.listOutboundSlips(OWNER, {
      reason: "SAMPLE",
      status: "NEW",
      q: "Quận 2",
      from: "2026-12-28",
      to: "2026-12-28",
    });
    expect(combined).toHaveLength(1);
    expect(combined[0]?.id).toBe(sampleSlip.id);

    // Unfiltered returns unified list containing all reasons
    const allReasons = new Set(svc.listOutboundSlips(OWNER).map((d) => d.outbound_reason));
    expect(allReasons.has("SALE")).toBe(true);
    expect(allReasons.has("SAMPLE")).toBe(true);
    expect(allReasons.has("RETURN_SUPPLIER")).toBe(true);
    expect(allReasons.has("DISPOSAL")).toBe(true);
  });
});
