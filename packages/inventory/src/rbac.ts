import {
  InventoryError,
  type DocStatus,
  type NxtRow,
  type NxtRowFull,
  type NxtRowMasked,
  type OrderStatus,
  type PaymentStatus,
  type PermissionCode,
  type Product,
  type ProductMasterDto,
  type PublicProduct,
  type RoleKey,
} from "./types.js";
import { isWithinOneMonthRetroactiveWindow } from "./retroactive.js";

export interface RoleDefinition {
  key: RoleKey;
  labelVi: string;
  labelEn: string;
  description?: string | null;
  isSystem: boolean;
  userCount?: number;
}

export interface PermissionDefinition {
  code: PermissionCode;
  group: string;
  descVi: string;
  descEn: string;
  sensitive: boolean;
}

export const RBAC_ROLES: readonly RoleDefinition[] = [
  {
    key: "OWNER",
    labelVi: "Chủ doanh nghiệp",
    labelEn: "Owner",
    description: "Chủ doanh nghiệp — toàn quyền vận hành, báo cáo giá vốn và quản trị kho",
    isSystem: true,
  },
  {
    key: "ADMIN",
    labelVi: "Quản trị viên (Admin)",
    labelEn: "Admin",
    description: "Quản trị vận hành kho & nhân sự (đủ 26 quyền nghiệp vụ, tách biệt với sysadmin)",
    isSystem: true,
  },
  {
    key: "ACCOUNTANT",
    labelVi: "Kế toán",
    labelEn: "Accountant",
    description: "Kế toán — theo dõi giá vốn, báo cáo NXT, đối soát và xác nhận hoàn tiền",
    isSystem: true,
  },
  {
    key: "WAREHOUSE_MANAGER",
    labelVi: "Quản lý kho",
    labelEn: "Warehouse Manager",
    description: "Quản lý kho — duyệt nhập/xuất, quản lý SKU, khu chờ hủy và giá vốn",
    isSystem: true,
  },
  {
    key: "WAREHOUSE_STAFF",
    labelVi: "Nhân viên kho",
    labelEn: "Warehouse Staff",
    description: "Nhân viên kho — lập phiếu nhập/xuất và kiểm tra số lượng tồn (ẩn giá vốn)",
    isSystem: true,
  },
  {
    key: "SALES",
    labelVi: "Nhân viên bán hàng",
    labelEn: "Sales",
    description: "Nhân viên bán hàng — tạo đơn, xuất phiếu tạm tính và tra cứu tồn (ẩn giá vốn)",
    isSystem: true,
  },
] as const;

/**
 * Exact 26 Atomic Permissions per TechNotes Section 6 & WireFrame-BinhAn-v9.html.
 */
