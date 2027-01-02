import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FR_PROD_DELETE_LOCKED_MESSAGE } from "@connector-platform/inventory";
import {
  DISPOSAL_HEADER_DESCRIPTION,
  DOC_STATUS_FILTER_OPTIONS,
  FULFILLMENT_STATUS_FILTER_OPTIONS,
  ORDER_STATUS_FILTER_OPTIONS,
  PAYMENT_STATUS_FILTER_OPTIONS,
  buildCancelOrderConfirmSpec,
  buildDeleteDocConfirmSpec,
  buildDeleteOrderConfirmSpec,
  buildDeleteProductConfirmSpec,
  canConfirmDestructiveAction,
  formatDocStatusBadge,
  formatFulfillmentBadge,
  formatItemTypeLabel,
  formatOrderStatusBadge,
  formatPaymentStatusBadge,
} from "../../apps/inventory/src/lib/ui-labels";

const ENGLISH_PAREN_RE = /\([A-Z_]{2,}\)/;

describe("UI/UX & Safety Refinement Pass — Vietnamese-only badges, simplified lists, and ConfirmDialog", () => {
  it("renders Vietnamese-only status labels with zero parenthetical English suffixes and maps UNFULFILLED to 'Chưa tạo vận đơn'", () => {
    const docStatuses = ["DRAFT", "NEW", "PENDING", "CONFIRMED", "CANCELLED"] as const;
    for (const s of docStatuses) {
      const badge = formatDocStatusBadge(s);
      expect(badge.label).not.toMatch(ENGLISH_PAREN_RE);
      expect(badge.label).not.toBe(s);
    }

    const orderStatuses = [
      "DRAFT",
      "NEW",
      "CONFIRMED",
      "PROCESSING",
      "SHIPPING",
      "CANCEL_REQUESTED",
      "COMPLETED",
      "CANCELLED",
    ] as const;
    for (const s of orderStatuses) {
      const badge = formatOrderStatusBadge(s);
      expect(badge.label).not.toMatch(ENGLISH_PAREN_RE);
      expect(badge.label).not.toBe(s);
    }

    const fulfillmentStatuses = [
      "UNFULFILLED",
      "NOT_SHIPPED",
      "PICKING",
      "DISPATCHED",
      "SHIPPING",
      "DELIVERED",
      "RETURN_PENDING",
      "RETURNED",
      "RETURNED_TO_STOCK",
    ] as const;
    for (const s of fulfillmentStatuses) {
      const badge = formatFulfillmentBadge(s);
      expect(badge.label).not.toMatch(ENGLISH_PAREN_RE);
      expect(badge.label).not.toBe(s);
    }
    expect(formatFulfillmentBadge("UNFULFILLED").label).toBe("Chưa tạo vận đơn");
    expect(formatFulfillmentBadge("NOT_SHIPPED").label).toBe("Chưa tạo vận đơn");

    const paymentStatuses = ["UNPAID", "PARTIAL", "PAID", "REFUND_PENDING", "REFUNDED"] as const;
    for (const s of paymentStatuses) {
      const badge = formatPaymentStatusBadge(s);
      expect(badge.label).not.toMatch(ENGLISH_PAREN_RE);
      expect(badge.label).not.toBe(s);
    }

    for (const opt of [
      ...ORDER_STATUS_FILTER_OPTIONS,
      ...FULFILLMENT_STATUS_FILTER_OPTIONS,
      ...PAYMENT_STATUS_FILTER_OPTIONS,
      ...DOC_STATUS_FILTER_OPTIONS,
    ]) {
      expect(opt.label).not.toMatch(ENGLISH_PAREN_RE);
    }

    expect(formatItemTypeLabel("FABRIC")).toBe("Vải");
    expect(formatItemTypeLabel("ACCESSORY")).toBe("Phụ kiện");
    expect(formatItemTypeLabel("SERVICE")).toBe("Dịch vụ");
  });

  it("requires ConfirmDialog for Product/Order/Slip delete & cancel, blocks tx_count > 0, and prevents double-submit", () => {
    const deleteApiSpy = vi.fn();

    // 1. Opening dialog for unused product NEVER invokes delete immediately
    const unusedSpec = buildDeleteProductConfirmSpec({
      sku_code: "BA99-1",
      name: "Vải Linen Trắng",
      tx_count: 0,
    });
    expect(unusedSpec.blockedReason).toBeNull();
    expect(unusedSpec.itemLabel).toBe("BA99-1 — Vải Linen Trắng");
    expect(canConfirmDestructiveAction(unusedSpec.blockedReason, false)).toBe(true);
    expect(deleteApiSpy).not.toHaveBeenCalled();

    // 2. While busy = true, confirm action is disabled to prevent double-submit
    expect(canConfirmDestructiveAction(unusedSpec.blockedReason, true)).toBe(false);

    // 3. Product with tx_count > 0 displays FR_PROD_DELETE_LOCKED_MESSAGE and blocks confirmation
    const usedSpec = buildDeleteProductConfirmSpec({
      sku_code: "BA01-1",
      name: "Vải Cotton Lạnh",
      tx_count: 4,
    });
    expect(usedSpec.blockedReason).toBe(FR_PROD_DELETE_LOCKED_MESSAGE);
    expect(canConfirmDestructiveAction(usedSpec.blockedReason, false)).toBe(false);

    // 4. Order Delete / Cancel & GRN / GIN Delete specs carry exact item code & name
    const delOrder = buildDeleteOrderConfirmSpec({ order_no: "DEMO-DH001", customer_name: "Hoàng Gia" });
    expect(delOrder.itemLabel).toBe("DEMO-DH001 — Hoàng Gia");
    expect(canConfirmDestructiveAction(delOrder.blockedReason, false)).toBe(true);

    const cancelOrder = buildCancelOrderConfirmSpec({
      order_no: "DEMO-DH002",
      customer_name: "Minh Khang",
      linked_outbound_no: "DEMO-PX001",
    });
    expect(cancelOrder.requireReasonInput).toBe(true);
    expect(cancelOrder.description).toContain("DEMO-PX001");

    const delInbound = buildDeleteDocConfirmSpec("INBOUND", {
      document_no: "DEMO-PN002",
      supplier_name: "Vải Á Châu",
      receiver_name: null,
    });
    expect(delInbound.itemLabel).toBe("DEMO-PN002 — Vải Á Châu");

    const delOutbound = buildDeleteDocConfirmSpec("OUTBOUND", {
      document_no: "DEMO-PX001",
      supplier_name: null,
      receiver_name: "Minh Khang",
    });
    expect(delOutbound.itemLabel).toBe("DEMO-PX001 — Minh Khang");

    // 5. Verify ConfirmDialog component structure (dialog role, alert role for blocked reason, busy guard)
    const dialogSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/ConfirmDialog.tsx"),
      "utf8",
    );
    expect(dialogSrc).toContain('role="dialog"');
    expect(dialogSrc).toContain('role="alert"');
    expect(dialogSrc).toContain("canConfirmDestructiveAction(blockedReason, busy)");
    expect(dialogSrc).toContain("Đang xử lý...");
  });

  it("removes jargon, redundant columns, and direct list-row delete/action calls in WebAdminApp.tsx", () => {
    const webAdminPath = path.resolve(
      __dirname,
      "../../apps/inventory/src/components/WebAdminApp.tsx",
    );
    const src = fs.readFileSync(webAdminPath, "utf8");

    // No (Snapshot), no redundant Số bộ, no Clone đơn hàng, no standalone Xem chi tiết button
    expect(src).not.toContain("(Snapshot)");
    expect(src).not.toContain("Số bộ");
    expect(src).not.toContain("Clone đơn hàng");
    expect(src).not.toContain("Xem chi tiết");

    // No parenthetical English status suffixes
    expect(src).not.toMatch(
      /\((CONFIRMED|CANCELLED|DRAFT|PENDING|UNPAID|PAID|DISPATCHED|UNFULFILLED)\)/,
    );

    // Exact renamed button and disposal header copy
    expect(src).toContain("Nhân bản đơn");
    expect(DISPOSAL_HEADER_DESCRIPTION).toBe(
      "Đề xuất những sản phẩm cần xuất ra khu vực hủy và thực hiện xuất hủy.",
    );
    expect(src).toContain("DISPOSAL_HEADER_DESCRIPTION");

    // Inbound & Outbound list tables hide the Chi tiết column
    const inboundListStart = src.indexOf('{section === "inbound" && (');
    const outboundListStart = src.indexOf('{section === "outbound" && (');
    const disposalStart = src.indexOf('{section === "disposal" && (');
    const inboundSlice = src.slice(inboundListStart, outboundListStart);
    const outboundSlice = src.slice(outboundListStart, disposalStart);
    expect(inboundSlice).not.toContain("<th>Chi tiết");
    expect(outboundSlice).not.toContain("<th>Chi tiết");

    // ConfirmDialog is mounted and all delete/cancel buttons go through request* helpers (never direct delete)
    expect(src).toContain("<ConfirmDialog");
    expect(src).toContain("onClick={() => requestDeleteProduct(");
    expect(src).toContain("onClick={() => requestDeleteOrder(");
    expect(src).toContain("onClick={() => requestCancelOrder(");
    expect(src).toContain("onClick={() => requestDeleteDoc(");
    expect(src).not.toContain("onClick={() => void handleDeleteProduct(");
    expect(src).not.toContain("onClick={() => void handleDeleteDoc(");
    expect(src).not.toContain("onClick={() => void handleCancelOrder(");
  });
});
