"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AuditActorType,
  AuditLogEntry,
  DailyInventorySnapshot,
  DisposalHoldReport,
  EodJobScheduleConfig,
  InventoryDocumentRecord,
  InventoryJobRun,
  NxtRowFull,
  OddLotDisposalOverview,
  OrderRecord,
  PermissionCode,
  PublicProduct,
  RoleDefinition,
  RoleKey,
  StaffUser,
  SysConfigEntry,
  WarehouseSummary,
} from "@connector-platform/inventory";

type SysAdminSection = "users" | "support" | "config" | "audit" | "security";
type SupportSubTab = "nxt" | "products" | "orders" | "docs" | "disposals_snapshots";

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
  roles: RoleDefinition[];
  permissions: Array<{ code: PermissionCode; group: string; descVi: string; descEn: string }>;
  role_permissions: Record<string, PermissionCode[]>;
  users: StaffUser[];
  pending_users: StaffUser[];
  warehouses: WarehouseSummary[];
}

interface OverviewPayload {
  actor: {
    kind: "SYSADMIN" | "USERS_MANAGE";
    name: string;
    email: string | null;
    username?: string | null;
    must_change_password?: boolean;
    session_version?: number | null;
  };
  counts: {
    pending_users: number;
    active_users: number;
    suspended_users: number;
    rejected_users: number;
    roles: number;
    custom_roles?: number;
    permissions: number;
    config_keys: number;
    recent_audit_logs: number;
    recent_job_runs: number;
  };
  schedule: EodJobScheduleConfig;
}

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour12: false });
}

function fmtMoney(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return `${Math.round(v).toLocaleString("vi-VN")} đ`;
}

