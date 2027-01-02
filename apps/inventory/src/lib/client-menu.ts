import type {
  MenuKey,
  MenuVisibilityMap,
  PermissionCode,
} from "@connector-platform/inventory";

export const FR_PROD_EDIT_LOCKED_MESSAGE =
  "Không thể thay đổi ĐVT, quy cách hoặc hệ số vì sản phẩm đã phát sinh giao dịch.";

export const FR_PROD_DELETE_LOCKED_MESSAGE =
  "Không thể xóa sản phẩm đã phát sinh giao dịch nhập/xuất/tồn để đảm bảo tính chính xác của báo cáo. Vui lòng chuyển sang trạng thái Ngừng kinh doanh.";

export interface ClientMenuDefinition {
  key: MenuKey;
  labelVi: string;
  labelEn: string;
  requiredPermissions: PermissionCode[];
  locked: boolean;
}

export const CLIENT_MENU_DEFINITIONS: readonly ClientMenuDefinition[] = [
  {
    key: "nxt",
    labelVi: "Nhập – Xuất – Tồn",
    labelEn: "In – Out – Balance",
    requiredPermissions: ["nxt.view_qty"],
    locked: false,
  },
  {
    key: "available_stock",
    labelVi: "Tồn khả dụng",
    labelEn: "Available Stock",
    requiredPermissions: ["products.view", "nxt.view_qty"],
    locked: false,
  },
  {
    key: "orders",
    labelVi: "Đơn hàng",
    labelEn: "Orders",
    requiredPermissions: ["orders.view"],
    locked: false,
  },
  {
    key: "products",
    labelVi: "Sản phẩm",
    labelEn: "Products",
    requiredPermissions: ["products.view"],
    locked: false,
  },
  {
    key: "inbound",
    labelVi: "Phiếu nhập hàng",
    labelEn: "Inbound Receipts",
    requiredPermissions: ["inbound.view"],
    locked: false,
  },
  {
    key: "outbound",
    labelVi: "Phiếu xuất hàng",
    labelEn: "Outbound Slips",
    requiredPermissions: ["outbound.view"],
    locked: false,
  },
  {
    key: "disposal",
    labelVi: "Khu chờ hủy & Xuất hủy",
    labelEn: "Disposal & Odd-Lots",
    requiredPermissions: ["outbound.view", "products.view"],
    locked: false,
  },
  {
    key: "notifications",
    labelVi: "Thông báo",
    labelEn: "Notifications",
    requiredPermissions: [
      "orders.view",
      "products.view",
      "inbound.view",
      "outbound.view",
      "nxt.view_qty",
      "users.manage",
    ],
    locked: false,
  },
  {
    key: "eod",
    labelVi: "Hồi tố & Chốt sổ 22h",
    labelEn: "Retroactive & EOD",
    requiredPermissions: ["nxt.view_qty"],
    locked: false,
  },
  {
    key: "users",
    labelVi: "Tài khoản & Phân quyền",
    labelEn: "Users & RBAC",
    requiredPermissions: ["users.manage"],
    locked: true,
  },
] as const;

export function createClientDefaultMenuVisibilityMap(): MenuVisibilityMap {
  return {
    nxt: true,
    available_stock: true,
    orders: true,
    products: true,
    inbound: true,
    outbound: true,
    disposal: true,
    notifications: true,
    eod: true,
    users: true,
  };
}

export function evaluateClientVisibleMenus(
  visibility: Partial<Record<string, boolean>> | null | undefined,
  actorPermissions: Iterable<PermissionCode>,
): MenuKey[] {
  const base = createClientDefaultMenuVisibilityMap();
  if (visibility) {
    for (const def of CLIENT_MENU_DEFINITIONS) {
      if (typeof visibility[def.key] === "boolean") {
        base[def.key] = def.locked ? true : Boolean(visibility[def.key]);
      }
    }
  }
  base.users = true;
  const permSet = new Set<PermissionCode>(actorPermissions);
  return CLIENT_MENU_DEFINITIONS.filter(
    (def) => base[def.key] === true && def.requiredPermissions.some((p) => permSet.has(p)),
  ).map((def) => def.key);
}