export const RBAC_PERMISSIONS: readonly PermissionDefinition[] = [
  { code: "orders.view", group: "Đơn hàng", descVi: "Xem danh sách, chi tiết, tìm kiếm đơn hàng", descEn: "View, inspect and search orders", sensitive: false },
  { code: "orders.create", group: "Đơn hàng", descVi: "Tạo đơn mới, sửa/xóa khi ở trạng thái Mới", descEn: "Create order, edit/delete while NEW", sensitive: false },
  { code: "orders.cancel_approve", group: "Đơn hàng", descVi: "Duyệt yêu cầu hủy đơn (đã qua Mới)", descEn: "Approve cancellation/edit after NEW", sensitive: true },
  { code: "orders.refund", group: "Đơn hàng", descVi: "Xác nhận hoàn tiền (quyền riêng)", descEn: "Confirm independent refund", sensitive: true },
  { code: "orders.slip_export", group: "Đơn hàng", descVi: "Xuất Phiếu tạm tính (Zalo / In)", descEn: "Export Provisional Slip (Zalo / Print)", sensitive: false },
  { code: "orders.data_export", group: "Đơn hàng", descVi: "Xuất toàn bộ danh sách đơn ra CSV", descEn: "Export orders list to CSV", sensitive: true },

  { code: "products.view", group: "Sản phẩm", descVi: "Xem & tìm kiếm danh mục SKU", descEn: "View & search SKU catalog", sensitive: false },
  { code: "products.create", group: "Sản phẩm", descVi: "Thêm mới sản phẩm", descEn: "Add new SKU product", sensitive: false },
  { code: "products.delete_unused", group: "Sản phẩm", descVi: "Xóa SP chưa phát sinh giao dịch", descEn: "Delete unused product", sensitive: true },
  { code: "products.manage_approve", group: "Sản phẩm", descVi: "Duyệt cập nhật / Ngừng KD SP đã có giao dịch", descEn: "Approve updates / archive transacted SKU", sensitive: true },

  { code: "inbound.view", group: "Phiếu nhập", descVi: "Xem & tìm kiếm phiếu nhập", descEn: "View & search inbound receipts", sensitive: false },
  { code: "inbound.create", group: "Phiếu nhập", descVi: "Tạo phiếu, sửa/xóa khi ở trạng thái Mới", descEn: "Create, edit/delete while NEW", sensitive: false },
  { code: "inbound.confirm", group: "Phiếu nhập", descVi: "Xác nhận nhập kho & chạy giá vốn", descEn: "Confirm inbound receipt & run WAC", sensitive: true },
  { code: "inbound.cancel_approve", group: "Phiếu nhập", descVi: "Duyệt hủy/sửa phiếu đã qua Mới", descEn: "Approve cancellation/edit after NEW", sensitive: true },
  { code: "inbound.slip_export", group: "Phiếu nhập", descVi: "In / Xuất ảnh Zalo phiếu nhập", descEn: "Print / Export Zalo image for inbound", sensitive: false },
  { code: "inbound.data_export", group: "Phiếu nhập", descVi: "Xuất danh sách phiếu nhập ra CSV", descEn: "Export inbound list to CSV", sensitive: true },

  { code: "outbound.view", group: "Phiếu xuất", descVi: "Xem & tìm kiếm phiếu xuất", descEn: "View & search outbound slips", sensitive: false },
  { code: "outbound.create", group: "Phiếu xuất", descVi: "Tạo phiếu, sửa/xóa khi ở trạng thái Mới", descEn: "Create, edit/delete while NEW", sensitive: false },
  { code: "outbound.confirm", group: "Phiếu xuất", descVi: "Xác nhận xuất kho (trừ tồn)", descEn: "Confirm outbound slip & deduct stock", sensitive: true },
  { code: "outbound.cancel_approve", group: "Phiếu xuất", descVi: "Duyệt hủy/sửa phiếu đã qua Mới", descEn: "Approve cancellation/edit after NEW", sensitive: true },
  { code: "outbound.slip_export", group: "Phiếu xuất", descVi: "In / Xuất ảnh Zalo phiếu xuất", descEn: "Print / Export Zalo image for outbound", sensitive: false },
  { code: "outbound.data_export", group: "Phiếu xuất", descVi: "Xuất danh sách phiếu xuất ra CSV", descEn: "Export outbound list to CSV", sensitive: true },

  { code: "nxt.view_qty", group: "NXT", descVi: "Xem số lượng (SL đầu/nhập/xuất/cuối)", descEn: "View NXT quantities", sensitive: false },
  { code: "nxt.view_cost", group: "NXT", descVi: "Xem Giá vốn & Giá trị tồn (nhạy cảm)", descEn: "View unit cost & valuation (sensitive)", sensitive: true },
  { code: "nxt.data_export", group: "NXT", descVi: "Xuất báo cáo NXT ra CSV", descEn: "Export NXT report to CSV", sensitive: true },

  { code: "users.manage", group: "Hệ thống", descVi: "Cấp tài khoản, tạm khóa & gán vai trò", descEn: "Manage staff, lock/unlock & assign roles", sensitive: true },
] as const;

export const DEFAULT_ROLE_PERMISSIONS: Record<string, readonly PermissionCode[]> = {
  OWNER: RBAC_PERMISSIONS.map((p) => p.code),
  ADMIN: RBAC_PERMISSIONS.map((p) => p.code),
  ACCOUNTANT: [
    "orders.view",
    "orders.refund",
    "orders.slip_export",
    "orders.data_export",
    "products.view",
    "inbound.view",
    "inbound.data_export",
    "outbound.view",
    "outbound.data_export",
    "nxt.view_qty",
    "nxt.view_cost",
    "nxt.data_export",
  ],
  WAREHOUSE_MANAGER: [
    "orders.view",
    "products.view",
    "products.create",
    "products.delete_unused",
    "products.manage_approve",
    "inbound.view",
    "inbound.create",
    "inbound.confirm",
    "inbound.cancel_approve",
    "inbound.slip_export",
    "inbound.data_export",
    "outbound.view",
    "outbound.create",
    "outbound.confirm",
    "outbound.cancel_approve",
    "outbound.slip_export",
    "outbound.data_export",
    "nxt.view_qty",
    "nxt.view_cost",
    "nxt.data_export",
  ],
  WAREHOUSE_STAFF: [
    "products.view",
    "inbound.view",
    "inbound.create",
    "inbound.slip_export",
    "outbound.view",
    "outbound.create",
    "outbound.slip_export",
    "nxt.view_qty",
  ],
  SALES: [
    "orders.view",
    "orders.create",
    "orders.slip_export",
    "products.view",
    "nxt.view_qty",
  ],
};

