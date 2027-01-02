import {
  InventoryError,
  type ActorContext,
  type AuditActorType,
  type ExportFormat,
  type ExportLimitsConfig,
  type MenuKey,
  type MenuVisibilityMap,
  type NotificationEventDefinition,
  type NotificationRoleMatrix,
  type PermissionCode,
  type RoleKey,
  type SysConfigEntry,
  type SysConfigUpdateInput,
} from "./types.js";

/** Exact BRD FR-PROD transaction guard messages (HTTP 409 Conflict). */
export const FR_PROD_EDIT_LOCKED_MESSAGE =
  "Không thể thay đổi ĐVT, quy cách hoặc hệ số vì sản phẩm đã phát sinh giao dịch.";

export const FR_PROD_DELETE_LOCKED_MESSAGE =
  "Không thể xóa sản phẩm đã phát sinh giao dịch nhập/xuất/tồn để đảm bảo tính chính xác của báo cáo. Vui lòng chuyển sang trạng thái Ngừng kinh doanh.";

/** Exact BRD Section 14.2 (FR-SYS-DEMO) 2-step cleanup confirmation code. */
export const DEMO_CLEANUP_CONFIRM_CODE = "XOA-DEMO";

export interface MenuDefinition {
  key: MenuKey;
  labelVi: string;
  labelEn: string;
  requiredPermissions: PermissionCode[];
  locked: boolean;
}

/**
 * Canonical left-sidebar menu definitions for FR-SYS-MENU.
 * `users` (sysadmin/users config menu) is locked and can NEVER be disabled.
 */
