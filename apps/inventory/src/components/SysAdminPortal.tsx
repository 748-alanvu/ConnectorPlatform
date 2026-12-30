"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AuditLogEntry,
  EodJobScheduleConfig,
  InventoryJobRun,
  PermissionCode,
  RoleKey,
  StaffUser,
  SysConfigEntry,
  WarehouseSummary,
} from "@connector-platform/inventory";

type SysAdminSection = "users" | "config" | "audit" | "security";

interface InitialSysAdminActor {
  kind: "SYSADMIN" | "USERS_MANAGE";
  username?: string | null;
  name: string;
  email: string | null;
  roleLabel: string;
  authenticated: boolean;
  mustChangePassword?: boolean;
  sessionVersion?: number;
}

interface RbacMetadataPayload {
  roles: Array<{ key: RoleKey; labelVi: string; labelEn: string }>;
  permissions: Array<{ code: PermissionCode; group: string; descVi: string; descEn: string }>;
  role_permissions: Record<RoleKey, PermissionCode[]>;
  users: StaffUser[];
  pending_users: StaffUser[];
  warehouses: WarehouseSummary[];
}

interface OverviewPayload {
  actor: { kind: "SYSADMIN" | "USERS_MANAGE"; name: string; email: string | null };
  counts: {
    pending_users: number;
    active_users: number;
    suspended_users: number;
    rejected_users: number;
    roles: number;
    permissions: number;
    config_keys: number;
    recent_audit_logs: number;
    recent_job_runs: number;
  };
  schedule: EodJobScheduleConfig;
}

const ROLE_LABELS: Record<RoleKey, string> = {
  OWNER: "Chủ doanh nghiệp",
  ACCOUNTANT: "Kế toán",
  WAREHOUSE_MANAGER: "Quản lý kho",
  WAREHOUSE_STAFF: "Nhân viên kho",
  SALES: "Nhân viên bán hàng",
};

const ROLE_LIST: RoleKey[] = [
  "OWNER",
  "ACCOUNTANT",
  "WAREHOUSE_MANAGER",
  "WAREHOUSE_STAFF",
  "SALES",
];

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("vi-VN", { hour12: false });
}