export function SysAdminPortal({ initialActor }: { initialActor: InitialSysAdminActor }) {
  const [section, setSection] = useState<SysAdminSection>("users");
  const [usersTab, setUsersTab] = useState<"accounts" | "matrix">("accounts");
  const [supportTab, setSupportTab] = useState<SupportSubTab>("nxt");
  const [auditTab, setAuditTab] = useState<"logs" | "jobs">("logs");
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loading, setLoading] = useState(true);

  const [overview, setOverview] = useState<OverviewPayload | null>(null);
  const [rbac, setRbac] = useState<RbacMetadataPayload | null>(null);
  const [configEntries, setConfigEntries] = useState<SysConfigEntry[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [jobRuns, setJobRuns] = useState<InventoryJobRun[]>([]);

  // Technical Support Read-Only state (loaded on demand when entering Support tab)
  const [supportLoading, setSupportLoading] = useState(false);
  const [supportNxt, setSupportNxt] = useState<NxtRowFull[]>([]);
  const [supportProducts, setSupportProducts] = useState<PublicProduct[]>([]);
  const [supportOrders, setSupportOrders] = useState<OrderRecord[]>([]);
  const [supportInbound, setSupportInbound] = useState<InventoryDocumentRecord[]>([]);
  const [supportOutbound, setSupportOutbound] = useState<InventoryDocumentRecord[]>([]);
  const [supportDisposals, setSupportDisposals] = useState<{
    holds: DisposalHoldReport;
    odd_lots: OddLotDisposalOverview;
  } | null>(null);
  const [supportSnapshots, setSupportSnapshots] = useState<DailyInventorySnapshot[]>([]);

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

  // Create custom role form
  const [showCreateRole, setShowCreateRole] = useState(false);
  const [newRoleForm, setNewRoleForm] = useState<{
    role_code: string;
    display_name_vi: string;
    description: string;
    permissions: PermissionCode[];
  }>({
    role_code: "",
    display_name_vi: "",
    description: "",
    permissions: ["products.view", "nxt.view_qty"],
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
  const [auditFilter, setAuditFilter] = useState<{
    actor_type: "" | AuditActorType;
    action_type: string;
    entity_table: string;
    q: string;
  }>({ actor_type: "", action_type: "", entity_table: "", q: "" });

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
    }, 3800);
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
      if (auditFilter.actor_type) params.set("actor_type", auditFilter.actor_type);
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

  const loadSupportTab = useCallback(
    async (tab: SupportSubTab) => {
      setSupportLoading(true);
      try {
        if (tab === "nxt") {
          const rows = await sysFetch<NxtRowFull[]>("support/nxt");
          setSupportNxt(rows);
        } else if (tab === "products") {
          const rows = await sysFetch<PublicProduct[]>("support/products?include_archived=true");
          setSupportProducts(rows);
        } else if (tab === "orders") {
          const rows = await sysFetch<OrderRecord[]>("support/orders");
          setSupportOrders(rows);
        } else if (tab === "docs") {
          const [inb, out] = await Promise.all([
            sysFetch<InventoryDocumentRecord[]>("support/inbound"),
            sysFetch<InventoryDocumentRecord[]>("support/outbound"),
          ]);
          setSupportInbound(inb);
          setSupportOutbound(out);
        } else if (tab === "disposals_snapshots") {
          const [disp, snaps] = await Promise.all([
            sysFetch<{ holds: DisposalHoldReport; odd_lots: OddLotDisposalOverview }>("support/disposal-holds"),
            sysFetch<DailyInventorySnapshot[]>("support/snapshots"),
          ]);
          setSupportDisposals(disp);
          setSupportSnapshots(snaps);
        }
        void loadAuditLogs();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : "Không thể tải dữ liệu hỗ trợ kỹ thuật.", "err");
      } finally {
        setSupportLoading(false);
      }
    },
    [loadAuditLogs, showNotice, sysFetch],
  );

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    void loadAuditLogs();
  }, [loadAuditLogs]);

  useEffect(() => {
    if (section === "support") {
      void loadSupportTab(supportTab);
    }
  }, [section, supportTab, loadSupportTab]);

  const allRoles = useMemo(() => rbac?.roles ?? [], [rbac?.roles]);

  const roleLabelByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of allRoles) {
      map.set(r.key, r.labelVi);
    }
    return map;
  }, [allRoles]);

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

  // Governance Actions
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
      showNotice(`Đã phê duyệt ${u.full_name} (${roleLabelByKey.get(draft.role) ?? draft.role}).`);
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
        `Đã đổi vai trò sang ${roleLabelByKey.get(newRole) ?? newRole} — phiên làm việc cập nhật (v${updated.session_version}).`,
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
      showNotice(
        `Đã ${granted ? "cấp" : "thu hồi"} quyền ${code} cho ${roleLabelByKey.get(roleKey) ?? roleKey} (tăng session_version & ghi audit log).`,
      );
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể cập nhật quyền.", "err");
    }
  };

  const handleCreateRole = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const created = await sysFetch<RoleDefinition & { permissions: PermissionCode[] }>("roles", {
        method: "POST",
        body: JSON.stringify({
          role_code: newRoleForm.role_code.trim().toUpperCase(),
          display_name_vi: newRoleForm.display_name_vi.trim(),
          description: newRoleForm.description.trim() || null,
          permissions: newRoleForm.permissions,
        }),
      });
      showNotice(`Đã tạo vai trò tùy chỉnh ${created.key} (${created.permissions.length} quyền).`);
      setNewRoleForm({
        role_code: "",
        display_name_vi: "",
        description: "",
        permissions: ["products.view", "nxt.view_qty"],
      });
      setShowCreateRole(false);
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Tạo vai trò mới thất bại.", "err");
    }
  };

  const handleDeleteRole = async (role: RoleDefinition) => {
    try {
      await sysFetch(`roles/${role.key}`, { method: "DELETE" });
      showNotice(`Đã xóa vai trò tùy chỉnh ${role.key}.`);
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể xóa vai trò.", "err");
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

  const handleConfirmInboundFromPortal = async (docId: string, docNo: string) => {
    try {
      await sysFetch(`inbound/${docId}/confirm`, { method: "POST", body: JSON.stringify({}) });
      showNotice(`Đã xác nhận phiếu nhập ${docNo} và ghi vào inventory_audit_logs.`);
      await Promise.all([loadSupportTab("docs"), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Xác nhận phiếu nhập thất bại.", "err");
    }
  };

  const handleConfirmOutboundFromPortal = async (docId: string, docNo: string) => {
    try {
      await sysFetch(`outbound/${docId}/confirm`, { method: "POST", body: JSON.stringify({}) });
      showNotice(`Đã xác nhận phiếu xuất ${docNo} và ghi vào inventory_audit_logs.`);
      await Promise.all([loadSupportTab("docs"), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Xác nhận phiếu xuất thất bại.", "err");
    }
  };

  const handleRunEodFromPortal = async () => {
    try {
      const res = await sysFetch<{ start_date: string; end_date: string; snapshots_upserted: number }>(
        "jobs/eod-recalc",
        { method: "POST", body: JSON.stringify({}) },
      );
      showNotice(
        `Đã chạy job chốt sổ (${res.start_date} → ${res.end_date}, ${res.snapshots_upserted} snapshots) & ghi audit log.`,
      );
      await Promise.all([loadAll(), loadSupportTab("disposals_snapshots"), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Chạy job chốt sổ thất bại.", "err");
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
              Route độc lập <code>/sysadmin</code> · Toàn quyền Vận hành kho &amp; Cấu hình hệ thống · Vai trò động · Tracking Audit Log đầy đủ (UTC+7)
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
            Quản trị & Hỗ trợ kỹ thuật
          </div>

          <button
            type="button"
            className={`nav-btn ${section === "users" ? "active" : ""}`}
            onClick={() => setSection("users")}
          >
            <span>Tài khoản & Vai trò động</span>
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
            className={`nav-btn ${section === "support" ? "active" : ""}`}
            onClick={() => setSection("support")}
          >
            <span>Nghiệp vụ kho (Toàn quyền)</span>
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
              Toàn quyền &amp; Tracking Audit Log
            </div>
            <code>sysadmin</code> có đầy đủ quyền vận hành kho, đơn hàng, nhập/xuất, giá vốn, snapshot và cấu hình hệ thống (ẩn khỏi danh sách nhân sự nghiệp vụ). Mọi thao tác đọc/ghi/duyệt đều ghi đầy đủ vào <code>inventory_audit_logs</code> kèm IP &amp; UTC+7.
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

          {/* Governance KPI strip */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))",
              gap: 12,
              marginBottom: 18,
            }}
          >
            <div style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 600 }}>Chờ phê duyệt (Gmail)</div>
              <div className="kpi-value" style={{ fontSize: 24, fontWeight: 800, color: "#b45309", marginTop: 4 }}>
                {overview?.counts.pending_users ?? 0}
              </div>
            </div>
            <div style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 600 }}>Tài khoản hoạt động</div>
              <div className="kpi-value" style={{ fontSize: 24, fontWeight: 800, color: "#047857", marginTop: 4 }}>
                {overview?.counts.active_users ?? 0}
              </div>
            </div>
            <div style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 600 }}>Vai trò RBAC (Hệ thống / Tùy chỉnh)</div>
              <div className="kpi-value" style={{ fontSize: 22, fontWeight: 800, color: "#1b498e", marginTop: 4 }}>
                {overview?.counts.roles ?? allRoles.length}
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--muted)", marginLeft: 6 }}>
                  ({overview?.counts.custom_roles ?? 0} tùy chỉnh)
                </span>
              </div>
            </div>
            <div style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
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

          {/* SECTION 1: USERS, CUSTOM ROLES & RBAC MATRIX */}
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
                    Ma trận RBAC & Vai trò động ({allRoles.length} vai trò × 26 quyền)
                  </button>
                </div>

                {usersTab === "accounts" ? (
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => setShowCreateUser((v) => !v)}
                  >
                    {showCreateUser ? "Đóng form thêm nhân sự" : "+ Thêm nhân sự"}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => setShowCreateRole((v) => !v)}
                  >
                    {showCreateRole ? "Đóng form tạo vai trò" : "+ Tạo vai trò mới"}
                  </button>
                )}
              </div>

              {usersTab === "accounts" && showCreateUser && (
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
                      {allRoles.map((r) => (
                        <option key={r.key} value={r.key}>
                          {r.labelVi} ({r.key})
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
                                      {allRoles.map((r) => (
                                        <option key={r.key} value={r.key}>
                                          {r.labelVi} ({r.key})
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
                        Danh sách nhân sự nghiệp vụ & Kiểm soát phiên real-time ({managedUsers.length})
                      </strong>
                      <span style={{ fontSize: 12, color: "var(--muted)" }}>
                        Tài khoản hạ tầng <code>sysadmin</code> được ẩn khỏi danh sách nhân sự nghiệp vụ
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
                                  {allRoles.map((r) => (
                                    <option key={r.key} value={r.key}>
                                      {r.labelVi} ({r.key})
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
                <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                  {showCreateRole && (
                    <form
                      onSubmit={(e) => void handleCreateRole(e)}
                      style={{
                        background: "#fff",
                        border: "1px solid #93c5fd",
                        borderRadius: 12,
                        padding: 18,
                        display: "flex",
                        flexDirection: "column",
                        gap: 14,
                      }}
                    >
                      <div>
                        <strong style={{ color: "var(--navy)", fontSize: 15 }}>
                          Tạo vai trò tùy chỉnh (Custom Role) mới
                        </strong>
                        <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                          Chọn các mã quyền nguyên tử trong bộ 26 quyền chuẩn. Vai trò mới có thể gán ngay cho nhân sự.
                        </div>
                      </div>

                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
                        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12.5, fontWeight: 600 }}>
                          Mã vai trò (<code>role_code</code>)
                          <input
                            required
                            value={newRoleForm.role_code}
                            onChange={(e) =>
                              setNewRoleForm((f) => ({
                                ...f,
                                role_code: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, ""),
                              }))
                            }
                            placeholder="VD: KHO_CAT_VAI"
                            style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                          />
                        </label>
                        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12.5, fontWeight: 600 }}>
                          Tên hiển thị tiếng Việt
                          <input
                            required
                            value={newRoleForm.display_name_vi}
                            onChange={(e) => setNewRoleForm((f) => ({ ...f, display_name_vi: e.target.value }))}
                            placeholder="VD: Tổ trưởng cắt vải"
                            style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                          />
                        </label>
                        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12.5, fontWeight: 600 }}>
                          Mô tả nhiệm vụ
                          <input
                            value={newRoleForm.description}
                            onChange={(e) => setNewRoleForm((f) => ({ ...f, description: e.target.value }))}
                            placeholder="Mô tả phạm vi quyền của vai trò..."
                            style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                          />
                        </label>
                      </div>

                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 10 }}>
                        {groupedPermissions.map(([groupName, permList]) => (
                          <div
                            key={groupName}
                            style={{
                              border: "1px solid var(--border)",
                              borderRadius: 8,
                              padding: 10,
                              background: "#f9fafb",
                            }}
                          >
                            <div style={{ fontWeight: 700, fontSize: 12, color: "var(--navy)", marginBottom: 6 }}>
                              {groupName}
                            </div>
                            {permList.map((p) => {
                              const checked = newRoleForm.permissions.includes(p.code);
                              return (
                                <label
                                  key={p.code}
                                  style={{
                                    display: "flex",
                                    alignItems: "flex-start",
                                    gap: 7,
                                    fontSize: 12,
                                    marginBottom: 4,
                                    cursor: "pointer",
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      setNewRoleForm((prev) => ({
                                        ...prev,
                                        permissions: e.target.checked
                                          ? Array.from(new Set([...prev.permissions, p.code]))
                                          : prev.permissions.filter((x) => x !== p.code),
                                      }));
                                    }}
                                  />
                                  <span>
                                    <code>{p.code}</code> — {p.descVi}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        ))}
                      </div>

                      <div style={{ display: "flex", gap: 10 }}>
                        <button type="submit" className="btn-primary">
                          Lưu vai trò mới ({newRoleForm.permissions.length} quyền)
                        </button>
                        <button type="button" className="btn-secondary" onClick={() => setShowCreateRole(false)}>
                          Hủy
                        </button>
                      </div>
                    </form>
                  )}

                  {/* Roles Catalog with System/Custom Delete Guard */}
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
                        Danh mục Vai trò ({allRoles.length}) — Chặn xóa vai trò Hệ thống hoặc đang có nhân sự sử dụng
                      </strong>
                    </div>
                    <div style={{ overflowX: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse" }}>
                        <thead>
                          <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                            <th style={{ padding: "9px 12px" }}>Mã vai trò</th>
                            <th style={{ padding: "9px 12px" }}>Tên hiển thị & Mô tả</th>
                            <th style={{ padding: "9px 12px" }}>Loại</th>
                            <th style={{ padding: "9px 12px", textAlign: "right" }}>Số quyền</th>
                            <th style={{ padding: "9px 12px", textAlign: "right" }}>Nhân sự</th>
                            <th style={{ padding: "9px 12px", textAlign: "right" }}>Thao tác</th>
                          </tr>
                        </thead>
                        <tbody>
                          {allRoles.map((role, idx) => {
                            const permCount = (rbac.role_permissions[role.key] ?? []).length;
                            const userCount = role.userCount ?? 0;
                            const canDelete = !role.isSystem && userCount === 0;
                            return (
                              <tr
                                key={role.key}
                                style={{
                                  borderTop: "1px solid var(--border)",
                                  background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff",
                                }}
                              >
                                <td style={{ padding: "9px 12px" }}>
                                  <code style={{ fontWeight: 700 }}>{role.key}</code>
                                </td>
                                <td style={{ padding: "9px 12px" }}>
                                  <div style={{ fontWeight: 700 }}>{role.labelVi}</div>
                                  {role.description && (
                                    <div style={{ fontSize: 12, color: "var(--muted)" }}>{role.description}</div>
                                  )}
                                </td>
                                <td style={{ padding: "9px 12px" }}>
                                  <span
                                    style={{
                                      display: "inline-block",
                                      padding: "2px 8px",
                                      borderRadius: 999,
                                      fontSize: 11,
                                      fontWeight: 700,
                                      background: role.isSystem ? "#eef2f7" : "#ecfdf5",
                                      color: role.isSystem ? "#1b498e" : "#047857",
                                    }}
                                  >
                                    {role.isSystem ? "Hệ thống" : "Tùy chỉnh"}
                                  </span>
                                </td>
                                <td className="tabular" style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700 }}>
                                  {permCount} / 26
                                </td>
                                <td className="tabular" style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700 }}>
                                  {userCount}
                                </td>
                                <td style={{ padding: "9px 12px", textAlign: "right" }}>
                                  <button
                                    type="button"
                                    className="btn-secondary"
                                    disabled={!canDelete}
                                    title={
                                      role.isSystem
                                        ? "Không thể xóa vai trò hệ thống mặc định"
                                        : userCount > 0
                                          ? "Không thể xóa vai trò đang có nhân sự sử dụng"
                                          : "Xóa vai trò tùy chỉnh"
                                    }
                                    onClick={() => void handleDeleteRole(role)}
                                  >
                                    Xóa
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>

                  {/* Full Dynamic RBAC Matrix */}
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
                        Ma trận 26 quyền nguyên tử × {allRoles.length} vai trò (đổi quyền tự động tăng session_version & ghi audit log)
                      </strong>
                    </div>
                    <div style={{ overflowX: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse" }}>
                        <thead>
                          <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                            <th style={{ padding: "10px 12px", minWidth: 260 }}>Mã quyền & Mô tả</th>
                            {allRoles.map((r) => (
                              <th key={r.key} style={{ padding: "10px 10px", textAlign: "center", fontSize: 12 }}>
                                <div>{r.labelVi}</div>
                                <code style={{ fontSize: 10.5, fontWeight: 600 }}>{r.key}</code>
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {groupedPermissions.map(([groupName, permList]) => (
                            <React.Fragment key={groupName}>
                              <tr style={{ background: "#f8fafc" }}>
                                <td
                                  colSpan={1 + allRoles.length}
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
                                  {allRoles.map((r) => {
                                    const checked = (rbac.role_permissions[r.key] ?? []).includes(perm.code);
                                    const locked = r.key === "OWNER" && perm.code === "users.manage";
                                    return (
                                      <td key={r.key} style={{ padding: "8px 10px", textAlign: "center" }}>
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          disabled={locked}
                                          onChange={(e) => void handleTogglePermission(r.key, perm.code, e.target.checked)}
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
                </div>
              )}
            </div>
          )}

          {/* SECTION 2: FULL BUSINESS OPERATIONS & TECHNICAL SUPPORT (FULL ACCESS + FULL AUDIT LOG) */}
          {section === "support" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div
                style={{
                  background: "#ecfdf5",
                  border: "1px solid #6ee7b7",
                  borderRadius: 12,
                  padding: "12px 16px",
                  color: "#065f46",
                  fontSize: 13,
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                }}
              >
                <div>
                  <strong>Toàn quyền Vận hành &amp; Hỗ trợ (SYSADMIN Full Access):</strong> Tài khoản <code>sysadmin</code> có đầy đủ quyền đọc/ghi/duyệt trên kho, đơn hàng, nhập/xuất, giá vốn, khu chờ hủy và snapshot. Mọi thao tác đều được ghi đầy đủ vào <code>inventory_audit_logs</code> kèm <code>actor_type = SYSADMIN</code>, IP và thời gian UTC+7.
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ whiteSpace: "nowrap" }}
                  onClick={() => void handleRunEodFromPortal()}
                >
                  Chạy Job Chốt sổ &amp; Snapshot
                </button>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                {(
                  [
                    ["nxt", "Báo cáo NXT & Giá vốn"],
                    ["products", "SKU & Tồn kho"],
                    ["orders", "Đơn hàng"],
                    ["docs", "Phiếu Nhập / Xuất"],
                    ["disposals_snapshots", "Khu chờ hủy & Snapshot"],
                  ] as Array<[SupportSubTab, string]>
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={supportTab === key ? "btn-primary" : "btn-secondary"}
                    onClick={() => setSupportTab(key)}
                  >
                    {label}
                  </button>
                ))}
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ marginLeft: "auto" }}
                  onClick={() => void loadSupportTab(supportTab)}
                >
                  Tải lại dữ liệu
                </button>
              </div>

              {supportLoading ? (
                <div style={{ padding: 20, background: "#fff", borderRadius: 12, border: "1px solid var(--border)" }}>
                  Đang tải dữ liệu nghiệp vụ ở chế độ chỉ đọc...
                </div>
              ) : (
                <>
                  {supportTab === "nxt" && (
                    <section style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                      <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
                        <strong style={{ color: "var(--navy)" }}>Báo cáo Nhập – Xuất – Tồn & Giá vốn ({supportNxt.length} SKU — Chỉ đọc)</strong>
                      </div>
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse" }}>
                          <thead>
                            <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                              <th style={{ padding: "9px 10px" }}>SKU</th>
                              <th style={{ padding: "9px 10px" }}>Tên sản phẩm</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Đầu kỳ</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Nhập</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Xuất</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Cuối kỳ</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Giá vốn BQ</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Giá trị cuối kỳ</th>
                            </tr>
                          </thead>
                          <tbody>
                            {supportNxt.map((row, idx) => (
                              <tr key={row.product_id} style={{ borderTop: "1px solid var(--border)", background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff" }}>
                                <td style={{ padding: "8px 10px", fontWeight: 700 }}>{row.sku_code}</td>
                                <td style={{ padding: "8px 10px" }}>{row.product_name}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>{row.opening_qty}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>{row.inbound_qty}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>{row.outbound_qty}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700 }}>{row.closing_qty}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>{fmtMoney(row.unit_cost)}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700 }}>{fmtMoney(row.closing_val)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}

                  {supportTab === "products" && (
                    <section style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                      <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
                        <strong style={{ color: "var(--navy)" }}>Danh mục SKU, Tồn kho & Giá vốn ({supportProducts.length} — Chỉ đọc)</strong>
                      </div>
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse" }}>
                          <thead>
                            <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                              <th style={{ padding: "9px 10px" }}>SKU / Khổ</th>
                              <th style={{ padding: "9px 10px" }}>Tên hàng</th>
                              <th style={{ padding: "9px 10px" }}>Vị trí</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Tồn vật lý</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Tồn tạm giữ</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Chờ hủy</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Giá vốn BQ</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Giá bán</th>
                            </tr>
                          </thead>
                          <tbody>
                            {supportProducts.map((p, idx) => (
                              <tr key={p.id} style={{ borderTop: "1px solid var(--border)", background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff" }}>
                                <td style={{ padding: "8px 10px", fontWeight: 700 }}>
                                  {p.sku_code} {p.width_cm ? `(${p.width_cm}cm)` : ""}
                                </td>
                                <td style={{ padding: "8px 10px" }}>{p.name}</td>
                                <td style={{ padding: "8px 10px" }}><code>{p.location_code}</code></td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700 }}>{p.on_hand_qty} {p.unit}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>{p.reserved_qty}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>{p.damaged_qty}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>{fmtMoney(p.avg_cost_price)}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>{fmtMoney(p.sale_price)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}

                  {supportTab === "orders" && (
                    <section style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                      <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
                        <strong style={{ color: "var(--navy)" }}>Danh sách Đơn hàng ({supportOrders.length} — Chỉ đọc)</strong>
                      </div>
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse" }}>
                          <thead>
                            <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                              <th style={{ padding: "9px 10px" }}>Mã đơn</th>
                              <th style={{ padding: "9px 10px" }}>Ngày</th>
                              <th style={{ padding: "9px 10px" }}>Khách hàng</th>
                              <th style={{ padding: "9px 10px" }}>Trạng thái đơn</th>
                              <th style={{ padding: "9px 10px" }}>Thanh toán</th>
                              <th style={{ padding: "9px 10px", textAlign: "right" }}>Tổng tiền</th>
                            </tr>
                          </thead>
                          <tbody>
                            {supportOrders.map((o, idx) => (
                              <tr key={o.id} style={{ borderTop: "1px solid var(--border)", background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff" }}>
                                <td style={{ padding: "8px 10px", fontWeight: 700 }}>{o.order_no}</td>
                                <td className="tabular" style={{ padding: "8px 10px" }}>{o.order_date}</td>
                                <td style={{ padding: "8px 10px" }}>{o.customer_name} · {o.customer_phone}</td>
                                <td style={{ padding: "8px 10px" }}>{o.order_status}</td>
                                <td style={{ padding: "8px 10px" }}>{o.payment_status}</td>
                                <td className="tabular" style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700 }}>{fmtMoney(o.total_amount)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}

                  {supportTab === "docs" && (
                    <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 14 }}>
                      <section style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                        <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
                          <strong style={{ color: "var(--navy)" }}>Phiếu nhập kho ({supportInbound.length} — Chỉ đọc)</strong>
                        </div>
                        <div style={{ overflowX: "auto" }}>
                          <table style={{ width: "100%", borderCollapse: "collapse" }}>
                            <thead>
                              <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                                <th style={{ padding: "9px 10px" }}>Số phiếu</th>
                                <th style={{ padding: "9px 10px" }}>Ngày</th>
                                <th style={{ padding: "9px 10px" }}>NCC</th>
                                <th style={{ padding: "9px 10px" }}>Trạng thái</th>
                                <th style={{ padding: "9px 10px" }}>Chi tiết (SL × Đơn giá nhập)</th>
                                <th style={{ padding: "9px 10px", textAlign: "right" }}>Thao tác</th>
                              </tr>
                            </thead>
                            <tbody>
                              {supportInbound.map((d, idx) => (
                                <tr key={d.id} style={{ borderTop: "1px solid var(--border)", background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff" }}>
                                  <td style={{ padding: "8px 10px", fontWeight: 700 }}>{d.document_no}</td>
                                  <td className="tabular" style={{ padding: "8px 10px" }}>{d.doc_date}</td>
                                  <td style={{ padding: "8px 10px" }}>{d.supplier_name || d.supplier_code || "—"}</td>
                                  <td style={{ padding: "8px 10px" }}>{d.doc_status}</td>
                                  <td style={{ padding: "8px 10px", fontSize: 12 }}>
                                    {d.items.map((it) => `${it.sku_code}: ${it.qty}${it.unit} × ${fmtMoney(it.unit_cost)}`).join(" | ")}
                                  </td>
                                  <td style={{ padding: "8px 10px", textAlign: "right" }}>
                                    {d.doc_status === "NEW" ? (
                                      <button
                                        type="button"
                                        className="btn-primary"
                                        style={{ padding: "4px 10px", fontSize: 12 }}
                                        onClick={() => void handleConfirmInboundFromPortal(d.id, d.document_no)}
                                      >
                                        Xác nhận nhập
                                      </button>
                                    ) : (
                                      <span style={{ fontSize: 12, color: "var(--muted)" }}>—</span>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </section>

                      <section style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                        <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
                          <strong style={{ color: "var(--navy)" }}>Phiếu xuất kho ({supportOutbound.length} — Chỉ đọc)</strong>
                        </div>
                        <div style={{ overflowX: "auto" }}>
                          <table style={{ width: "100%", borderCollapse: "collapse" }}>
                            <thead>
                              <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                                <th style={{ padding: "9px 10px" }}>Số phiếu</th>
                                <th style={{ padding: "9px 10px" }}>Ngày</th>
                                <th style={{ padding: "9px 10px" }}>Lý do / Người nhận</th>
                                <th style={{ padding: "9px 10px" }}>Trạng thái</th>
                                <th style={{ padding: "9px 10px" }}>Chi tiết SKU</th>
                                <th style={{ padding: "9px 10px", textAlign: "right" }}>Thao tác</th>
                              </tr>
                            </thead>
                            <tbody>
                              {supportOutbound.map((d, idx) => (
                                <tr key={d.id} style={{ borderTop: "1px solid var(--border)", background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff" }}>
                                  <td style={{ padding: "8px 10px", fontWeight: 700 }}>{d.document_no}</td>
                                  <td className="tabular" style={{ padding: "8px 10px" }}>{d.doc_date}</td>
                                  <td style={{ padding: "8px 10px" }}>{d.outbound_reason} · {d.receiver_name || "—"}</td>
                                  <td style={{ padding: "8px 10px" }}>{d.doc_status}</td>
                                  <td style={{ padding: "8px 10px", fontSize: 12 }}>
                                    {d.items.map((it) => `${it.sku_code}: ${it.qty}${it.unit}`).join(" | ")}
                                  </td>
                                  <td style={{ padding: "8px 10px", textAlign: "right" }}>
                                    {d.doc_status === "NEW" ? (
                                      <button
                                        type="button"
                                        className="btn-primary"
                                        style={{ padding: "4px 10px", fontSize: 12 }}
                                        onClick={() => void handleConfirmOutboundFromPortal(d.id, d.document_no)}
                                      >
                                        Xác nhận xuất
                                      </button>
                                    ) : (
                                      <span style={{ fontSize: 12, color: "var(--muted)" }}>—</span>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </section>
                    </div>
                  )}

                  {supportTab === "disposals_snapshots" && (
                    <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 14 }}>
                      <section style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
                        <strong style={{ color: "var(--navy)" }}>Khu chờ hủy & Vải lẻ &lt; 1m (Chỉ đọc)</strong>
                        {supportDisposals && (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 16, marginTop: 10, fontSize: 13 }}>
                            <span>Chờ hủy: <strong className="tabular">{supportDisposals.holds.summary.pending_hold_qty}m</strong> ({fmtMoney(supportDisposals.holds.summary.pending_hold_value)})</span>
                            <span>Đã hủy: <strong className="tabular">{supportDisposals.holds.summary.disposed_qty}m</strong> ({fmtMoney(supportDisposals.holds.summary.disposed_value)})</span>
                            <span>Đề xuất vải lẻ &lt; 1m: <strong className="tabular">{supportDisposals.odd_lots.suggestions.length} SKU</strong></span>
                          </div>
                        )}
                      </section>

                      <section style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
                        <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
                          <strong style={{ color: "var(--navy)" }}>Snapshot tồn đầu/cuối kỳ NXT ({supportSnapshots.length} — Chỉ đọc)</strong>
                        </div>
                        <div style={{ overflowX: "auto" }}>
                          <table style={{ width: "100%", borderCollapse: "collapse" }}>
                            <thead>
                              <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                                <th style={{ padding: "9px 10px" }}>Ngày</th>
                                <th style={{ padding: "9px 10px" }}>SKU</th>
                                <th style={{ padding: "9px 10px", textAlign: "right" }}>Đầu kỳ</th>
                                <th style={{ padding: "9px 10px", textAlign: "right" }}>Nhập / Xuất</th>
                                <th style={{ padding: "9px 10px", textAlign: "right" }}>Cuối kỳ</th>
                                <th style={{ padding: "9px 10px", textAlign: "right" }}>Giá vốn</th>
                                <th style={{ padding: "9px 10px" }}>Dirty</th>
                              </tr>
                            </thead>
                            <tbody>
                              {supportSnapshots.length === 0 ? (
                                <tr>
                                  <td colSpan={7} style={{ padding: 16, textAlign: "center", color: "var(--muted)" }}>
                                    Chưa có snapshot cuối ngày nào.
                                  </td>
                                </tr>
                              ) : (
                                supportSnapshots.map((s, idx) => (
                                  <tr key={s.id} style={{ borderTop: "1px solid var(--border)", background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff" }}>
                                    <td className="tabular" style={{ padding: "8px 10px" }}>{s.snapshot_date}</td>
                                    <td style={{ padding: "8px 10px", fontWeight: 700 }}>{s.sku_code}</td>
                                    <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>{s.opening_qty}</td>
                                    <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>+{s.inbound_qty} / -{s.outbound_qty}</td>
                                    <td className="tabular" style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700 }}>{s.closing_qty}</td>
                                    <td className="tabular" style={{ padding: "8px 10px", textAlign: "right" }}>{fmtMoney(s.unit_cost)}</td>
                                    <td style={{ padding: "8px 10px" }}>{s.is_dirty ? "Cần tính lại" : "Sạch"}</td>
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </section>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* SECTION 3: SYS_CONFIG MANAGEMENT */}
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

                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 14 }}>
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

              <section style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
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
                        <th style={{ padding: "10px 12px", textAlign: "right" }}>Cập nhật lúc (UTC+7)</th>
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
                          <td style={{ padding: "9px 12px" }}><code style={{ fontWeight: 700 }}>{entry.config_key}</code></td>
                          <td className="tabular" style={{ padding: "9px 12px", fontWeight: 700, color: "#1b498e" }}>{entry.config_value}</td>
                          <td style={{ padding: "9px 12px", color: "var(--muted)", fontSize: 13 }}>{entry.description || "—"}</td>
                          <td className="tabular" style={{ padding: "9px 12px", textAlign: "right", fontSize: 12 }}>{fmtDateTime(entry.updated_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}

          {/* SECTION 4: READ-ONLY AUDIT LOGS (WITH ACTOR_TYPE, IP, UTC+7) & JOB RUNS */}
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
                  Chế độ CHỈ ĐỌC · Ghi đầy đủ actor_type, IP & thời gian UTC+7
                </span>
              </div>

              {auditTab === "logs" && (
                <section style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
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
                    <select
                      value={auditFilter.actor_type}
                      onChange={(e) => setAuditFilter((f) => ({ ...f, actor_type: e.target.value as "" | AuditActorType }))}
                      style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    >
                      <option value="">Mọi actor_type</option>
                      <option value="SYSADMIN">SYSADMIN (Hạ tầng / Hỗ trợ)</option>
                      <option value="BUSINESS_USER">BUSINESS_USER (Nhân sự)</option>
                    </select>
                    <input
                      value={auditFilter.q}
                      onChange={(e) => setAuditFilter((f) => ({ ...f, q: e.target.value }))}
                      placeholder="Tìm action_type, bảng, IP, lý do..."
                      style={{ flex: "1 1 200px", padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                    <select
                      value={auditFilter.entity_table}
                      onChange={(e) => setAuditFilter((f) => ({ ...f, entity_table: e.target.value }))}
                      style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    >
                      <option value="">Tất cả bảng</option>
                      <option value="roles">roles</option>
                      <option value="role_permissions">role_permissions</option>
                      <option value="inventory_users">inventory_users</option>
                      <option value="inventory_sysadmin_accounts">inventory_sysadmin_accounts</option>
                      <option value="sys_config">sys_config</option>
                      <option value="nxt_report">nxt_report</option>
                      <option value="products">products</option>
                      <option value="orders">orders</option>
                      <option value="inventory_documents">inventory_documents</option>
                    </select>
                    <button type="button" className="btn-secondary" onClick={() => void loadAuditLogs()}>
                      Lọc nhật ký
                    </button>
                  </div>

                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <thead>
                        <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                          <th style={{ padding: "10px 12px" }}>Thời điểm (UTC+7)</th>
                          <th style={{ padding: "10px 12px" }}>actor_type / IP</th>
                          <th style={{ padding: "10px 12px" }}>Hành động</th>
                          <th style={{ padding: "10px 12px" }}>Bảng / Đối tượng</th>
                          <th style={{ padding: "10px 12px" }}>Lý do & Chi tiết</th>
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
                                {log.occurred_at_vn ?? fmtDateTime(log.occurred_at)}
                              </td>
                              <td style={{ padding: "9px 12px", fontSize: 12 }}>
                                <span
                                  style={{
                                    display: "inline-block",
                                    padding: "2px 8px",
                                    borderRadius: 999,
                                    fontSize: 11,
                                    fontWeight: 700,
                                    background: log.actor_type === "SYSADMIN" ? "#fef3c7" : "#eef2f7",
                                    color: log.actor_type === "SYSADMIN" ? "#92400e" : "#1b498e",
                                  }}
                                >
                                  {log.actor_type ?? log.user_role}
                                </span>
                                <div className="tabular" style={{ fontSize: 11, color: "var(--muted)", marginTop: 2 }}>
                                  IP: {log.ip_address || "—"}
                                </div>
                              </td>
                              <td style={{ padding: "9px 12px" }}>
                                <code style={{ fontWeight: 700, fontSize: 12 }}>{log.action_type}</code>
                              </td>
                              <td style={{ padding: "9px 12px", fontSize: 12.5 }}>
                                <div>{log.entity_table}</div>
                                <div style={{ fontSize: 11, color: "var(--muted)" }}>{log.entity_id}</div>
                              </td>
                              <td style={{ padding: "9px 12px", fontSize: 12 }}>
                                {log.reason && <div style={{ fontWeight: 600, marginBottom: 4 }}>{log.reason}</div>}
                                {(log.old_values || log.new_values) && (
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
                <section style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden" }}>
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
                          <th style={{ padding: "10px 12px" }}>Bắt đầu / Kết thúc (UTC+7)</th>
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
                                  <div style={{ fontSize: 11.5, color: "#be123c", marginTop: 2 }}>{run.error_message}</div>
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
                                      run.status === "COMPLETED" ? "#ecfdf5" : run.status === "FAILED" ? "#fef2f2" : "#fffbeb",
                                    color:
                                      run.status === "COMPLETED" ? "#047857" : run.status === "FAILED" ? "#be123c" : "#b45309",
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

          {/* SECTION 5: CHANGE SYSADMIN PASSWORD */}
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

              <form onSubmit={(e) => void handleChangePassword(e)} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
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
