import type {
  InventoryDocumentRecord,
  ItemType,
  OrderRecord,
  OutboundReason,
  ProductMasterDto,
} from "@connector-platform/inventory";
import { FR_PROD_DELETE_LOCKED_MESSAGE } from "./client-menu";

export interface StatusBadgeSpec {
  label: string;
  cls: string;
}

export const DISPOSAL_HEADER_DESCRIPTION =
  "Đề xuất những sản phẩm cần xuất ra khu vực hủy và thực hiện xuất hủy.";

export const OUTBOUND_REASON_OPTIONS: ReadonlyArray<{ value: OutboundReason; label: string }> = [
  { value: "SALE", label: "Xuất bán" },
  { value: "SAMPLE", label: "Cắt mẫu" },
  { value: "PRODUCTION", label: "Xuất may rèm" },
  { value: "RETURN_SUPPLIER", label: "Trả NCC" },
  { value: "DISPOSAL", label: "Xuất hủy" },
];

export const ORDER_STATUS_FILTER_OPTIONS: ReadonlyArray<{
  value: OrderRecord["order_status"];
  label: string;
}> = [
  { value: "DRAFT", label: "Nháp" },
  { value: "NEW", label: "Mới" },
  { value: "CONFIRMED", label: "Đã xác nhận" },
  { value: "PROCESSING", label: "Đang xử lý" },
  { value: "SHIPPING", label: "Đang giao" },
  { value: "COMPLETED", label: "Hoàn thành" },
  { value: "CANCELLED", label: "Đã hủy" },
];

export const FULFILLMENT_STATUS_FILTER_OPTIONS: ReadonlyArray<{
  value: OrderRecord["fulfillment_status"];
  label: string;
}> = [
  { value: "UNFULFILLED", label: "Chưa tạo vận đơn" },
  { value: "PICKING", label: "Đang lấy hàng" },
  { value: "DISPATCHED", label: "Đã xuất kho" },
  { value: "SHIPPING", label: "Đang giao hàng" },
  { value: "DELIVERED", label: "Đã giao" },
  { value: "RETURNED", label: "Đã hoàn hàng" },
];

export const PAYMENT_STATUS_FILTER_OPTIONS: ReadonlyArray<{
  value: OrderRecord["payment_status"];
  label: string;
}> = [
  { value: "UNPAID", label: "Chưa thanh toán" },
  { value: "PARTIAL", label: "Thanh toán một phần" },
  { value: "PAID", label: "Đã thanh toán" },
  { value: "REFUND_PENDING", label: "Chờ hoàn tiền" },
  { value: "REFUNDED", label: "Đã hoàn tiền" },
];

export const DOC_STATUS_FILTER_OPTIONS: ReadonlyArray<{
  value: InventoryDocumentRecord["doc_status"];
  label: string;
}> = [
  { value: "DRAFT", label: "Nháp" },
  { value: "NEW", label: "Mới" },
  { value: "PENDING", label: "Chờ duyệt" },
  { value: "CONFIRMED", label: "Đã xác nhận" },
  { value: "CANCELLED", label: "Đã hủy" },
];

export function formatDocStatusBadge(
  status: InventoryDocumentRecord["doc_status"],
): StatusBadgeSpec {
  if (status === "CONFIRMED") return { label: "Đã xác nhận", cls: "badge-emerald" };
  if (status === "PENDING") return { label: "Chờ duyệt", cls: "badge-amber" };
  if (status === "CANCELLED") return { label: "Đã hủy", cls: "badge-rose" };
  if (status === "NEW") return { label: "Mới", cls: "badge-sky" };
  return { label: "Nháp", cls: "badge-sky" };
}

export function formatOutboundReasonBadge(
  reason: OutboundReason | null | undefined,
  isDisposal?: boolean,
): StatusBadgeSpec {
  if (isDisposal || reason === "DISPOSAL") return { label: "Xuất hủy", cls: "badge-rose" };
  if (reason === "SAMPLE") return { label: "Cắt mẫu", cls: "badge-amber" };
  if (reason === "PRODUCTION") return { label: "Xuất may rèm", cls: "badge-teal" };
  if (reason === "RETURN_SUPPLIER") return { label: "Trả NCC", cls: "badge-gold" };
  return { label: "Xuất bán", cls: "badge-sky" };
}

export function formatOrderStatusBadge(
  status: OrderRecord["order_status"],
): StatusBadgeSpec {
  if (status === "DRAFT") return { label: "Nháp", cls: "badge-sky" };
  if (status === "NEW") return { label: "Mới", cls: "badge-sky" };
  if (status === "CONFIRMED") return { label: "Đã xác nhận", cls: "badge-teal" };
  if (status === "PROCESSING") return { label: "Đang xử lý", cls: "badge-sky" };
  if (status === "SHIPPING") return { label: "Đang giao", cls: "badge-teal" };
  if (status === "CANCEL_REQUESTED") return { label: "Yêu cầu hủy", cls: "badge-amber" };
  if (status === "COMPLETED") return { label: "Hoàn thành", cls: "badge-emerald" };
  if (status === "CANCELLED") return { label: "Đã hủy", cls: "badge-rose" };
  return { label: "Đang cập nhật", cls: "badge-amber" };
}