export const MENU_DEFINITIONS: readonly MenuDefinition[] = [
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

export const LOCKED_MENU_KEYS = new Set<MenuKey>(["users"]);

export function createDefaultMenuVisibilityMap(): MenuVisibilityMap {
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

export const NOTIFICATION_EVENT_DEFINITIONS: readonly NotificationEventDefinition[] = [
  {
    event_type: "USER_PENDING_APPROVAL",
    label_vi: "Tài khoản Gmail mới chờ phê duyệt",
    label_en: "New User Pending Approval",
    description_vi: "Thông báo khi nhân sự mới đăng nhập Gmail lần đầu và chờ Admin duyệt cấp quyền.",
    direct_recipient_only: false,
    default_roles: ["OWNER", "ADMIN"],
  },
  {
    event_type: "USER_APPROVED",
    label_vi: "Tài khoản đã được phê duyệt",
    label_en: "User Account Approved",
    description_vi: "Gửi trực tiếp và duy nhất tới đúng tài khoản vừa được phê duyệt cấp quyền.",
    direct_recipient_only: true,
    default_roles: [],
  },
  {
    event_type: "ORDER_CREATED",
    label_vi: "Đơn hàng mới được tạo",
    label_en: "Order Created",
    description_vi: "Thông báo khi có đơn hàng mới (tạo mới hoặc nhân bản Clone ở trạng thái DRAFT).",
    direct_recipient_only: false,
    default_roles: ["OWNER", "ADMIN", "WAREHOUSE_MANAGER"],
  },
  {
    event_type: "ORDER_CONFIRMED",
    label_vi: "Đơn hàng đã xác nhận & tạo phiếu xuất",
    label_en: "Order Confirmed",
    description_vi: "Thông báo khi đơn chuyển CONFIRMED và tự động sinh phiếu xuất bán DRAFT cho kho.",
    direct_recipient_only: false,
    default_roles: ["OWNER", "ADMIN", "WAREHOUSE_MANAGER", "WAREHOUSE_STAFF"],
  },
  {
    event_type: "GRN_CREATED",
    label_vi: "Phiếu nhập kho mới / chờ duyệt",
    label_en: "Inbound Receipt Created",
    description_vi: "Thông báo khi có phiếu nhập kho hoặc nhập vải dư mới cần kiểm tra/xác nhận.",
    direct_recipient_only: false,
    default_roles: ["OWNER", "ADMIN", "WAREHOUSE_MANAGER", "ACCOUNTANT"],
  },
  {
    event_type: "GIN_CREATED",
    label_vi: "Phiếu xuất kho mới / chờ duyệt",
    label_en: "Outbound Slip Created",
    description_vi: "Thông báo khi có phiếu xuất kho mới cần xác nhận cắt hàng/xuất kho.",
    direct_recipient_only: false,
    default_roles: ["OWNER", "ADMIN", "WAREHOUSE_MANAGER"],
  },
  {
    event_type: "DISPOSAL_REQUESTED",
    label_vi: "Đề xuất xuất hủy / Khu chờ hủy",
    label_en: "Disposal Requested",
    description_vi: "Thông báo khi có đề xuất xuất hủy vải lẻ (< 1m) hoặc gộp phiếu xuất hủy 2 bước.",
    direct_recipient_only: false,
    default_roles: ["OWNER", "ADMIN", "WAREHOUSE_MANAGER", "ACCOUNTANT"],
  },
  {
    event_type: "RETROACTIVE_APPROVAL_REQUESTED",
    label_vi: "Yêu cầu duyệt sửa/hủy hồi tố (≤ 1 tháng)",
    label_en: "Retroactive Approval Requested",
    description_vi: "Thông báo khi phát sinh yêu cầu chỉnh sửa/hủy chứng từ đã xác nhận trong hạn 1 tháng.",
    direct_recipient_only: false,
    default_roles: ["OWNER", "ADMIN", "ACCOUNTANT"],
  },
] as const;

export function createDefaultNotificationRoleMatrix(): NotificationRoleMatrix {
  const matrix = {} as NotificationRoleMatrix;
  for (const def of NOTIFICATION_EVENT_DEFINITIONS) {
    matrix[def.event_type] = [...def.default_roles];
  }
  return matrix;
}

export function normalizeNotificationRoleMatrix(
  raw?: Partial<Record<string, readonly string[]>> | null,
): NotificationRoleMatrix {
  const base = createDefaultNotificationRoleMatrix();
  if (!raw) return base;
  for (const def of NOTIFICATION_EVENT_DEFINITIONS) {
    if (def.direct_recipient_only) {
      base[def.event_type] = [];
      continue;
    }
    const list = raw[def.event_type];
    if (Array.isArray(list)) {
      const normalized = Array.from(
        new Set(
          list
            .map((r) => String(r).trim().toUpperCase())
            .filter((r) => r.length > 0 && r !== "SYSADMIN"),
        ),
      ) as RoleKey[];
      base[def.event_type] = normalized;
    }
  }
  return base;
}

export function normalizeMenuVisibilityMap(
  raw?: Partial<Record<string, boolean>> | null,
): MenuVisibilityMap {
  const base = createDefaultMenuVisibilityMap();
  if (raw) {
    for (const def of MENU_DEFINITIONS) {
      if (typeof raw[def.key] === "boolean") {
        base[def.key] = def.locked ? true : Boolean(raw[def.key]);
      }
    }
  }
  base.users = true;
  return base;
}

/**
 * Evaluates which left-sidebar menus should be rendered for the current user:
 * an item is visible ONLY when BOTH `menuVisibility[key] === true` AND
 * the user's role grants at least one required permission for that menu.
 */
export function evaluateVisibleMenus(
  visibility: Partial<Record<string, boolean>> | null | undefined,
  actorPermissions: Iterable<PermissionCode>,
): MenuKey[] {
  const map = normalizeMenuVisibilityMap(visibility);
  const permSet = new Set<PermissionCode>(actorPermissions);
  return MENU_DEFINITIONS.filter(
    (def) => map[def.key] === true && def.requiredPermissions.some((p) => permSet.has(p)),
  ).map((def) => def.key);
}

export function isMenuAccessible(
  menuKey: MenuKey,
  visibility: Partial<Record<string, boolean>> | null | undefined,
  actorPermissions: Iterable<PermissionCode>,
): { allowed: boolean; reason?: "MENU_DISABLED" | "FORBIDDEN" } {
  const map = normalizeMenuVisibilityMap(visibility);
  if (map[menuKey] !== true) {
    return { allowed: false, reason: "MENU_DISABLED" };
  }
  const def = MENU_DEFINITIONS.find((d) => d.key === menuKey);
  if (!def) {
    return { allowed: false, reason: "MENU_DISABLED" };
  }
  const permSet = new Set<PermissionCode>(actorPermissions);
  if (!def.requiredPermissions.some((p) => permSet.has(p))) {
    return { allowed: false, reason: "FORBIDDEN" };
  }
  return { allowed: true };
}

/**
 * Formats an instant as an ISO-8601 timestamp in Vietnam timezone (UTC+7, Asia/Ho_Chi_Minh).
 */
export function formatVietnamTimestamp(dateInput: Date | string = new Date()): string {
  const date = typeof dateInput === "string" ? new Date(dateInput) : dateInput;
  const ms = Number.isNaN(date.getTime()) ? Date.now() : date.getTime();
  const vn = new Date(ms + 7 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${vn.getUTCFullYear()}-${pad(vn.getUTCMonth() + 1)}-${pad(vn.getUTCDate())}` +
    `T${pad(vn.getUTCHours())}:${pad(vn.getUTCMinutes())}:${pad(vn.getUTCSeconds())}+07:00`
  );
}

export function resolveAuditActorType(actor: Pick<ActorContext, "userId" | "role" | "isSysAdmin">): AuditActorType {
  if (actor.isSysAdmin || actor.userId === "sysadmin" || String(actor.role).toUpperCase() === "SYSADMIN") {
    return "SYSADMIN";
  }
  return "BUSINESS_USER";
}

/**
 * Canonical sys_config keys seeded across migrations 0009, 0011, and 0013.
 */
export const DEFAULT_SYS_CONFIG_ENTRIES: readonly Omit<SysConfigEntry, "updated_at">[] = [
  {
    config_key: "sellable_rounding_mode",
    config_value: "FLOOR_METER",
    description:
      "Làm tròn xuống mét nguyên (FLOOR) khi hiển thị/bán vải; DB vẫn giữ NUMERIC(12,2) để đối soát NCC/MISA",
  },
  {
    config_key: "loss_threshold_pct",
    config_value: "3.00",
    description: "Ngưỡng hao hụt cho phép khi cắt hết cuộn vải (%)",
  },
  {
    config_key: "retroactive_edit_max_months",
    config_value: "1",
    description: "Giới hạn tối đa số tháng được gửi yêu cầu sửa/hủy chứng từ quá khứ",
  },
  {
    config_key: "eod_job_window_start",
    config_value: "22:00",
    description: "Giờ bắt đầu khung chạy job chốt tồn & giá vốn cuối ngày (UTC+7)",
  },
  {
    config_key: "eod_job_window_end",
    config_value: "23:59",
    description: "Giờ kết thúc khung chạy job chốt tồn & giá vốn cuối ngày (UTC+7)",
  },
  {
    config_key: "eod_job_timezone",
    config_value: "Asia/Ho_Chi_Minh",
    description: "Múi giờ chạy job cuối ngày (UTC+7)",
  },
  {
    config_key: "eod_job_cron",
    config_value: "0 22 * * *",
    description: "Lịch cron mặc định 22:00 hằng ngày (Asia/Ho_Chi_Minh)",
  },
  {
    config_key: "qty_precision_scale",
    config_value: "2",
    description: "Số chữ số thập phân lưu trữ mét vải (NUMERIC(12,2))",
  },
  {
    config_key: "rounding_mode",
    config_value: "HALF_UP",
    description: "Quy tắc làm tròn toán học tiêu chuẩn",
  },
  {
    config_key: "costing_method_period",
    config_value: "REALTIME",
    description: "Chu kỳ tính giá vốn bình quân gia quyền",
  },
  {
    config_key: "demo_tools_locked",
    config_value: "false",
    description: "Khóa công cụ khởi tạo & xóa dữ liệu demo sau khi Go-live (true/false)",
  },
  {
    config_key: "export_max_days",
    config_value: "185",
    description:
      "Số ngày tối đa cho mỗi lần xuất báo cáo theo khoảng ngày (Đơn hàng, Phiếu nhập/xuất, NXT, Nhật ký; 1–366 ngày)",
  },
  {
    config_key: "export_max_rows_csv",
    config_value: "10000",
    description:
      "Số dòng tối đa cho mỗi lần xuất file CSV trực tiếp từ DB (100–50.000 dòng; không tự cắt bớt dữ liệu)",
  },
  {
    config_key: "export_max_rows_xlsx",
    config_value: "5000",
    description:
      "Số dòng tối đa cho mỗi lần xuất file XLSX trực tiếp từ DB (100–25.000 dòng; không tự cắt bớt dữ liệu)",
  },
] as const;

export const EXPORT_LIMIT_DEFAULTS: Readonly<ExportLimitsConfig> = {
  export_max_days: 185,
  export_max_rows_csv: 10000,
  export_max_rows_xlsx: 5000,
} as const;

export const EXPORT_LIMIT_BOUNDS = {
  export_max_days: { min: 1, max: 366 },
  export_max_rows_csv: { min: 100, max: 50000 },
  export_max_rows_xlsx: { min: 100, max: 25000 },
} as const;

export const EDITABLE_SYS_CONFIG_KEYS = new Set<string>([
  "sellable_rounding_mode",
  "loss_threshold_pct",
  "retroactive_edit_max_months",
  "eod_job_window_start",
  "eod_job_window_end",
  "eod_job_timezone",
  "eod_job_cron",
  "demo_tools_locked",
  "export_max_days",
  "export_max_rows_csv",
  "export_max_rows_xlsx",
]);

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    return fallback;
  }
  return num;
}

export function resolveExportLimitsFromMap(
  configMap: Record<string, string | undefined>,
): ExportLimitsConfig {
  return {
    export_max_days: clampInt(
      configMap.export_max_days,
      EXPORT_LIMIT_DEFAULTS.export_max_days,
      EXPORT_LIMIT_BOUNDS.export_max_days.min,
      EXPORT_LIMIT_BOUNDS.export_max_days.max,
    ),
    export_max_rows_csv: clampInt(
      configMap.export_max_rows_csv,
      EXPORT_LIMIT_DEFAULTS.export_max_rows_csv,
      EXPORT_LIMIT_BOUNDS.export_max_rows_csv.min,
      EXPORT_LIMIT_BOUNDS.export_max_rows_csv.max,
    ),
    export_max_rows_xlsx: clampInt(
      configMap.export_max_rows_xlsx,
      EXPORT_LIMIT_DEFAULTS.export_max_rows_xlsx,
      EXPORT_LIMIT_BOUNDS.export_max_rows_xlsx.min,
      EXPORT_LIMIT_BOUNDS.export_max_rows_xlsx.max,
    ),
  };
}

export function getExportMaxRowsForFormat(
  limits: ExportLimitsConfig,
  format: ExportFormat = "csv",
): number {
  return format === "xlsx" ? limits.export_max_rows_xlsx : limits.export_max_rows_csv;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Enforces `export_max_days` on date-ranged exports (Orders, Inbound/Outbound, NXT, Audit Logs).
 * Products & Available Stock exports intentionally skip this check.
 */
export function validateExportDateRange(params: {
  from?: string | null;
  to?: string | null;
  maxDays: number;
  resourceLabel: string;
}): void {
  const fromStr = (params.from ?? "").trim();
  const toStr = (params.to ?? "").trim();
  if (!fromStr || !toStr) return;

  if (!ISO_DATE_RE.test(fromStr) || !ISO_DATE_RE.test(toStr)) {
    throw new InventoryError(
      "VALIDATION_ERROR",
      "Định dạng ngày xuất dữ liệu không hợp lệ (yêu cầu YYYY-MM-DD).",
      400,
    );
  }
  const fromMs = Date.parse(`${fromStr}T00:00:00Z`);
  const toMs = Date.parse(`${toStr}T00:00:00Z`);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
    throw new InventoryError("VALIDATION_ERROR", "Ngày xuất dữ liệu không hợp lệ.", 400);
  }
  if (fromMs > toMs) {
    throw new InventoryError(
      "VALIDATION_ERROR",
      "Ngày bắt đầu (từ ngày) không được lớn hơn ngày kết thúc (đến ngày).",
      400,
    );
  }
  const inclusiveDays = Math.floor((toMs - fromMs) / 86_400_000) + 1;
  if (inclusiveDays > params.maxDays) {
    throw new InventoryError(
      "EXPORT_DATE_RANGE_EXCEEDED",
      `Khoảng ngày xuất ${params.resourceLabel} (${inclusiveDays} ngày) vượt quá giới hạn tối đa ${params.maxDays} ngày. Vui lòng thu hẹp khoảng ngày hoặc bổ sung bộ lọc rồi xuất lại.`,
      400,
    );
  }
}

/**
 * Enforces `LIMIT (maxRows + 1)` row cap without silent truncation.
 * Returns HTTP 400 with clear Vietnamese guidance whenever fetchedCount > maxRows.
 */
export function assertExportRowLimit(params: {
  fetchedCount: number;
  maxRows: number;
  format: ExportFormat;
  resourceLabel: string;
}): void {
  if (params.fetchedCount > params.maxRows) {
    throw new InventoryError(
      "EXPORT_ROW_LIMIT_EXCEEDED",
      `Dữ liệu xuất ${params.resourceLabel} vượt quá giới hạn tối đa ${params.maxRows.toLocaleString("vi-VN")} dòng (${params.format.toUpperCase()}). Hệ thống không tự cắt bớt dữ liệu — vui lòng thu hẹp khoảng ngày hoặc thêm bộ lọc rồi thử lại.`,
      400,
    );
  }
}

/**
 * Sensitive business/financial keys strictly redacted from audit log payloads
 * inside the isolated /sysadmin governance portal so no unit costs, order amounts,
 * or inventory stock quantities leak to SysAdmin views.
 */
export const SENSITIVE_BUSINESS_AUDIT_KEYS = new Set<string>([
  "unit_cost",
  "avg_cost_price",
  "default_cost",
  "opening_value",
  "closing_value",
  "inbound_value",
  "outbound_value",
  "estimated_disposal_value",
  "hold_value",
  "unit_price",
  "sale_price",
  "subtotal_amount",
  "discount_amount",
  "vat_amount",
  "shipping_fee",
  "total_amount",
  "refund_amount",
  "amount",
  "on_hand_qty",
  "reserved_qty",
  "damaged_qty",
  "opening_qty",
  "inbound_qty",
  "outbound_qty",
  "closing_qty",
  "qty",
]);

const TIME_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const CRON_5_FIELD_RE = /^(\S+\s+){4}\S+$/;

function redactRecursive(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_BUSINESS_AUDIT_KEYS.has(key.toLowerCase())) {
        out[key] = "[REDACTED_BUSINESS_DATA]";
      } else {
        out[key] = redactRecursive(val);
      }
    }
    return out;
  }
  return value;
}

export function redactBusinessDataFromAuditPayload(
  payload: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!payload) return null;
  return redactRecursive(payload) as Record<string, unknown>;
}

/**
 * Validates and normalizes sys_config updates requested from /sysadmin.
 */
export function normalizeAndValidateSysConfigUpdates(
  input: SysConfigUpdateInput,
  currentValues: Record<string, string> = {},
): Array<{ key: string; value: string }> {
  const normalized: Array<{ key: string; value: string }> = [];

  if (input.sellable_rounding_mode !== undefined) {
    const v = String(input.sellable_rounding_mode).trim().toUpperCase();
    if (v !== "FLOOR_METER" && v !== "EXACT") {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "sellable_rounding_mode phải là FLOOR_METER hoặc EXACT.",
        400,
      );
    }
    normalized.push({ key: "sellable_rounding_mode", value: v });
  }

  if (input.loss_threshold_pct !== undefined) {
    const num = Number(input.loss_threshold_pct);
    if (!Number.isFinite(num) || num < 0 || num > 20) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "Ngưỡng hao hụt (loss_threshold_pct) phải nằm trong khoảng 0% đến 20%.",
        400,
      );
    }
    normalized.push({ key: "loss_threshold_pct", value: num.toFixed(2) });
  }

  if (input.retroactive_edit_max_months !== undefined) {
    const num = Number(input.retroactive_edit_max_months);
    if (!Number.isInteger(num) || num < 1 || num > 12) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "Giới hạn sửa/hủy hồi tố (retroactive_edit_max_months) phải là số nguyên từ 1 đến 12 tháng.",
        400,
      );
    }
    normalized.push({ key: "retroactive_edit_max_months", value: String(num) });
  }

  const nextStart =
    input.eod_job_window_start !== undefined
      ? String(input.eod_job_window_start).trim()
      : (currentValues.eod_job_window_start ?? "22:00");
  const nextEnd =
    input.eod_job_window_end !== undefined
      ? String(input.eod_job_window_end).trim()
      : (currentValues.eod_job_window_end ?? "23:59");

  if (input.eod_job_window_start !== undefined) {
    if (!TIME_HHMM_RE.test(nextStart)) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "Giờ bắt đầu job (eod_job_window_start) phải theo định dạng HH:MM (00:00–23:59).",
        400,
      );
    }
    normalized.push({ key: "eod_job_window_start", value: nextStart });
  }

  if (input.eod_job_window_end !== undefined) {
    if (!TIME_HHMM_RE.test(nextEnd)) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "Giờ kết thúc job (eod_job_window_end) phải theo định dạng HH:MM (00:00–23:59).",
        400,
      );
    }
    normalized.push({ key: "eod_job_window_end", value: nextEnd });
  }

  if (
    (input.eod_job_window_start !== undefined || input.eod_job_window_end !== undefined) &&
    nextStart >= nextEnd
  ) {
    throw new InventoryError(
      "VALIDATION_ERROR",
      `Khung giờ job không hợp lệ: giờ bắt đầu (${nextStart}) phải sớm hơn giờ kết thúc (${nextEnd}).`,
      400,
    );
  }

  if (input.eod_job_timezone !== undefined) {
    const tz = String(input.eod_job_timezone).trim();
    if (!tz || tz.length > 64 || !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/.test(tz)) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "Múi giờ job (eod_job_timezone) không hợp lệ (ví dụ: Asia/Ho_Chi_Minh).",
        400,
      );
    }
    normalized.push({ key: "eod_job_timezone", value: tz });
  }

  if (input.eod_job_cron !== undefined) {
    const cron = String(input.eod_job_cron).trim();
    if (!CRON_5_FIELD_RE.test(cron) || cron.length > 64) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "Biểu thức cron (eod_job_cron) phải gồm đúng 5 trường (ví dụ: 0 22 * * *).",
        400,
      );
    }
    normalized.push({ key: "eod_job_cron", value: cron });
  }

  if (input.demo_tools_locked !== undefined) {
    const raw =
      typeof input.demo_tools_locked === "boolean"
        ? input.demo_tools_locked
        : String(input.demo_tools_locked).trim().toLowerCase() === "true"
          ? true
          : String(input.demo_tools_locked).trim().toLowerCase() === "false"
            ? false
            : null;
    if (raw === null) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        "demo_tools_locked phải là giá trị boolean (true hoặc false).",
        400,
      );
    }
    normalized.push({ key: "demo_tools_locked", value: raw ? "true" : "false" });
  }

  if (input.export_max_days !== undefined) {
    const num = Number(input.export_max_days);
    const { min, max } = EXPORT_LIMIT_BOUNDS.export_max_days;
    if (!Number.isInteger(num) || num < min || num > max) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        `Số ngày xuất tối đa (export_max_days) phải là số nguyên từ ${min} đến ${max} ngày.`,
        400,
      );
    }
    normalized.push({ key: "export_max_days", value: String(num) });
  }

  if (input.export_max_rows_csv !== undefined) {
    const num = Number(input.export_max_rows_csv);
    const { min, max } = EXPORT_LIMIT_BOUNDS.export_max_rows_csv;
    if (!Number.isInteger(num) || num < min || num > max) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        `Giới hạn số dòng xuất CSV (export_max_rows_csv) phải là số nguyên từ ${min.toLocaleString("vi-VN")} đến ${max.toLocaleString("vi-VN")} dòng.`,
        400,
      );
    }
    normalized.push({ key: "export_max_rows_csv", value: String(num) });
  }

  if (input.export_max_rows_xlsx !== undefined) {
    const num = Number(input.export_max_rows_xlsx);
    const { min, max } = EXPORT_LIMIT_BOUNDS.export_max_rows_xlsx;
    if (!Number.isInteger(num) || num < min || num > max) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        `Giới hạn số dòng xuất XLSX (export_max_rows_xlsx) phải là số nguyên từ ${min.toLocaleString("vi-VN")} đến ${max.toLocaleString("vi-VN")} dòng.`,
        400,
      );
    }
    normalized.push({ key: "export_max_rows_xlsx", value: String(num) });
  }

  if (normalized.length === 0) {
    throw new InventoryError(
      "VALIDATION_ERROR",
      "Không có tham số sys_config hợp lệ nào được gửi lên để cập nhật.",
      400,
    );
  }

  return normalized;
}