export function createDefaultRolePermMap(): Record<string, Set<PermissionCode>> {
  return {
    OWNER: new Set(DEFAULT_ROLE_PERMISSIONS.OWNER ?? []),
    ADMIN: new Set(DEFAULT_ROLE_PERMISSIONS.ADMIN ?? []),
    ACCOUNTANT: new Set(DEFAULT_ROLE_PERMISSIONS.ACCOUNTANT ?? []),
    WAREHOUSE_MANAGER: new Set(DEFAULT_ROLE_PERMISSIONS.WAREHOUSE_MANAGER ?? []),
    WAREHOUSE_STAFF: new Set(DEFAULT_ROLE_PERMISSIONS.WAREHOUSE_STAFF ?? []),
    SALES: new Set(DEFAULT_ROLE_PERMISSIONS.SALES ?? []),
  };
}

export function resolvePermissionsForRole(
  role: RoleKey,
  rolePermMap?: Record<string, Set<PermissionCode>>,
): Set<PermissionCode> {
  if (rolePermMap) {
    return new Set(rolePermMap[role] ?? []);
  }
  return new Set(DEFAULT_ROLE_PERMISSIONS[role] ?? []);
}

export function hasPermission(
  perms: ReadonlySet<PermissionCode> | readonly PermissionCode[],
  code: PermissionCode,
): boolean {
  if (perms instanceof Set) {
    return perms.has(code);
  }
  return (perms as readonly PermissionCode[]).includes(code);
}

/**
 * UT-RBAC-01: Cost Column Masking for NXT rows (enforces nxt.view_cost).
 * For SALES / WAREHOUSE_STAFF (or any actor lacking nxt.view_cost), strips
 * unit_cost, opening_val, inbound_val, outbound_val, closing_val completely from the payload.
 */
export function rlsCostColumnMasking(
  roleOrPerms: RoleKey | ReadonlySet<PermissionCode> | readonly PermissionCode[],
  rows: readonly NxtRowFull[],
  rolePermMap?: Record<RoleKey, Set<PermissionCode>>,
): NxtRow[] {
  const perms =
    typeof roleOrPerms === "string"
      ? resolvePermissionsForRole(roleOrPerms, rolePermMap)
      : roleOrPerms;

  const canViewCost = hasPermission(perms, "nxt.view_cost");
  if (canViewCost) {
    return rows.map((row) => ({ ...row }));
  }

  return rows.map((row): NxtRowMasked => ({
    product_id: row.product_id,
    sku_code: row.sku_code,
    width_cm: row.width_cm,
    product_name: row.product_name,
    color_hex: row.color_hex,
    pack_spec: row.pack_spec,
    unit: row.unit,
    opening_qty: row.opening_qty,
    inbound_qty: row.inbound_qty,
    outbound_qty: row.outbound_qty,
    closing_qty: row.closing_qty,
    ...(row.order_codes ? { order_codes: row.order_codes } : {}),
  }));
}

/**
 * Masks default_cost and avg_cost_price on Product catalog payloads when actor lacks nxt.view_cost.
 */
export function maskProductCostForRole(
  product: Product,
  perms: ReadonlySet<PermissionCode> | readonly PermissionCode[],
): PublicProduct {
  if (hasPermission(perms, "nxt.view_cost")) {
    return { ...product };
  }
  const { default_cost: _dc, avg_cost_price: _ac, ...publicPart } = product;
  return publicPart;
}

/**
 * FR-PROD: Strips Tem gốc (`raw_spec_label`) and Vị trí kho (`location_code`, `default_location_id`)
 * from Product Master Data DTOs returned to the Products API/UI.
 */
export function toProductMasterDto(product: PublicProduct): ProductMasterDto {
  const {
    raw_spec_label: _raw,
    location_code: _loc,
    default_location_id: _locId,
    ...master
  } = product;
  return master;
}

export interface GuardableDocument {
  kind: "order" | "inbound" | "outbound";
  status: DocStatus | OrderStatus;
}

/**
 * UT-RBAC-02: State Transition Guard.
 * Direct UPDATE / DELETE is permitted ONLY when status === 'NEW' (with corresponding *.create perm).
 * Once status !== 'NEW', direct UPDATE / DELETE is blocked unless actor holds the module's *_approve perm.
 */