export function formatFulfillmentBadge(
  status: OrderRecord["fulfillment_status"],
): StatusBadgeSpec {
  if (status === "UNFULFILLED" || status === "NOT_SHIPPED") {
    return { label: "Chưa tạo vận đơn", cls: "badge-amber" };
  }
  if (status === "PICKING") return { label: "Đang lấy hàng", cls: "badge-sky" };
  if (status === "DISPATCHED") return { label: "Đã xuất kho", cls: "badge-emerald" };
  if (status === "SHIPPING") return { label: "Đang giao hàng", cls: "badge-teal" };
  if (status === "DELIVERED") return { label: "Đã giao", cls: "badge-emerald" };
  if (status === "RETURN_PENDING") return { label: "Chờ hoàn hàng", cls: "badge-amber" };
  if (status === "RETURNED") return { label: "Đã hoàn hàng", cls: "badge-rose" };
  if (status === "RETURNED_TO_STOCK") return { label: "Đã nhập lại kho", cls: "badge-teal" };
  return { label: "Chưa tạo vận đơn", cls: "badge-amber" };
}

export function formatPaymentStatusBadge(
  status: OrderRecord["payment_status"],
): StatusBadgeSpec {
  if (status === "PAID") return { label: "Đã thanh toán", cls: "badge-emerald" };
  if (status === "PARTIAL") return { label: "Thanh toán một phần", cls: "badge-amber" };
  if (status === "REFUND_PENDING") return { label: "Chờ hoàn tiền", cls: "badge-amber" };
  if (status === "REFUNDED") return { label: "Đã hoàn tiền", cls: "badge-teal" };
  return { label: "Chưa thanh toán", cls: "badge-rose" };
}

export function formatItemTypeLabel(itemType: ItemType | string): string {
  if (itemType === "FABRIC") return "Vải";
  if (itemType === "ACCESSORY") return "Phụ kiện";
  if (itemType === "SERVICE") return "Dịch vụ";
  return String(itemType);
}

export interface DestructiveConfirmSpec {
  kind: "DELETE_PRODUCT" | "DELETE_ORDER" | "CANCEL_ORDER" | "DELETE_INBOUND" | "DELETE_OUTBOUND";
  title: string;
  itemLabel: string;
  description: string;
  confirmLabel: string;
  blockedReason: string | null;
  requireReasonInput?: boolean;
  defaultReason?: string;
}

export function buildDeleteProductConfirmSpec(prod: Pick<ProductMasterDto, "sku_code" | "name" | "tx_count">): DestructiveConfirmSpec {
  const hasTx = (prod.tx_count ?? 0) > 0;
  return {
    kind: "DELETE_PRODUCT",
    title: "Xác nhận xóa sản phẩm",
    itemLabel: `${prod.sku_code} — ${prod.name}`,
    description:
      "Thao tác xóa sản phẩm sẽ gỡ bỏ hoàn toàn mã hàng khỏi danh mục và không thể hoàn tác.",
    confirmLabel: "Xác nhận xóa sản phẩm",
    blockedReason: hasTx ? FR_PROD_DELETE_LOCKED_MESSAGE : null,
  };
}

export function buildDeleteOrderConfirmSpec(order: Pick<OrderRecord, "order_no" | "customer_name">): DestructiveConfirmSpec {
  return {
    kind: "DELETE_ORDER",
    title: "Xác nhận xóa đơn hàng",
    itemLabel: `${order.order_no} — ${order.customer_name}`,
    description:
      "Đơn hàng nháp này sẽ bị xóa vĩnh viễn khỏi hệ thống và không thể khôi phục.",
    confirmLabel: "Xác nhận xóa đơn",
    blockedReason: null,
  };
}

export function buildCancelOrderConfirmSpec(
  order: Pick<OrderRecord, "order_no" | "customer_name" | "linked_outbound_no">,
): DestructiveConfirmSpec {
  const outboundNote = order.linked_outbound_no
    ? ` Phiếu xuất liên kết (${order.linked_outbound_no}) sẽ tự động chuyển sang trạng thái Đã hủy và tồn tạm giữ sẽ được giải phóng.`
    : " Nếu đơn đã giữ tồn, tồn tạm giữ sẽ được giải phóng tự động.";
  return {
    kind: "CANCEL_ORDER",
    title: "Xác nhận hủy đơn hàng",
    itemLabel: `${order.order_no} — ${order.customer_name}`,
    description: `Bạn có chắc chắn muốn hủy đơn hàng này trước khi xuất kho?${outboundNote}`,
    confirmLabel: "Xác nhận hủy đơn",
    blockedReason: null,
    requireReasonInput: true,
    defaultReason: "Khách yêu cầu hủy đơn",
  };
}

export function canConfirmDestructiveAction(
  blockedReason: string | null | undefined,
  busy: boolean,
): boolean {
  return !busy && !blockedReason;
}

export function buildDeleteDocConfirmSpec(
  kind: "INBOUND" | "OUTBOUND",
  doc: Pick<InventoryDocumentRecord, "document_no" | "supplier_name" | "receiver_name">,
): DestructiveConfirmSpec {
  const isInbound = kind === "INBOUND";
  const party = isInbound ? doc.supplier_name : doc.receiver_name;
  return {
    kind: isInbound ? "DELETE_INBOUND" : "DELETE_OUTBOUND",
    title: isInbound ? "Xác nhận xóa phiếu nhập kho" : "Xác nhận xóa phiếu xuất kho",
    itemLabel: party ? `${doc.document_no} — ${party}` : doc.document_no,
    description:
      "Phiếu này sẽ bị xóa vĩnh viễn khỏi danh sách chứng từ và không thể hoàn tác.",
    confirmLabel: isInbound ? "Xác nhận xóa phiếu nhập" : "Xác nhận xóa phiếu xuất",
    blockedReason: null,
  };
}
