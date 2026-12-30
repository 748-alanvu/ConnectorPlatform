import {
  InventoryError,
  type ActorContext,
  type AuditActorType,
  type SysConfigEntry,
  type SysConfigUpdateInput,
} from "./types.js";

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
] as const;

export const EDITABLE_SYS_CONFIG_KEYS = new Set<string>([
  "sellable_rounding_mode",
  "loss_threshold_pct",
  "retroactive_edit_max_months",
  "eod_job_window_start",
  "eod_job_window_end",
  "eod_job_timezone",
  "eod_job_cron",
]);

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

  if (normalized.length === 0) {
    throw new InventoryError(
      "VALIDATION_ERROR",
      "Không có tham số sys_config hợp lệ nào được gửi lên để cập nhật.",
      400,
    );
  }

  return normalized;
}