export function stateTransitionGuard(
  doc: GuardableDocument,
  userPerms: ReadonlySet<PermissionCode> | readonly PermissionCode[],
  operation: "UPDATE" | "DELETE" | "CONFIRM" | "REFUND" = "UPDATE",
): { allowed: true } {
  const createPerm: PermissionCode =
    doc.kind === "order"
      ? "orders.create"
      : doc.kind === "inbound"
        ? "inbound.create"
        : "outbound.create";

  const approvePerm: PermissionCode =
    doc.kind === "order"
      ? "orders.cancel_approve"
      : doc.kind === "inbound"
        ? "inbound.cancel_approve"
        : "outbound.cancel_approve";

  if (operation === "CONFIRM") {
    const confirmPerm: PermissionCode =
      doc.kind === "inbound" ? "inbound.confirm" : "outbound.confirm";
    if (!hasPermission(userPerms, confirmPerm)) {
      throw new InventoryError(
        "FORBIDDEN_CONFIRM",
        `Thiếu quyền ${confirmPerm} để xác nhận chứng từ.`,
        403,
      );
    }
    return { allowed: true };
  }

  if (operation === "REFUND") {
    if (!hasPermission(userPerms, "orders.refund")) {
      throw new InventoryError(
        "FORBIDDEN_REFUND",
        "Thiếu quyền orders.refund để thực hiện hoàn tiền.",
        403,
      );
    }
    return { allowed: true };
  }

  if (doc.status === "NEW" || doc.status === "DRAFT") {
    if (!hasPermission(userPerms, createPerm) && !hasPermission(userPerms, approvePerm)) {
      throw new InventoryError(
        "FORBIDDEN_CREATE",
        `Thiếu quyền ${createPerm} để thao tác chứng từ ở trạng thái Nháp/Mới.`,
        403,
      );
    }
    return { allowed: true };
  }

  // Post-NEW state: direct UPDATE/DELETE requires explicit *_approve permission
  if (!hasPermission(userPerms, approvePerm)) {
    throw new InventoryError(
      "STATE_GUARD_VIOLATION",
      `Chứng từ ở trạng thái ${doc.status} (đã qua Mới) không thể ${operation} trực tiếp khi thiếu quyền ${approvePerm}.`,
      403,
    );
  }

  return { allowed: true };
}

/**
 * FR-GRN & FR-GIN lifecycle edit/delete guard across DRAFT/NEW, PENDING, CONFIRMED, CANCELLED:
 * - DRAFT / NEW: direct edit/delete allowed with *.create (or *.cancel_approve).
 * - PENDING: direct edit/delete requires *.cancel_approve (403 STATE_GUARD_VIOLATION otherwise).
 * - CONFIRMED:
 *     - If doc_date > 1 month ago -> 400 RETROACTIVE_PERIOD_EXCEEDED.
 *     - If doc_date <= 1 month -> 409 RETROACTIVE_APPROVAL_REQUIRED (must use retroactive approval + audit log).
 * - CANCELLED: read-only, blocks edit/delete completely (409 CANCELLED_DOC_IMMUTABLE).
 */
export function assertGrnGinMutationGuard(
  doc: {
    kind: "inbound" | "outbound";
    status: DocStatus;
    doc_date: string;
  },
  userPerms: ReadonlySet<PermissionCode> | readonly PermissionCode[],
  operation: "UPDATE" | "DELETE",
  referenceDateIso?: string,
): { allowed: true } {
  if (doc.status === "CANCELLED") {
    throw new InventoryError(
      "CANCELLED_DOC_IMMUTABLE",
      "Chứng từ đã hủy (CANCELLED) chỉ được phép xem chi tiết, không thể chỉnh sửa hoặc xóa.",
      409,
    );
  }

  if (doc.status === "CONFIRMED") {
    const windowCheck = isWithinOneMonthRetroactiveWindow(doc.doc_date, referenceDateIso);
    if (!windowCheck.allowed) {
      throw new InventoryError(
        "RETROACTIVE_PERIOD_EXCEEDED",
        `Không thể sửa/hủy chứng từ đã xác nhận quá 1 tháng (ngày chứng từ ${doc.doc_date} < mốc ${windowCheck.cutoffDate}).`,
        400,
      );
    }
    throw new InventoryError(
      "RETROACTIVE_APPROVAL_REQUIRED",
      "Chứng từ đã xác nhận (CONFIRMED) không thể sửa/xóa trực tiếp. Vui lòng gửi yêu cầu sửa/hủy hồi tố (<= 1 tháng) để phê duyệt và ghi audit log.",
      409,
    );
  }

  return stateTransitionGuard(
    { kind: doc.kind, status: doc.status },
    userPerms,
    operation,
  );
}

/**
 * TC-ORD-04: Refund eligibility check (UI + API + DB RPC parity).
 */
export function canRefundOrder(
  order: { order_status: OrderStatus; payment_status: PaymentStatus },
  perms: ReadonlySet<PermissionCode> | readonly PermissionCode[],
): boolean {
  if (!hasPermission(perms, "orders.refund")) {
    return false;
  }
  return (
    order.order_status === "CANCELLED" &&
    (order.payment_status === "PAID" || order.payment_status === "REFUND_PENDING")
  );
}