export function SysAdminPortal({ initialActor }: { initialActor: InitialSysAdminActor }) {
  const [section, setSection] = useState<SysAdminSection>("users");
  const [usersTab, setUsersTab] = useState<"accounts" | "matrix">("accounts");
  const [auditTab, setAuditTab] = useState<"logs" | "jobs">("logs");
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loading, setLoading] = useState(true);

  const [overview, setOverview] = useState<OverviewPayload | null>(null);
  const [rbac, setRbac] = useState<RbacMetadataPayload | null>(null);
  const [configEntries, setConfigEntries] = useState<SysConfigEntry[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [jobRuns, setJobRuns] = useState<InventoryJobRun[]>([]);

  // Pending user approval drafts
  const [pendingDrafts, setPendingDrafts] = useState<
    Record<string, { role: RoleKey; warehouse_id: string; note: string }>
  >({});

  // Create staff form
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [newUserForm, setNewUserForm] = useState({
    full_name: "",
    account_identifier: "",
    role: "WAREHOUSE_STAFF" as RoleKey,
    default_warehouse_id: "",
  });

  // sys_config form state
  const [configForm, setConfigForm] = useState({
    sellable_rounding_mode: "FLOOR_METER" as "FLOOR_METER" | "EXACT",
    loss_threshold_pct: "3.00",
    retroactive_edit_max_months: "1",
    eod_job_window_start: "22:00",
    eod_job_window_end: "23:59",
    eod_job_timezone: "Asia/Ho_Chi_Minh",
    eod_job_cron: "0 22 * * *",
    reason: "",
  });
  const [savingConfig, setSavingConfig] = useState(false);

  // Read-only audit filter
  const [auditFilter, setAuditFilter] = useState({ action_type: "", entity_table: "", q: "" });

  // Local SysAdmin password & default-password reminder state
  const [mustChangePassword, setMustChangePassword] = useState(
    Boolean(initialActor.mustChangePassword),
  );
  const [sessionVersion, setSessionVersion] = useState<number>(initialActor.sessionVersion ?? 1);
  const [pwForm, setPwForm] = useState({
    current_password: "",
    new_password: "",
    confirm_password: "",
  });
  const [savingPw, setSavingPw] = useState(false);

  const showNotice = useCallback((text: string, kind: "ok" | "err" = "ok") => {
    setToast({ text, kind });
    setTimeout(() => {
      setToast((curr) => (curr?.text === text ? null : curr));
    }, 3500);
  }, []);

  const sysFetch = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...((init?.headers as Record<string, string> | undefined) ?? {}),
      };
      if (!initialActor.authenticated) {
        headers["x-inventory-role"] = initialActor.roleLabel;
        headers["x-inventory-preview-mode"] = "1";
      }
      const res = await fetch(`/api/sysadmin/${path}`, {
        ...init,
        headers,
        cache: "no-store",
      });
      const json = (await res.json().catch(() => ({}))) as {
        data?: T;
        error?: { code?: string; message?: string; redirect_to?: string | null; require_sysadmin_login?: boolean };
      };
      if (res.status === 401 || res.status === 403) {
        if (json.error?.require_sysadmin_login && typeof window !== "undefined") {
          window.location.replace("/sysadmin");
        } else if (json.error?.redirect_to && typeof window !== "undefined") {
          window.location.replace(json.error.redirect_to);
        }
        throw new Error(json.error?.message || "Không có quyền truy cập /sysadmin.");
      }
      if (!res.ok) {
        throw new Error(json.error?.message || "Thao tác thất bại.");
      }
      return json.data as T;
    },
    [initialActor.authenticated, initialActor.roleLabel],
  );

  const syncConfigFormFromEntries = useCallback((entries: SysConfigEntry[]) => {
    const map = new Map(entries.map((e) => [e.config_key, e.config_value]));
    const mode = map.get("sellable_rounding_mode") === "EXACT" ? "EXACT" : "FLOOR_METER";
    setConfigForm((prev) => ({
      ...prev,
      sellable_rounding_mode: mode,
      loss_threshold_pct: map.get("loss_threshold_pct") ?? "3.00",
      retroactive_edit_max_months: map.get("retroactive_edit_max_months") ?? "1",
      eod_job_window_start: map.get("eod_job_window_start") ?? "22:00",
      eod_job_window_end: map.get("eod_job_window_end") ?? "23:59",
      eod_job_timezone: map.get("eod_job_timezone") ?? "Asia/Ho_Chi_Minh",
      eod_job_cron: map.get("eod_job_cron") ?? "0 22 * * *",
    }));
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [ov, rbacData, cfg, jobs] = await Promise.all([
        sysFetch<OverviewPayload>("overview"),
        sysFetch<RbacMetadataPayload>("users"),
        sysFetch<SysConfigEntry[]>("config"),
        sysFetch<InventoryJobRun[]>("job-runs"),
      ]);
      setOverview(ov);
      setRbac(rbacData);
      setConfigEntries(cfg);
      syncConfigFormFromEntries(cfg);
      setJobRuns(jobs);

      const defaultWh = rbacData.warehouses.find((w) => w.is_default)?.id ?? rbacData.warehouses[0]?.id ?? "";
      setNewUserForm((prev) => (prev.default_warehouse_id ? prev : { ...prev, default_warehouse_id: defaultWh }));
      setPendingDrafts((prev) => {
        const next = { ...prev };
        for (const pu of rbacData.pending_users) {
          if (!next[pu.id]) {
            next[pu.id] = { role: "SALES", warehouse_id: defaultWh, note: "" };
          }
        }
        return next;
      });
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể tải dữ liệu quản trị.", "err");
    } finally {
      setLoading(false);
    }
  }, [showNotice, syncConfigFormFromEntries, sysFetch]);

  const loadAuditLogs = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (auditFilter.action_type) params.set("action_type", auditFilter.action_type);
      if (auditFilter.entity_table) params.set("entity_table", auditFilter.entity_table);
      if (auditFilter.q.trim()) params.set("q", auditFilter.q.trim());
      params.set("limit", "150");
      const logs = await sysFetch<AuditLogEntry[]>(`audit-logs?${params.toString()}`);
      setAuditLogs(logs);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể tải nhật ký kiểm toán.", "err");
    }
  }, [auditFilter, showNotice, sysFetch]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    void loadAuditLogs();
  }, [loadAuditLogs]);

  const warehouseNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const wh of rbac?.warehouses ?? []) {
      map.set(wh.id, `${wh.code} — ${wh.name}`);
    }
    return map;
  }, [rbac?.warehouses]);

  const groupedPermissions = useMemo(() => {
    const groups = new Map<string, RbacMetadataPayload["permissions"]>();
    for (const p of rbac?.permissions ?? []) {
      const list = groups.get(p.group) ?? [];
      list.push(p);
      groups.set(p.group, list);
    }
    return Array.from(groups.entries());
  }, [rbac?.permissions]);

  // Actions
  const handleApproveUser = async (u: StaffUser) => {
    const defaultWh = rbac?.warehouses.find((w) => w.is_default)?.id ?? rbac?.warehouses[0]?.id ?? "";
    const draft = pendingDrafts[u.id] ?? { role: "SALES" as RoleKey, warehouse_id: defaultWh, note: "" };
    if (!draft.warehouse_id) {
      showNotice("Vui lòng chọn kho mặc định trước khi duyệt.", "err");
      return;
    }
    try {
      await sysFetch(`users/${u.id}/approve`, {
        method: "POST",
        body: JSON.stringify({
          role: draft.role,
          warehouse_id: draft.warehouse_id,
          note: draft.note || "Phê duyệt từ cổng /sysadmin",
        }),
      });
      showNotice(`Đã phê duyệt ${u.full_name} (${ROLE_LABELS[draft.role]}).`);
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Duyệt tài khoản thất bại.", "err");
    }
  };

  const handleRejectUser = async (u: StaffUser) => {
    const draft = pendingDrafts[u.id];
    try {
      await sysFetch(`users/${u.id}/reject`, {
        method: "POST",
        body: JSON.stringify({
          reason: draft?.note || "Từ chối cấp quyền từ cổng /sysadmin",
        }),
      });
      showNotice(`Đã từ chối yêu cầu của ${u.full_name}.`);
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Từ chối tài khoản thất bại.", "err");
    }
  };

  const handleRoleChange = async (userId: string, newRole: RoleKey) => {
    try {
      const updated = await sysFetch<StaffUser>(`users/${userId}/role`, {
        method: "PATCH",
        body: JSON.stringify({ role: newRole }),
      });
      showNotice(
        `Đã đổi vai trò sang ${ROLE_LABELS[newRole]} — phiên làm việc cập nhật (v${updated.session_version}).`,
      );
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể đổi vai trò.", "err");
    }
  };

  const handleWarehouseChange = async (userId: string, warehouseId: string) => {
    try {
      const updated = await sysFetch<StaffUser>(`users/${userId}/warehouse`, {
        method: "PATCH",
        body: JSON.stringify({ warehouse_id: warehouseId }),
      });
      showNotice(`Đã cập nhật kho mặc định — phiên v${updated.session_version}.`);
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể đổi kho mặc định.", "err");
    }
  };

  const handleToggleLock = async (u: StaffUser) => {
    const nextStatus = u.status === "SUSPENDED" ? "ACTIVE" : "SUSPENDED";
    try {
      const updated = await sysFetch<StaffUser>(`users/${u.id}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status: nextStatus }),
      });
      showNotice(
        nextStatus === "SUSPENDED"
          ? `Đã tạm khóa ${u.full_name} & thu hồi phiên ngay (v${updated.session_version}).`
          : `Đã mở khóa ${u.full_name} (v${updated.session_version}).`,
      );
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể đổi trạng thái tài khoản.", "err");
    }
  };

  const handleRevokeSession = async (u: StaffUser) => {
    try {
      const updated = await sysFetch<StaffUser>(`users/${u.id}/revoke-session`, {
        method: "POST",
        body: JSON.stringify({ reason: "Thu hồi phiên đăng nhập real-time từ /sysadmin" }),
      });
      showNotice(
        `Đã tăng session_version của ${u.full_name} lên v${updated.session_version} (thu hồi phiên cũ ngay lập tức).`,
      );
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể thu hồi phiên.", "err");
    }
  };

  const handleTogglePermission = async (roleKey: RoleKey, code: PermissionCode, granted: boolean) => {
    try {
      await sysFetch(`roles/${roleKey}/permissions`, {
        method: "PATCH",
        body: JSON.stringify({ permission_code: code, granted }),
      });
      showNotice(`Đã ${granted ? "cấp" : "thu hồi"} quyền ${code} cho ${ROLE_LABELS[roleKey]}.`);
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể cập nhật quyền.", "err");
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await sysFetch("users", {
        method: "POST",
        body: JSON.stringify({
          full_name: newUserForm.full_name,
          account_identifier: newUserForm.account_identifier,
          role: newUserForm.role,
          default_warehouse_id: newUserForm.default_warehouse_id || null,
        }),
      });
      showNotice(`Đã tạo tài khoản ${newUserForm.full_name}.`);
      setNewUserForm((prev) => ({ ...prev, full_name: "", account_identifier: "" }));
      setShowCreateUser(false);
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Tạo tài khoản thất bại.", "err");
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingConfig(true);
    try {
      const updated = await sysFetch<SysConfigEntry[]>("config", {
        method: "PATCH",
        body: JSON.stringify({
          sellable_rounding_mode: configForm.sellable_rounding_mode,
          loss_threshold_pct: Number(configForm.loss_threshold_pct),
          retroactive_edit_max_months: Number(configForm.retroactive_edit_max_months),
          eod_job_window_start: configForm.eod_job_window_start,
          eod_job_window_end: configForm.eod_job_window_end,
          eod_job_timezone: configForm.eod_job_timezone,
          eod_job_cron: configForm.eod_job_cron,
          reason: configForm.reason.trim() || "Cập nhật tham số hệ thống từ cổng /sysadmin",
        }),
      });
      setConfigEntries(updated);
      syncConfigFormFromEntries(updated);
      setConfigForm((prev) => ({ ...prev, reason: "" }));
      showNotice("Đã lưu tham số sys_config và ghi nhật ký kiểm toán.");
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Lưu tham số thất bại.", "err");
    } finally {
      setSavingConfig(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pwForm.new_password.length < 8) {
      showNotice("Mật khẩu mới phải có tối thiểu 8 ký tự.", "err");
      return;
    }
    if (pwForm.new_password !== pwForm.confirm_password) {
      showNotice("Xác nhận mật khẩu mới không khớp.", "err");
      return;
    }
    setSavingPw(true);
    try {
      const res = await sysFetch<{
        changed: boolean;
        account: { must_change_password: boolean; session_version: number };
      }>("auth/change-password", {
        method: "POST",
        body: JSON.stringify(pwForm),
      });
      setMustChangePassword(Boolean(res.account.must_change_password));
      setSessionVersion(res.account.session_version);
      setPwForm({ current_password: "", new_password: "", confirm_password: "" });
      showNotice(
        `Đã đổi mật khẩu SysAdmin thành công (session v${res.account.session_version}). Các phiên cũ đã bị thu hồi.`,
      );
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Đổi mật khẩu thất bại.", "err");
    } finally {
      setSavingPw(false);
    }
  };

  const handleLogout = async () => {
    await fetch("/api/sysadmin/auth/logout", { method: "POST" });
    window.location.replace("/sysadmin");
  };

  const managedUsers = useMemo(
    () => (rbac?.users ?? []).filter((u) => u.status !== "PENDING_APPROVAL"),
    [rbac?.users],
  );

  return (
    <div className="app-shell">
      <header className="top-header">
        <div className="brand-group">
          <img
            src="/logo-binh-an.png"
            alt="Kho Xưởng Bình An"
            className="brand-logo-img"
            width={40}
            height={40}
          />
          <div>
            <div className="brand-title">Kho Xưởng Bình An — Cổng Quản Trị Hệ Thống</div>
            <div style={{ fontSize: 12, color: "var(--muted)" }}>
              Route độc lập <code>/sysadmin</code> · Cô lập hoàn toàn dữ liệu kinh doanh (không hiển thị giá vốn, đơn hàng hay tồn kho)
            </div>
          </div>
        </div>

        <div className="header-controls">
          <span
            style={{
              background: "#eef2f7",
              color: "#1b498e",
              border: "1px solid #cbd5e1",
              borderRadius: 999,
              padding: "4px 12px",
              fontSize: 12,
              fontWeight: 700,
            }}
          >
            {initialActor.kind === "SYSADMIN"
              ? `SYSADMIN${initialActor.username ? ` · ${initialActor.username}` : ""} (v${sessionVersion})`
              : `QUẢN TRỊ (${initialActor.roleLabel})`}
            {initialActor.email ? ` · ${initialActor.email}` : ""}
          </span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => void Promise.all([loadAll(), loadAuditLogs()])}
          >
            Làm mới
          </button>
          {initialActor.authenticated && (
            <button type="button" className="btn-secondary" onClick={() => void handleLogout()}>
              Đăng xuất
            </button>
          )}
        </div>
      </header>

      <div className="body-layout">
        <aside className="sidebar" style={{ background: "#0f294d" }}>
          <div
            style={{
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "rgba(255,255,255,0.65)",
              padding: "8px 12px 4px",
            }}
          >
            Quản trị hệ thống
          </div>

          <button
            type="button"
            className={`nav-btn ${section === "users" ? "active" : ""}`}
            onClick={() => setSection("users")}
          >
            <span>Tài khoản, Vai trò & Phiên</span>
            {(overview?.counts.pending_users ?? 0) > 0 && (
              <span
                className="tabular"
                style={{
                  marginLeft: "auto",
                  background: "#eab308",
                  color: "#111827",
                  borderRadius: 999,
                  padding: "1px 8px",
                  fontSize: 11,
                  fontWeight: 800,
                }}
              >
                {overview?.counts.pending_users}
              </span>
            )}
          </button>

          <button
            type="button"
            className={`nav-btn ${section === "config" ? "active" : ""}`}
            onClick={() => setSection("config")}
          >
            <span>Tham số sys_config</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${section === "audit" ? "active" : ""}`}
            onClick={() => setSection("audit")}
          >
            <span>Nhật ký & Job (Chỉ đọc)</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${section === "security" ? "active" : ""}`}
            onClick={() => setSection("security")}
          >
            <span>Đổi mật khẩu</span>
            {mustChangePassword && (
              <span
                style={{
                  marginLeft: "auto",
                  background: "#eab308",
                  color: "#111827",
                  borderRadius: 999,
                  padding: "1px 7px",
                  fontSize: 10.5,
                  fontWeight: 800,
                }}
              >
                Mặc định
              </span>
            )}
          </button>

          <div
            style={{
              marginTop: "auto",
              padding: "12px",
              borderRadius: 10,
              background: "rgba(255,255,255,0.08)",
              color: "rgba(255,255,255,0.85)",
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            <div style={{ fontWeight: 700, color: "#eab308", marginBottom: 4 }}>
              Chính sách cô lập dữ liệu
            </div>
            Cổng này chỉ xử lý tài khoản, RBAC, <code>sys_config</code> và nhật ký vận hành. Không truy vấn hay hiển thị giá vốn, đơn hàng hoặc tồn kho.
          </div>
        </aside>

        <main className="main-area" style={{ padding: 20, flex: 1, minWidth: 0 }}>
          {mustChangePassword && (
            <div
              role="note"
              style={{
                marginBottom: 14,
                padding: "11px 14px",
                borderRadius: 10,
                background: "#fffbeb",
                color: "#92400e",
                border: "1px solid #fcd34d",
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
              }}
            >
              <div style={{ fontSize: 13, fontWeight: 600 }}>
                Khuyến nghị bảo mật: Bạn đang sử dụng mật khẩu mặc định (<code>must_change_password = TRUE</code>). Hãy đổi sang mật khẩu mạnh riêng ngay.
              </div>
              {section !== "security" && (
                <button
                  type="button"
                  className="btn-primary"
                  style={{ padding: "6px 12px", fontSize: 12.5 }}
                  onClick={() => setSection("security")}
                >
                  Đổi mật khẩu ngay
                </button>
              )}
            </div>
          )}

          {toast && (
            <div
              role="status"
              style={{
                marginBottom: 14,
                padding: "10px 14px",
                borderRadius: 10,
                fontWeight: 600,
                background: toast.kind === "err" ? "#fef2f2" : "#ecfdf5",
                color: toast.kind === "err" ? "#991b1b" : "#065f46",
                border: `1px solid ${toast.kind === "err" ? "#fecaca" : "#a7f3d0"}`,
              }}
            >
              {toast.text}
            </div>
          )}

          {/* Governance KPI strip — strictly operational counts, ZERO business/cost figures */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
              gap: 12,
              marginBottom: 18,
            }}
          >
            <div className="kpi-card" style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 600 }}>Chờ phê duyệt (Gmail)</div>
              <div className="kpi-value" style={{ fontSize: 24, fontWeight: 800, color: "#b45309", marginTop: 4 }}>
                {overview?.counts.pending_users ?? 0}
              </div>
            </div>
            <div className="kpi-card" style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 600 }}>Tài khoản đang hoạt động</div>
              <div className="kpi-value" style={{ fontSize: 24, fontWeight: 800, color: "#047857", marginTop: 4 }}>
                {overview?.counts.active_users ?? 0}
              </div>
            </div>
            <div className="kpi-card" style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 600 }}>Đang tạm khóa</div>
              <div className="kpi-value" style={{ fontSize: 24, fontWeight: 800, color: "#be123c", marginTop: 4 }}>
                {overview?.counts.suspended_users ?? 0}
              </div>
            </div>
            <div className="kpi-card" style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 600 }}>Khung Job cuối ngày</div>
              <div className="kpi-value" style={{ fontSize: 17, fontWeight: 800, color: "#1b498e", marginTop: 8 }}>
                {overview?.schedule
                  ? `${overview.schedule.window_start}–${overview.schedule.window_end}`
                  : "22:00–23:59"}
              </div>
              <div style={{ fontSize: 11, color: "var(--muted)" }}>
                {overview?.schedule.timezone ?? "Asia/Ho_Chi_Minh"} (UTC+7)
              </div>
            </div>
          </div>

          {loading && !rbac ? (
            <div style={{ padding: 24, background: "#fff", borderRadius: 12, border: "1px solid var(--border)" }}>
              Đang tải dữ liệu quản trị hệ thống...
            </div>
          ) : null}

          {/* SECTION 1: USERS, APPROVALS, WAREHOUSE, LOCK & REAL-TIME SESSION REVOCATION */}
          {section === "users" && rbac && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className={usersTab === "accounts" ? "btn-primary" : "btn-secondary"}
                    onClick={() => setUsersTab("accounts")}
                  >
                    Tài khoản & Duyệt ({rbac.users.length})
                  </button>
                  <button
                    type="button"
                    className={usersTab === "matrix" ? "btn-primary" : "btn-secondary"}
                    onClick={() => setUsersTab("matrix")}
                  >
                    Ma trận RBAC (5 vai trò × 26 quyền)
                  </button>
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => setShowCreateUser((v) => !v)}
                >
                  {showCreateUser ? "Đóng form thêm nhân sự" : "+ Thêm nhân sự"}
                </button>
              </div>

              {showCreateUser && (
                <form
                  onSubmit={(e) => void handleCreateUser(e)}
                  style={{
                    background: "#fff",
                    border: "1px solid var(--border)",
                    borderRadius: 12,
                    padding: 16,
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
                    gap: 12,
                    alignItems: "end",
                  }}
                >
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, fontWeight: 600 }}>
                    Họ và tên
                    <input
                      required
                      value={newUserForm.full_name}
                      onChange={(e) => setNewUserForm((f) => ({ ...f, full_name: e.target.value }))}
                      placeholder="VD: Nguyễn Văn B"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, fontWeight: 600 }}>
                    Email Gmail / Tài khoản
                    <input
                      required
                      value={newUserForm.account_identifier}
                      onChange={(e) => setNewUserForm((f) => ({ ...f, account_identifier: e.target.value }))}
                      placeholder="nhanvien@gmail.com"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, fontWeight: 600 }}>
                    Vai trò nghiệp vụ
                    <select
                      value={newUserForm.role}
                      onChange={(e) => setNewUserForm((f) => ({ ...f, role: e.target.value as RoleKey }))}
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    >
                      {ROLE_LIST.map((rk) => (
                        <option key={rk} value={rk}>
                          {ROLE_LABELS[rk]} ({rk})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, fontWeight: 600 }}>
                    Kho mặc định
                    <select
                      value={newUserForm.default_warehouse_id}
                      onChange={(e) => setNewUserForm((f) => ({ ...f, default_warehouse_id: e.target.value }))}
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    >
                      {rbac.warehouses.map((wh) => (
                        <option key={wh.id} value={wh.id}>
                          {wh.code} — {wh.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button type="submit" className="btn-primary">
                    Tạo tài khoản
                  </button>
                </form>
              )}

              {usersTab === "accounts" && (
                <>
                  {/* Pending Approval Queue */}
                  <section
                    style={{
                      background: "#fff",
                      border: "1px solid #fcd34d",
                      borderRadius: 12,
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        padding: "12px 16px",
                        background: "#fffbeb",
                        borderBottom: "1px solid #fde68a",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                      }}
                    >
                      <strong style={{ color: "#92400e" }}>
                        Tài khoản Gmail đang chờ phê duyệt ({rbac.pending_users.length})
                      </strong>
                      <span style={{ fontSize: 12, color: "#92400e" }}>
                        User PENDING_APPROVAL bị chặn 100% ở tầng RLS cho tới khi được cấp vai trò & kho
                      </span>
                    </div>

                    {rbac.pending_users.length === 0 ? (
                      <div style={{ padding: 16, color: "var(--muted)", fontSize: 13 }}>
                        Hiện không có tài khoản Gmail nào đang chờ phê duyệt.
                      </div>
                    ) : (
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse" }}>
                          <thead>
                            <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                              <th style={{ padding: "10px 12px" }}>Họ tên & Gmail</th>
                              <th style={{ padding: "10px 12px" }}>Gán vai trò</th>
                              <th style={{ padding: "10px 12px" }}>Gán kho mặc định</th>
                              <th style={{ padding: "10px 12px" }}>Ghi chú duyệt / từ chối</th>
                              <th style={{ padding: "10px 12px", textAlign: "right" }}>Thao tác</th>
                            </tr>
                          </thead>
                          <tbody>
                            {rbac.pending_users.map((u) => {
                              const defaultWh = rbac.warehouses.find((w) => w.is_default)?.id ?? rbac.warehouses[0]?.id ?? "";
                              const draft = pendingDrafts[u.id] ?? { role: "SALES" as RoleKey, warehouse_id: defaultWh, note: "" };
                              return (
                                <tr key={u.id} style={{ borderTop: "1px solid var(--border)" }}>
                                  <td style={{ padding: "10px 12px" }}>
                                    <div style={{ fontWeight: 700 }}>{u.full_name}</div>
                                    <div style={{ fontSize: 12, color: "var(--muted)" }}>{u.email || u.account_identifier}</div>
                                  </td>
                                  <td style={{ padding: "10px 12px" }}>
                                    <select
                                      value={draft.role}
                                      onChange={(e) =>
                                        setPendingDrafts((prev) => ({
                                          ...prev,
                                          [u.id]: { ...draft, role: e.target.value as RoleKey },
                                        }))
                                      }
                                      style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border-strong)" }}
                                    >
                                      {ROLE_LIST.map((rk) => (
                                        <option key={rk} value={rk}>
                                          {ROLE_LABELS[rk]}
                                        </option>
                                      ))}
                                    </select>
                                  </td>
                                  <td style={{ padding: "10px 12px" }}>
                                    <select
                                      value={draft.warehouse_id}
                                      onChange={(e) =>
                                        setPendingDrafts((prev) => ({
                                          ...prev,
                                          [u.id]: { ...draft, warehouse_id: e.target.value },
                                        }))
                                      }
                                      style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border-strong)" }}
                                    >
                                      {rbac.warehouses.map((wh) => (
                                        <option key={wh.id} value={wh.id}>
                                          {wh.code} — {wh.name}
                                        </option>
                                      ))}
                                    </select>
                                  </td>
                                  <td style={{ padding: "10px 12px" }}>
                                    <input
                                      value={draft.note}
                                      onChange={(e) =>
                                        setPendingDrafts((prev) => ({
                                          ...prev,
                                          [u.id]: { ...draft, note: e.target.value },
                                        }))
                                      }
                                      placeholder="Ghi chú duyệt/từ chối..."
                                      style={{ width: "100%", padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border-strong)" }}
                                    />
                                  </td>
                                  <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                                    <button
                                      type="button"
                                      className="btn-primary"
                                      style={{ marginRight: 6 }}
                                      onClick={() => void handleApproveUser(u)}
                                    >
                                      Duyệt & Cấp quyền
                                    </button>
                                    <button
                                      type="button"
                                      className="btn-secondary"
                                      onClick={() => void handleRejectUser(u)}
                                    >
                                      Từ chối
                                    </button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>

                  {/* Managed Staff List */}
                  <section
                    style={{
                      background: "#fff",
                      border: "1px solid var(--border)",
                      borderRadius: 12,
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        padding: "12px 16px",
                        borderBottom: "1px solid var(--border)",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                      }}
                    >
                      <strong style={{ color: "var(--navy)" }}>
                        Danh sách tài khoản & Kiểm soát phiên real-time ({managedUsers.length})
                      </strong>
                      <span style={{ fontSize: 12, color: "var(--muted)" }}>
                        Đổi vai trò / Đổi kho / Tạm khóa / Thu hồi phiên đều tăng <code>session_version</code> tức thì
                      </span>
                    </div>

                    <div style={{ overflowX: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse" }}>
                        <thead>
                          <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                            <th style={{ padding: "10px 12px" }}>Nhân sự</th>
                            <th style={{ padding: "10px 12px" }}>Vai trò</th>
                            <th style={{ padding: "10px 12px" }}>Kho mặc định</th>
                            <th style={{ padding: "10px 12px" }}>Trạng thái</th>
                            <th style={{ padding: "10px 12px", textAlign: "right" }}>Session Ver</th>
                            <th style={{ padding: "10px 12px", textAlign: "right" }}>Quản trị phiên</th>
                          </tr>
                        </thead>
                        <tbody>
                          {managedUsers.map((u, idx) => (
                            <tr
                              key={u.id}
                              style={{
                                borderTop: "1px solid var(--border)",
                                background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff",
                              }}
                            >
                              <td style={{ padding: "10px 12px" }}>
                                <div style={{ fontWeight: 700 }}>{u.full_name}</div>
                                <div style={{ fontSize: 12, color: "var(--muted)" }}>{u.email || u.account_identifier}</div>
                              </td>
                              <td style={{ padding: "10px 12px" }}>
                                <select
                                  value={u.role ?? "SALES"}
                                  disabled={u.status === "REJECTED"}
                                  onChange={(e) => void handleRoleChange(u.id, e.target.value as RoleKey)}
                                  style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border-strong)" }}
                                >
                                  {ROLE_LIST.map((rk) => (
                                    <option key={rk} value={rk}>
                                      {ROLE_LABELS[rk]}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td style={{ padding: "10px 12px" }}>
                                <select
                                  value={u.default_warehouse_id ?? ""}
                                  disabled={u.status === "REJECTED"}
                                  onChange={(e) => void handleWarehouseChange(u.id, e.target.value)}
                                  style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border-strong)" }}
                                >
                                  {!u.default_warehouse_id && <option value="">— Chưa gán kho —</option>}
                                  {rbac.warehouses.map((wh) => (
                                    <option key={wh.id} value={wh.id}>
                                      {wh.code} — {wh.name}
                                    </option>
                                  ))}
                                </select>
                                {u.default_warehouse_id && !warehouseNameById.has(u.default_warehouse_id) && (
                                  <div style={{ fontSize: 11, color: "var(--muted)" }}>{u.default_warehouse_id}</div>
                                )}
                              </td>
                              <td style={{ padding: "10px 12px" }}>
                                <span
                                  style={{
                                    display: "inline-block",
                                    padding: "3px 9px",
                                    borderRadius: 999,
                                    fontSize: 11.5,
                                    fontWeight: 700,
                                    background:
                                      u.status === "ACTIVE"
                                        ? "#ecfdf5"
                                        : u.status === "SUSPENDED"
                                          ? "#fef2f2"
                                          : "#f3f4f6",
                                    color:
                                      u.status === "ACTIVE"
                                        ? "#047857"
                                        : u.status === "SUSPENDED"
                                          ? "#be123c"
                                          : "#4b5563",
                                  }}
                                >
                                  {u.status === "ACTIVE"
                                    ? "Đang hoạt động"
                                    : u.status === "SUSPENDED"
                                      ? "Tạm khóa"
                                      : "Đã từ chối"}
                                </span>
                              </td>
                              <td className="tabular" style={{ padding: "10px 12px", textAlign: "right", fontWeight: 700 }}>
                                v{u.session_version}
                              </td>
                              <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                                <button
                                  type="button"
                                  className="btn-secondary"
                                  style={{ marginRight: 6 }}
                                  onClick={() => void handleRevokeSession(u)}
                                >
                                  Thu hồi phiên
                                </button>
                                <button
                                  type="button"
                                  className={u.status === "SUSPENDED" ? "btn-primary" : "btn-secondary"}
                                  onClick={() => void handleToggleLock(u)}
                                >
                                  {u.status === "SUSPENDED" ? "Mở khóa" : "Tạm khóa"}
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                </>
              )}

              {usersTab === "matrix" && (
                <section
                  style={{
                    background: "#fff",
                    border: "1px solid var(--border)",
                    borderRadius: 12,
                    overflow: "hidden",
                  }}
                >
                  <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
                    <strong style={{ color: "var(--navy)" }}>Ma trận 26 quyền nguyên tử × 5 vai trò nghiệp vụ</strong>
                  </div>
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <thead>
                        <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                          <th style={{ padding: "10px 12px" }}>Mã quyền & Mô tả</th>
                          {ROLE_LIST.map((rk) => (
                            <th key={rk} style={{ padding: "10px 12px", textAlign: "center" }}>
                              {ROLE_LABELS[rk]}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {groupedPermissions.map(([groupName, permList]) => (
                          <React.Fragment key={groupName}>
                            <tr style={{ background: "#f8fafc" }}>
                              <td
                                colSpan={1 + ROLE_LIST.length}
                                style={{ padding: "7px 12px", fontWeight: 800, fontSize: 12, color: "var(--navy)" }}
                              >
                                Nhóm: {groupName}
                              </td>
                            </tr>
                            {permList.map((perm) => (
                              <tr key={perm.code} style={{ borderTop: "1px solid var(--border)" }}>
                                <td style={{ padding: "8px 12px" }}>
                                  <code style={{ fontWeight: 700, fontSize: 12 }}>{perm.code}</code>
                                  <div style={{ fontSize: 12, color: "var(--muted)" }}>{perm.descVi}</div>
                                </td>
                                {ROLE_LIST.map((rk) => {
                                  const checked = (rbac.role_permissions[rk] ?? []).includes(perm.code);
                                  const locked = rk === "OWNER" && perm.code === "users.manage";
                                  return (
                                    <td key={rk} style={{ padding: "8px 12px", textAlign: "center" }}>
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        disabled={locked}
                                        onChange={(e) => void handleTogglePermission(rk, perm.code, e.target.checked)}
                                      />
                                    </td>
                                  );
                                })}
                              </tr>
                            ))}
                          </React.Fragment>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}
            </div>
          )}

          {/* SECTION 2: SYS_CONFIG MANAGEMENT */}
          {section === "config" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <form
                onSubmit={(e) => void handleSaveConfig(e)}
                style={{
                  background: "#fff",
                  border: "1px solid var(--border)",
                  borderRadius: 12,
                  padding: 18,
                  display: "flex",
                  flexDirection: "column",
                  gap: 16,
                }}
              >
                <div>
                  <h2 style={{ margin: 0, fontSize: 16, color: "var(--navy)" }}>
                    Cấu hình tham số vận hành (<code>sys_config</code>)
                  </h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--muted)" }}>
                    Mọi thay đổi được kiểm tra hợp lệ trước khi lưu và ghi lại bất biến vào <code>inventory_audit_logs</code>.
                  </p>
                </div>

                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
                    gap: 14,
                  }}
                >
                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    Quy tắc làm tròn tồn bán (<code>sellable_rounding_mode</code>)
                    <select
                      value={configForm.sellable_rounding_mode}
                      onChange={(e) =>
                        setConfigForm((f) => ({
                          ...f,
                          sellable_rounding_mode: e.target.value as "FLOOR_METER" | "EXACT",
                        }))
                      }
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    >
                      <option value="FLOOR_METER">FLOOR_METER — Làm tròn xuống mét nguyên (VD: 1.5m → 1m)</option>
                      <option value="EXACT">EXACT — Giữ nguyên 2 chữ số thập phân (0.01m)</option>
                    </select>
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    Ngưỡng hao hụt cho phép (%) (<code>loss_threshold_pct</code>)
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      max="20"
                      value={configForm.loss_threshold_pct}
                      onChange={(e) => setConfigForm((f) => ({ ...f, loss_threshold_pct: e.target.value }))}
                      className="tabular"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    Giới hạn sửa/hủy hồi tố (tháng) (<code>retroactive_edit_max_months</code>)
                    <input
                      type="number"
                      step="1"
                      min="1"
                      max="12"
                      value={configForm.retroactive_edit_max_months}
                      onChange={(e) => setConfigForm((f) => ({ ...f, retroactive_edit_max_months: e.target.value }))}
                      className="tabular"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    Giờ bắt đầu Job cuối ngày (<code>eod_job_window_start</code>)
                    <input
                      type="text"
                      value={configForm.eod_job_window_start}
                      onChange={(e) => setConfigForm((f) => ({ ...f, eod_job_window_start: e.target.value }))}
                      placeholder="22:00"
                      className="tabular"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    Giờ kết thúc Job cuối ngày (<code>eod_job_window_end</code>)
                    <input
                      type="text"
                      value={configForm.eod_job_window_end}
                      onChange={(e) => setConfigForm((f) => ({ ...f, eod_job_window_end: e.target.value }))}
                      placeholder="23:59"
                      className="tabular"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    Múi giờ Job (<code>eod_job_timezone</code>)
                    <input
                      type="text"
                      value={configForm.eod_job_timezone}
                      onChange={(e) => setConfigForm((f) => ({ ...f, eod_job_timezone: e.target.value }))}
                      placeholder="Asia/Ho_Chi_Minh"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    Biểu thức Cron (<code>eod_job_cron</code>)
                    <input
                      type="text"
                      value={configForm.eod_job_cron}
                      onChange={(e) => setConfigForm((f) => ({ ...f, eod_job_cron: e.target.value }))}
                      placeholder="0 22 * * *"
                      className="tabular"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    Lý do thay đổi (ghi audit log)
                    <input
                      type="text"
                      value={configForm.reason}
                      onChange={(e) => setConfigForm((f) => ({ ...f, reason: e.target.value }))}
                      placeholder="VD: Điều chỉnh lịch chạy job cuối ngày..."
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                  </label>
                </div>

                <div>
                  <button type="submit" className="btn-primary" disabled={savingConfig}>
                    {savingConfig ? "Đang lưu cấu hình..." : "Lưu tham số sys_config"}
                  </button>
                </div>
              </form>

              {/* Full sys_config table */}
              <section
                style={{
                  background: "#fff",
                  border: "1px solid var(--border)",
                  borderRadius: 12,
                  overflow: "hidden",
                }}
              >
                <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
                  <strong style={{ color: "var(--navy)" }}>Bảng tham số hiện hành trong DB ({configEntries.length})</strong>
                </div>
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse" }}>
                    <thead>
                      <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                        <th style={{ padding: "10px 12px" }}>config_key</th>
                        <th style={{ padding: "10px 12px" }}>config_value</th>
                        <th style={{ padding: "10px 12px" }}>Mô tả</th>
                        <th style={{ padding: "10px 12px", textAlign: "right" }}>Cập nhật lúc</th>
                      </tr>
                    </thead>
                    <tbody>
                      {configEntries.map((entry, idx) => (
                        <tr
                          key={entry.config_key}
                          style={{
                            borderTop: "1px solid var(--border)",
                            background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff",
                          }}
                        >
                          <td style={{ padding: "9px 12px" }}>
                            <code style={{ fontWeight: 700 }}>{entry.config_key}</code>
                          </td>
                          <td className="tabular" style={{ padding: "9px 12px", fontWeight: 700, color: "#1b498e" }}>
                            {entry.config_value}
                          </td>
                          <td style={{ padding: "9px 12px", color: "var(--muted)", fontSize: 13 }}>
                            {entry.description || "—"}
                          </td>
                          <td className="tabular" style={{ padding: "9px 12px", textAlign: "right", fontSize: 12 }}>
                            {fmtDateTime(entry.updated_at)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}

          {/* SECTION 3: READ-ONLY AUDIT LOGS & JOB RUNS */}
          {section === "audit" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className={auditTab === "logs" ? "btn-primary" : "btn-secondary"}
                    onClick={() => setAuditTab("logs")}
                  >
                    inventory_audit_logs ({auditLogs.length})
                  </button>
                  <button
                    type="button"
                    className={auditTab === "jobs" ? "btn-primary" : "btn-secondary"}
                    onClick={() => setAuditTab("jobs")}
                  >
                    inventory_job_runs ({jobRuns.length})
                  </button>
                </div>
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: 700,
                    color: "#1b498e",
                    background: "#eef2f7",
                    padding: "5px 10px",
                    borderRadius: 999,
                  }}
                >
                  Chế độ CHỈ ĐỌC · Tự động ẩn dữ liệu giá vốn & giá trị kinh doanh
                </span>
              </div>

              {auditTab === "logs" && (
                <section
                  style={{
                    background: "#fff",
                    border: "1px solid var(--border)",
                    borderRadius: 12,
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      padding: 12,
                      borderBottom: "1px solid var(--border)",
                      display: "flex",
                      flexWrap: "wrap",
                      gap: 10,
                      alignItems: "center",
                    }}
                  >
                    <input
                      value={auditFilter.q}
                      onChange={(e) => setAuditFilter((f) => ({ ...f, q: e.target.value }))}
                      placeholder="Tìm action_type, bảng, lý do..."
                      style={{ flex: "1 1 220px", padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                    <select
                      value={auditFilter.entity_table}
                      onChange={(e) => setAuditFilter((f) => ({ ...f, entity_table: e.target.value }))}
                      style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    >
                      <option value="">Tất cả bảng</option>
                      <option value="inventory_users">inventory_users</option>
                      <option value="sys_config">sys_config</option>
                      <option value="retroactive_approval_requests">retroactive_approval_requests</option>
                      <option value="inventory_documents">inventory_documents</option>
                      <option value="orders">orders</option>
                      <option value="products">products</option>
                    </select>
                    <button type="button" className="btn-secondary" onClick={() => void loadAuditLogs()}>
                      Lọc nhật ký
                    </button>
                  </div>

                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <thead>
                        <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                          <th style={{ padding: "10px 12px" }}>Thời điểm</th>
                          <th style={{ padding: "10px 12px" }}>Hành động</th>
                          <th style={{ padding: "10px 12px" }}>Bảng / Đối tượng</th>
                          <th style={{ padding: "10px 12px" }}>Vai trò</th>
                          <th style={{ padding: "10px 12px" }}>Lý do & Chi tiết (đã lọc dữ liệu kinh doanh)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditLogs.length === 0 ? (
                          <tr>
                            <td colSpan={5} style={{ padding: 18, color: "var(--muted)", textAlign: "center" }}>
                              Chưa có bản ghi nhật ký kiểm toán phù hợp bộ lọc.
                            </td>
                          </tr>
                        ) : (
                          auditLogs.map((log, idx) => (
                            <tr
                              key={log.id}
                              style={{
                                borderTop: "1px solid var(--border)",
                                background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff",
                              }}
                            >
                              <td className="tabular" style={{ padding: "9px 12px", fontSize: 12, whiteSpace: "nowrap" }}>
                                {fmtDateTime(log.occurred_at)}
                              </td>
                              <td style={{ padding: "9px 12px" }}>
                                <code style={{ fontWeight: 700, fontSize: 12 }}>{log.action_type}</code>
                              </td>
                              <td style={{ padding: "9px 12px", fontSize: 12.5 }}>
                                <div>{log.entity_table}</div>
                                <div style={{ fontSize: 11, color: "var(--muted)" }}>{log.entity_id}</div>
                              </td>
                              <td style={{ padding: "9px 12px", fontSize: 12.5, fontWeight: 600 }}>
                                {log.user_role}
                              </td>
                              <td style={{ padding: "9px 12px", fontSize: 12 }}>
                                {log.reason && <div style={{ fontWeight: 600, marginBottom: 4 }}>{log.reason}</div>}
                                {log.new_values && (
                                  <pre
                                    style={{
                                      margin: 0,
                                      padding: "6px 8px",
                                      background: "#f8fafc",
                                      borderRadius: 6,
                                      fontSize: 11,
                                      maxWidth: 420,
                                      overflowX: "auto",
                                    }}
                                  >
                                    {JSON.stringify({ old: log.old_values, new: log.new_values })}
                                  </pre>
                                )}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {auditTab === "jobs" && (
                <section
                  style={{
                    background: "#fff",
                    border: "1px solid var(--border)",
                    borderRadius: 12,
                    overflow: "hidden",
                  }}
                >
                  <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
                    <strong style={{ color: "var(--navy)" }}>
                      Lịch sử chạy Job cuối ngày — <code>inventory_job_runs</code> (Chỉ đọc)
                    </strong>
                  </div>
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <thead>
                        <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                          <th style={{ padding: "10px 12px" }}>Job</th>
                          <th style={{ padding: "10px 12px" }}>Khung giờ</th>
                          <th style={{ padding: "10px 12px" }}>Phạm vi ngày</th>
                          <th style={{ padding: "10px 12px" }}>Trạng thái</th>
                          <th style={{ padding: "10px 12px", textAlign: "right" }}>SKU xử lý</th>
                          <th style={{ padding: "10px 12px", textAlign: "right" }}>Snapshots</th>
                          <th style={{ padding: "10px 12px" }}>Bắt đầu / Kết thúc</th>
                        </tr>
                      </thead>
                      <tbody>
                        {jobRuns.length === 0 ? (
                          <tr>
                            <td colSpan={7} style={{ padding: 18, color: "var(--muted)", textAlign: "center" }}>
                              Chưa có lịch sử chạy job cuối ngày.
                            </td>
                          </tr>
                        ) : (
                          jobRuns.map((run, idx) => (
                            <tr
                              key={run.id}
                              style={{
                                borderTop: "1px solid var(--border)",
                                background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff",
                              }}
                            >
                              <td style={{ padding: "9px 12px" }}>
                                <code style={{ fontWeight: 700, fontSize: 12 }}>{run.job_name}</code>
                                {run.error_message && (
                                  <div style={{ fontSize: 11.5, color: "#be123c", marginTop: 2 }}>
                                    {run.error_message}
                                  </div>
                                )}
                              </td>
                              <td style={{ padding: "9px 12px", fontSize: 12 }}>{run.schedule_window_tz}</td>
                              <td className="tabular" style={{ padding: "9px 12px", fontSize: 12.5 }}>
                                {run.start_date} → {run.end_date}
                              </td>
                              <td style={{ padding: "9px 12px" }}>
                                <span
                                  style={{
                                    display: "inline-block",
                                    padding: "3px 9px",
                                    borderRadius: 999,
                                    fontSize: 11.5,
                                    fontWeight: 700,
                                    background:
                                      run.status === "COMPLETED"
                                        ? "#ecfdf5"
                                        : run.status === "FAILED"
                                          ? "#fef2f2"
                                          : "#fffbeb",
                                    color:
                                      run.status === "COMPLETED"
                                        ? "#047857"
                                        : run.status === "FAILED"
                                          ? "#be123c"
                                          : "#b45309",
                                  }}
                                >
                                  {run.status}
                                </span>
                              </td>
                              <td className="tabular" style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700 }}>
                                {run.products_recalculated}
                              </td>
                              <td className="tabular" style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700 }}>
                                {run.snapshots_upserted}
                              </td>
                              <td className="tabular" style={{ padding: "9px 12px", fontSize: 12 }}>
                                <div>{fmtDateTime(run.started_at)}</div>
                                <div style={{ color: "var(--muted)" }}>{fmtDateTime(run.finished_at)}</div>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}
            </div>
          )}

          {/* SECTION 4: CHANGE SYSADMIN PASSWORD */}
          {section === "security" && (
            <section
              style={{
                background: "#fff",
                border: "1px solid var(--border)",
                borderRadius: 12,
                padding: 20,
                maxWidth: 560,
              }}
            >
              <h2 style={{ margin: 0, fontSize: 16, color: "var(--navy)" }}>
                Đổi mật khẩu tài khoản SysAdmin (<code>{initialActor.username ?? "sysadmin"}</code>)
              </h2>
              <p style={{ margin: "6px 0 16px", fontSize: 13, color: "var(--muted)", lineHeight: 1.5 }}>
                Mật khẩu mới được lưu bằng băm <code>scrypt</code> có muối ngẫu nhiên. Sau khi đổi, cờ <code>must_change_password</code> chuyển về <code>FALSE</code>, <code>session_version</code> tự động tăng (thu hồi phiên cũ trên thiết bị khác) và ghi vào <code>inventory_audit_logs</code>.
              </p>

              <form
                onSubmit={(e) => void handleChangePassword(e)}
                style={{ display: "flex", flexDirection: "column", gap: 14 }}
              >
                <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13, fontWeight: 600 }}>
                  Mật khẩu hiện tại
                  <input
                    type="password"
                    autoComplete="current-password"
                    required
                    value={pwForm.current_password}
                    onChange={(e) => setPwForm((f) => ({ ...f, current_password: e.target.value }))}
                    placeholder="Nhập mật khẩu hiện tại"
                    style={{ padding: "9px 11px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                  />
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13, fontWeight: 600 }}>
                  Mật khẩu mới (tối thiểu 8 ký tự)
                  <input
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={8}
                    value={pwForm.new_password}
                    onChange={(e) => setPwForm((f) => ({ ...f, new_password: e.target.value }))}
                    placeholder="Nhập mật khẩu mới"
                    style={{ padding: "9px 11px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                  />
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13, fontWeight: 600 }}>
                  Xác nhận mật khẩu mới
                  <input
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={8}
                    value={pwForm.confirm_password}
                    onChange={(e) => setPwForm((f) => ({ ...f, confirm_password: e.target.value }))}
                    placeholder="Nhập lại mật khẩu mới"
                    style={{ padding: "9px 11px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                  />
                </label>

                <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 4 }}>
                  <button type="submit" className="btn-primary" disabled={savingPw}>
                    {savingPw ? "Đang cập nhật..." : "Cập nhật mật khẩu"}
                  </button>
                  <span style={{ fontSize: 12, color: "var(--muted)" }}>
                    Phiên hiện tại: <strong className="tabular">v{sessionVersion}</strong> ·{" "}
                    {mustChangePassword ? "Đang dùng mật khẩu mặc định" : "Đã đổi mật khẩu mặc định"}
                  </span>
                </div>
              </form>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
