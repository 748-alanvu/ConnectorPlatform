"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AuditActorType,
  AuditLogEntry,
  DemoCleanupResult,
  DemoDataPreview,
  DemoLockUpdateResult,
  DemoSeedResult,
  DemoTableCounts,
  InventoryJobRun,
  MenuKey,
  MenuVisibilityItem,
  MenuVisibilityMap,
  NotificationEventType,
  NotificationRoleMatrix,
  NotificationRulesPayload,
  PermissionCode,
  RoleDefinition,
  RoleKey,
  StaffUser,
  SysConfigEntry,
  WarehouseSummary,
} from "@connector-platform/inventory";
import { InlineUpdatingIndicator, TableSkeleton } from "./TableSkeleton";
import { inventoryListCache } from "@/lib/client-list-cache";

type SysAdminSection = "users" | "menu" | "config" | "demo" | "audit" | "security";

const DEMO_TABLE_LABELS: ReadonlyArray<{ key: keyof DemoTableCounts; label: string; table: string }> = [
  { key: "products", label: "Sản phẩm (SKU)", table: "products" },
  { key: "storage_locations", label: "Vị trí kho", table: "storage_locations" },
  { key: "stock_balances", label: "Tồn kho theo vị trí", table: "stock_balances" },
  { key: "orders", label: "Đơn hàng", table: "orders" },
  { key: "order_items", label: "Dòng sản phẩm đơn hàng", table: "order_items" },
  { key: "inventory_documents", label: "Phiếu nhập / xuất kho (GRN/GIN)", table: "inventory_documents" },
  { key: "inventory_document_items", label: "Dòng chi tiết phiếu kho", table: "inventory_document_items" },
  { key: "stock_movements", label: "Sổ cái biến động kho", table: "stock_movements" },
  { key: "disposal_hold_lots", label: "Khu chờ hủy vải lẻ (DISPOSAL_HOLD)", table: "disposal_hold_lots" },
  { key: "notifications", label: "Thông báo trong ứng dụng", table: "notifications" },
  { key: "daily_inventory_snapshots", label: "Snapshot tồn cuối ngày", table: "daily_inventory_snapshots" },
  { key: "refunds", label: "Phiếu hoàn tiền", table: "refunds" },
];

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

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour12: false });
}

export function SysAdminPortal({ initialActor }: { initialActor: InitialSysAdminActor }) {
  const [section, setSection] = useState<SysAdminSection>("users");
  const [usersTab, setUsersTab] = useState<"accounts" | "matrix">("accounts");
  const [auditTab, setAuditTab] = useState<"logs" | "jobs">("logs");
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loading, setLoading] = useState(true);

  const [rbac, setRbac] = useState<RbacMetadataPayload | null>(null);
  const [configEntries, setConfigEntries] = useState<SysConfigEntry[]>([]);
  const [menuVisibilityItems, setMenuVisibilityItems] = useState<MenuVisibilityItem[]>([]);
  const [draftMenuVisibility, setDraftMenuVisibility] = useState<Partial<Record<MenuKey, boolean>>>({});
  const [notificationRules, setNotificationRules] = useState<NotificationRulesPayload | null>(null);
  const [draftNotiMatrix, setDraftNotiMatrix] = useState<Partial<NotificationRoleMatrix>>({});
  const [savingGovernanceConfig, setSavingGovernanceConfig] = useState(false);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [jobRuns, setJobRuns] = useState<InventoryJobRun[]>([]);
  const [menuSectionLoaded, setMenuSectionLoaded] = useState(false);
  const [auditSectionLoaded, setAuditSectionLoaded] = useState(false);
  const [demoSectionLoaded, setDemoSectionLoaded] = useState(false);
  const [fetchingMenu, setFetchingMenu] = useState(false);
  const [fetchingAudit, setFetchingAudit] = useState(false);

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
    export_max_days: "185",
    export_max_rows_csv: "10000",
    export_max_rows_xlsx: "5000",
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

  // FR-SYS-DEMO: Demo data management & safe cleanup state (sysadmin only)
  const isStrictSysAdmin = initialActor.kind === "SYSADMIN";
  const [demoPreview, setDemoPreview] = useState<DemoDataPreview | null>(null);
  const [loadingDemoPreview, setLoadingDemoPreview] = useState(false);
  const [seedingDemo, setSeedingDemo] = useState(false);
  const [togglingDemoLock, setTogglingDemoLock] = useState(false);
  const [showCleanupModal, setShowCleanupModal] = useState(false);
  const [cleanupConfirmCode, setCleanupConfirmCode] = useState("");
  const [cleaningDemo, setCleaningDemo] = useState(false);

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
        if (res.status === 401 || json.error?.code === "SESSION_REVOKED") {
          inventoryListCache.clearAll(true);
        }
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
      export_max_days: map.get("export_max_days") ?? "185",
      export_max_rows_csv: map.get("export_max_rows_csv") ?? "10000",
      export_max_rows_xlsx: map.get("export_max_rows_xlsx") ?? "5000",
    }));
  }, []);

  // Core mount load: ONLY `users` + `config` (removes duplicate `overview` + eager tab fetches)
  const loadCore = useCallback(async () => {
    setLoading(true);
    try {
      const [rbacData, cfg] = await Promise.all([
        sysFetch<RbacMetadataPayload>("users"),
        sysFetch<SysConfigEntry[]>("config"),
      ]);
      setRbac(rbacData);
      setConfigEntries(cfg);
      syncConfigFormFromEntries(cfg);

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

  const loadMenuAndNotifications = useCallback(async () => {
    setFetchingMenu(true);
    try {
      const [menuCfg, notiRules] = await Promise.all([
        sysFetch<{ map: MenuVisibilityMap; items: MenuVisibilityItem[] }>("menu-visibility"),
        sysFetch<NotificationRulesPayload>("notification-rules"),
      ]);
      const nextMenuItems = menuCfg.items ?? [];
      setMenuVisibilityItems(nextMenuItems);
      const menuDraft: Partial<Record<MenuKey, boolean>> = {};
      for (const item of nextMenuItems) {
        menuDraft[item.menu_key] = item.locked ? true : item.is_visible;
      }
      setDraftMenuVisibility(menuDraft);
      setNotificationRules(notiRules);
      const notiDraft: Partial<NotificationRoleMatrix> = {};
      for (const ev of notiRules.events) {
        notiDraft[ev.event_type] = [...(notiRules.matrix[ev.event_type] ?? [])];
      }
      setDraftNotiMatrix(notiDraft);
      setMenuSectionLoaded(true);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể tải cấu hình menu & thông báo.", "err");
    } finally {
      setFetchingMenu(false);
    }
  }, [showNotice, sysFetch]);

  const loadAuditLogs = useCallback(async () => {
    setFetchingAudit(true);
    try {
      const params = new URLSearchParams();
      if (auditFilter.actor_type) params.set("actor_type", auditFilter.actor_type);
      if (auditFilter.action_type) params.set("action_type", auditFilter.action_type);
      if (auditFilter.entity_table) params.set("entity_table", auditFilter.entity_table);
      if (auditFilter.q.trim()) params.set("q", auditFilter.q.trim());
      params.set("limit", "150");
      const logs = await sysFetch<AuditLogEntry[]>(`audit-logs?${params.toString()}`);
      setAuditLogs(logs);
      setAuditSectionLoaded(true);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể tải nhật ký kiểm toán.", "err");
    } finally {
      setFetchingAudit(false);
    }
  }, [auditFilter, showNotice, sysFetch]);

  const loadJobRuns = useCallback(async () => {
    try {
      setJobRuns(await sysFetch<InventoryJobRun[]>("job-runs"));
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể tải lịch sử chạy job.", "err");
    }
  }, [showNotice, sysFetch]);

  const loadDemoPreview = useCallback(async (): Promise<DemoDataPreview | null> => {
    if (!isStrictSysAdmin) return null;
    setLoadingDemoPreview(true);
    try {
      const data = await sysFetch<DemoDataPreview>("demo/preview");
      setDemoPreview(data);
      setDemoSectionLoaded(true);
      return data;
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Không thể tải thống kê dữ liệu Demo.", "err");
      return null;
    } finally {
      setLoadingDemoPreview(false);
    }
  }, [isStrictSysAdmin, showNotice, sysFetch]);

  // Refreshes core + currently loaded/active secondary sections without redundant fetches
  const loadAll = useCallback(async () => {
    const tasks: Array<Promise<unknown>> = [loadCore()];
    if (section === "menu" || menuSectionLoaded) tasks.push(loadMenuAndNotifications());
    if (section === "audit" || auditSectionLoaded) tasks.push(loadJobRuns());
    if (isStrictSysAdmin && (section === "demo" || demoSectionLoaded)) tasks.push(loadDemoPreview());
    await Promise.all(tasks);
  }, [
    auditSectionLoaded,
    demoSectionLoaded,
    isStrictSysAdmin,
    loadCore,
    loadDemoPreview,
    loadJobRuns,
    loadMenuAndNotifications,
    menuSectionLoaded,
    section,
  ]);

  useEffect(() => {
    void loadCore();
  }, [loadCore]);

  useEffect(() => {
    if (section === "menu" && !menuSectionLoaded) {
      void loadMenuAndNotifications();
    }
  }, [loadMenuAndNotifications, menuSectionLoaded, section]);

  useEffect(() => {
    if (section === "audit") {
      void Promise.all([loadAuditLogs(), loadJobRuns()]);
    }
  }, [loadAuditLogs, loadJobRuns, section]);

  useEffect(() => {
    if (section === "demo" && isStrictSysAdmin && !demoSectionLoaded) {
      void loadDemoPreview();
    }
  }, [demoSectionLoaded, isStrictSysAdmin, loadDemoPreview, section]);

  // Derive Governance KPI counts directly from loaded `rbac` and `configForm` (eliminates duplicate `overview` API)
  const governanceCounts = useMemo(() => {
    const users = rbac?.users ?? [];
    const roles = rbac?.roles ?? [];
    return {
      pending_users: rbac?.pending_users.length ?? 0,
      active_users: users.filter((u) => u.status === "ACTIVE").length,
      roles: roles.length,
      custom_roles: roles.filter((r) => !r.isSystem).length,
    };
  }, [rbac]);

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

  const isMenuDirty = useMemo(() => {
    for (const item of menuVisibilityItems) {
      if (item.locked) continue;
      const draftVal = draftMenuVisibility[item.menu_key];
      if (typeof draftVal === "boolean" && draftVal !== item.is_visible) {
        return true;
      }
    }
    return false;
  }, [draftMenuVisibility, menuVisibilityItems]);

  const isNotiMatrixDirty = useMemo(() => {
    if (!notificationRules) return false;
    for (const ev of notificationRules.events) {
      if (ev.direct_recipient_only) continue;
      const saved = [...(notificationRules.matrix[ev.event_type] ?? [])].sort().join(",");
      const draft = [...(draftNotiMatrix[ev.event_type] ?? [])].sort().join(",");
      if (saved !== draft) return true;
    }
    return false;
  }, [draftNotiMatrix, notificationRules]);

  const hasUnsavedGovernanceChanges = isMenuDirty || isNotiMatrixDirty;

  const rollbackGovernanceDrafts = useCallback(() => {
    const menuDraft: Partial<Record<MenuKey, boolean>> = {};
    for (const item of menuVisibilityItems) {
      menuDraft[item.menu_key] = item.locked ? true : item.is_visible;
    }
    setDraftMenuVisibility(menuDraft);
    if (notificationRules) {
      const notiDraft: Partial<NotificationRoleMatrix> = {};
      for (const ev of notificationRules.events) {
        notiDraft[ev.event_type] = [...(notificationRules.matrix[ev.event_type] ?? [])];
      }
      setDraftNotiMatrix(notiDraft);
    }
  }, [menuVisibilityItems, notificationRules]);

  const handleDraftToggleMenu = (item: MenuVisibilityItem) => {
    if (item.locked) {
      showNotice("Không thể tắt menu quản trị hệ thống / tài khoản (users / sysadmin).", "err");
      return;
    }
    if (initialActor.kind !== "SYSADMIN") {
      showNotice("Chỉ tài khoản sysadmin mới được cấu hình hiển thị menu trái.", "err");
      return;
    }
    setDraftMenuVisibility((prev) => ({
      ...prev,
      [item.menu_key]: !(prev[item.menu_key] ?? item.is_visible),
    }));
  };

  const handleDraftToggleNotiRole = (eventType: NotificationEventType, roleKey: RoleKey) => {
    if (eventType === "USER_APPROVED") return;
    setDraftNotiMatrix((prev) => {
      const cur = new Set<RoleKey>(prev[eventType] ?? []);
      if (cur.has(roleKey)) {
        cur.delete(roleKey);
      } else {
        cur.add(roleKey);
      }
      return {
        ...prev,
        [eventType]: Array.from(cur),
      };
    });
  };

  const handleSaveGovernanceConfig = async () => {
    if (!hasUnsavedGovernanceChanges || savingGovernanceConfig) return;
    setSavingGovernanceConfig(true);
    try {
      if (isMenuDirty) {
        if (initialActor.kind !== "SYSADMIN") {
          throw new Error("Chỉ tài khoản sysadmin mới được lưu cấu hình hiển thị menu trái.");
        }
        const updates: Partial<Record<MenuKey, boolean>> = {};
        for (const item of menuVisibilityItems) {
          if (item.locked) continue;
          const draftVal = draftMenuVisibility[item.menu_key];
          if (typeof draftVal === "boolean" && draftVal !== item.is_visible) {
            updates[item.menu_key] = draftVal;
          }
        }
        if (Object.keys(updates).length > 0) {
          const menuRes = await sysFetch<{ map: MenuVisibilityMap; items: MenuVisibilityItem[] }>(
            "menu-visibility",
            {
              method: "PATCH",
              body: JSON.stringify({
                updates,
                reason: "SysAdmin lưu cấu hình hiển thị menu trái",
              }),
            },
          );
          setMenuVisibilityItems(menuRes.items);
          const nextMenuDraft: Partial<Record<MenuKey, boolean>> = {};
          for (const it of menuRes.items) {
            nextMenuDraft[it.menu_key] = it.locked ? true : it.is_visible;
          }
          setDraftMenuVisibility(nextMenuDraft);
        }
      }

      if (isNotiMatrixDirty && notificationRules) {
        const matrixPayload: Partial<NotificationRoleMatrix> = {};
        for (const ev of notificationRules.events) {
          if (ev.direct_recipient_only) {
            matrixPayload[ev.event_type] = [];
          } else {
            matrixPayload[ev.event_type] = [...(draftNotiMatrix[ev.event_type] ?? [])];
          }
        }
        const notiRes = await sysFetch<NotificationRulesPayload>("notification-rules", {
          method: "PATCH",
          body: JSON.stringify({
            matrix: matrixPayload,
            reason: "Lưu ma trận người nhận thông báo theo vai trò",
          }),
        });
        setNotificationRules(notiRes);
        const nextNotiDraft: Partial<NotificationRoleMatrix> = {};
        for (const ev of notiRes.events) {
          nextNotiDraft[ev.event_type] = [...(notiRes.matrix[ev.event_type] ?? [])];
        }
        setDraftNotiMatrix(nextNotiDraft);
      }

      showNotice("Đã lưu thành công");
      await loadAuditLogs();
    } catch (err) {
      // Roll back local UI draft state to last committed server state on failure
      rollbackGovernanceDrafts();
      showNotice(
        err instanceof Error ? err.message : "Không thể lưu cấu hình. Đã hoàn tác thay đổi cục bộ.",
        "err",
      );
    } finally {
      setSavingGovernanceConfig(false);
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const maxDays = Number(configForm.export_max_days);
    const maxRowsCsv = Number(configForm.export_max_rows_csv);
    const maxRowsXlsx = Number(configForm.export_max_rows_xlsx);
    if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > 366) {
      showNotice("Số ngày xuất tối đa (export_max_days) phải là số nguyên từ 1 đến 366 ngày.", "err");
      return;
    }
    if (!Number.isInteger(maxRowsCsv) || maxRowsCsv < 100 || maxRowsCsv > 50000) {
      showNotice("Giới hạn dòng CSV (export_max_rows_csv) phải là số nguyên từ 100 đến 50.000 dòng.", "err");
      return;
    }
    if (!Number.isInteger(maxRowsXlsx) || maxRowsXlsx < 100 || maxRowsXlsx > 25000) {
      showNotice("Giới hạn dòng XLSX (export_max_rows_xlsx) phải là số nguyên từ 100 đến 25.000 dòng.", "err");
      return;
    }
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
          export_max_days: maxDays,
          export_max_rows_csv: maxRowsCsv,
          export_max_rows_xlsx: maxRowsXlsx,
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

  const handleSeedDemoData = async () => {
    if (!isStrictSysAdmin) return;
    setSeedingDemo(true);
    try {
      const res = await sysFetch<DemoSeedResult>("demo/seed", {
        method: "POST",
        body: JSON.stringify({ reason: "Khởi tạo dữ liệu mẫu Demo từ /sysadmin" }),
      });
      inventoryListCache.clearAll(true);
      setDemoPreview(res.current_preview);
      if (res.total_inserted > 0) {
        showNotice(
          `Đã khởi tạo dữ liệu mẫu thành công: +${res.inserted_counts.products} SP, +${res.inserted_counts.orders} đơn hàng, +${res.inserted_counts.inventory_documents} phiếu kho, +${res.inserted_counts.disposal_hold_lots} khu chờ hủy, +${res.inserted_counts.notifications} thông báo (tổng +${res.total_inserted} dòng).`,
        );
      } else {
        showNotice(
          `Dữ liệu mẫu Demo đã tồn tại đầy đủ (${res.current_preview.total_rows} dòng) — không tạo trùng lặp (idempotent).`,
        );
      }
      await loadAuditLogs();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Khởi tạo dữ liệu mẫu thất bại.", "err");
    } finally {
      setSeedingDemo(false);
    }
  };

  const handleOpenCleanupModal = async () => {
    if (!isStrictSysAdmin) return;
    setCleanupConfirmCode("");
    setShowCleanupModal(true);
    await loadDemoPreview();
  };

  const handleConfirmCleanupDemo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isStrictSysAdmin) return;
    if (cleanupConfirmCode.trim() !== "XOA-DEMO") {
      showNotice("Vui lòng nhập chính xác mã xác nhận XOA-DEMO.", "err");
      return;
    }
    setCleaningDemo(true);
    try {
      const res = await sysFetch<DemoCleanupResult>("demo/cleanup", {
        method: "POST",
        body: JSON.stringify({
          confirm_code: cleanupConfirmCode.trim(),
          reason: "Xóa toàn bộ dữ liệu Demo từ /sysadmin (xác nhận XOA-DEMO)",
        }),
      });
      inventoryListCache.clearAll(true);
      setDemoPreview(res.current_preview);
      setShowCleanupModal(false);
      setCleanupConfirmCode("");
      showNotice(
        `Đã xóa sạch ${res.total_deleted} dòng dữ liệu Demo (SP: ${res.deleted_counts.products}, Đơn: ${res.deleted_counts.orders}, Phiếu kho: ${res.deleted_counts.inventory_documents}, Thông báo: ${res.deleted_counts.notifications}). Dữ liệu thật được bảo toàn 100%.`,
      );
      await loadAuditLogs();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Xóa dữ liệu Demo thất bại.", "err");
    } finally {
      setCleaningDemo(false);
    }
  };

  const handleToggleDemoLock = async () => {
    if (!isStrictSysAdmin || !demoPreview) return;
    const nextLocked = !demoPreview.demo_tools_locked;
    setTogglingDemoLock(true);
    try {
      const res = await sysFetch<DemoLockUpdateResult>("demo/lock", {
        method: "PATCH",
        body: JSON.stringify({
          locked: nextLocked,
          reason: nextLocked
            ? "Khóa công cụ dữ liệu Demo sau Go-live từ /sysadmin"
            : "Mở khóa công cụ dữ liệu Demo từ /sysadmin",
        }),
      });
      setDemoPreview((prev) =>
        prev ? { ...prev, demo_tools_locked: res.demo_tools_locked } : prev,
      );
      showNotice(
        res.demo_tools_locked
          ? "Đã khóa công cụ dữ liệu Demo (demo_tools_locked = TRUE). Không thể khởi tạo hoặc xóa Demo cho tới khi mở khóa."
          : "Đã mở khóa công cụ dữ liệu Demo (demo_tools_locked = FALSE).",
      );
      await Promise.all([loadAll(), loadAuditLogs()]);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Cập nhật khóa công cụ Demo thất bại.", "err");
    } finally {
      setTogglingDemoLock(false);
    }
  };

  const handleLogout = async () => {
    inventoryListCache.clearAll(true);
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
              Cấu hình chuyên biệt <code>/sysadmin</code> · Dùng chung giao diện nghiệp vụ chính <code>/</code> &amp; <code>/pwa</code> (quyền tương đương <code>ADMIN</code>, tracking Audit Log UTC+7)
            </div>
          </div>
        </div>

        <div className="header-controls">
          <a
            href="/"
            className="btn-primary"
            style={{ textDecoration: "none", display: "inline-flex", alignItems: "center" }}
          >
            Mở Web Admin (/)
          </a>
          <a
            href="/pwa"
            className="btn-secondary"
            style={{ textDecoration: "none", display: "inline-flex", alignItems: "center" }}
          >
            Mở PWA (/pwa)
          </a>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => void Promise.all([loadAll(), loadAuditLogs()])}
          >
            Làm mới
          </button>
        </div>
      </header>

      <div className="body-layout">
        <aside className="sidebar" style={{ background: "#0f294d" }}>
          <div className="sidebar-nav">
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
              Cấu hình hệ thống
            </div>

            <button
              type="button"
              className={`nav-btn ${section === "users" ? "active" : ""}`}
              onClick={() => setSection("users")}
            >
              <span>Tài khoản &amp; Vai trò động</span>
              {governanceCounts.pending_users > 0 && (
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
                  {governanceCounts.pending_users}
                </span>
              )}
            </button>

            <button
              type="button"
              className={`nav-btn ${section === "menu" ? "active" : ""}`}
              onClick={() => setSection("menu")}
            >
              <span>Menu trái &amp; Thông báo</span>
            </button>

            <button
              type="button"
              className={`nav-btn ${section === "config" ? "active" : ""}`}
              onClick={() => setSection("config")}
            >
              <span>Tham số sys_config</span>
            </button>

            {isStrictSysAdmin && (
              <button
                type="button"
                className={`nav-btn ${section === "demo" ? "active" : ""}`}
                onClick={() => {
                  setSection("demo");
                  void loadDemoPreview();
                }}
              >
                <span>Quản lý dữ liệu Demo</span>
                {demoPreview && (
                  <span
                    className="tabular"
                    style={{
                      marginLeft: "auto",
                      background: demoPreview.demo_tools_locked
                        ? "rgba(255,255,255,0.22)"
                        : demoPreview.total_rows > 0
                          ? "#eab308"
                          : "rgba(255,255,255,0.16)",
                      color:
                        !demoPreview.demo_tools_locked && demoPreview.total_rows > 0
                          ? "#111827"
                          : "#ffffff",
                      borderRadius: 999,
                      padding: "1px 8px",
                      fontSize: 10.5,
                      fontWeight: 800,
                    }}
                  >
                    {demoPreview.demo_tools_locked ? "Đã khóa" : demoPreview.total_rows}
                  </span>
                )}
              </button>
            )}

            <button
              type="button"
              className={`nav-btn ${section === "audit" ? "active" : ""}`}
              onClick={() => setSection("audit")}
            >
              <span>Nhật ký &amp; Job (Chỉ đọc)</span>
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
          </div>

          <div className="sidebar-footer">
            <div
              style={{
                padding: "12px",
                borderRadius: 10,
                background: "rgba(255,255,255,0.08)",
                color: "rgba(255,255,255,0.88)",
                fontSize: 12,
                lineHeight: 1.5,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div>
                <div style={{ fontWeight: 700, color: "#eab308", marginBottom: 4 }}>
                  Dùng chung giao diện nghiệp vụ
                </div>
                Phiên <code>sysadmin</code> truy cập trực tiếp Web Admin (<code>/</code>) và PWA (<code>/pwa</code>) với đủ 26 quyền như <code>ADMIN</code>; mọi thao tác đều ghi vào <code>inventory_audit_logs</code>.
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <a
                  href="/"
                  style={{
                    flex: 1,
                    textAlign: "center",
                    padding: "6px 8px",
                    borderRadius: 8,
                    background: "#7a1c24",
                    color: "#fff",
                    fontWeight: 700,
                    textDecoration: "none",
                    fontSize: 12,
                  }}
                >
                  Web Admin /
                </a>
                <a
                  href="/pwa"
                  style={{
                    flex: 1,
                    textAlign: "center",
                    padding: "6px 8px",
                    borderRadius: 8,
                    background: "rgba(255,255,255,0.16)",
                    color: "#fff",
                    fontWeight: 700,
                    textDecoration: "none",
                    fontSize: 12,
                  }}
                >
                  PWA /pwa
                </a>
              </div>
            </div>

            <div className="sidebar-profile-card">
              <div className="sidebar-profile-name">
                {initialActor.username || initialActor.email || initialActor.name}
              </div>
              <span className="sidebar-profile-role">
                {initialActor.kind === "SYSADMIN"
                  ? `Quản trị viên (${initialActor.roleLabel}) · v${sessionVersion}`
                  : `Quản trị (${initialActor.roleLabel})`}
              </span>
              {initialActor.authenticated && (
                <button
                  type="button"
                  className="sidebar-logout-btn"
                  onClick={() => void handleLogout()}
                >
                  Đăng xuất
                </button>
              )}
            </div>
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
                {governanceCounts.pending_users}
              </div>
            </div>
            <div style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 600 }}>Tài khoản hoạt động</div>
              <div className="kpi-value" style={{ fontSize: 24, fontWeight: 800, color: "#047857", marginTop: 4 }}>
                {governanceCounts.active_users}
              </div>
            </div>
            <div style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 600 }}>Vai trò RBAC (Hệ thống / Tùy chỉnh)</div>
              <div className="kpi-value" style={{ fontSize: 22, fontWeight: 800, color: "#1b498e", marginTop: 4 }}>
                {governanceCounts.roles || allRoles.length}
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--muted)", marginLeft: 6 }}>
                  ({governanceCounts.custom_roles} tùy chỉnh)
                </span>
              </div>
            </div>
            <div style={{ background: "#fff", border: "1px solid var(--border)", borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 600 }}>Khung Job cuối ngày</div>
              <div className="kpi-value" style={{ fontSize: 17, fontWeight: 800, color: "#1b498e", marginTop: 8 }}>
                {`${configForm.eod_job_window_start}–${configForm.eod_job_window_end}`}
              </div>
              <div style={{ fontSize: 11, color: "var(--muted)" }}>
                {configForm.eod_job_timezone || "Asia/Ho_Chi_Minh"} (UTC+7)
              </div>
            </div>
          </div>

          {loading && !rbac ? (
            <TableSkeleton
              title="Tài khoản & Phân quyền"
              columns={6}
              rows={6}
              showHeader={false}
              showToolbar
            />
          ) : null}

          {((loading && Boolean(rbac)) ||
            (section === "menu" && fetchingMenu && menuSectionLoaded) ||
            (section === "audit" && fetchingAudit && auditSectionLoaded) ||
            (section === "demo" && loadingDemoPreview && Boolean(demoPreview))) && (
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 10 }}>
              <InlineUpdatingIndicator />
            </div>
          )}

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
                    Tài khoản &amp; Duyệt ({rbac.users.length})
                  </button>
                  <button
                    type="button"
                    className={usersTab === "matrix" ? "btn-primary" : "btn-secondary"}
                    onClick={() => setUsersTab("matrix")}
                  >
                    Ma trận RBAC &amp; Vai trò động ({allRoles.length} vai trò × 26 quyền)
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
                        User PENDING_APPROVAL bị chặn 100% ở tầng RLS cho tới khi được cấp vai trò &amp; kho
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
                              <th style={{ padding: "10px 12px" }}>Họ tên &amp; Gmail</th>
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
                                      Duyệt &amp; Cấp quyền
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
                        Danh sách nhân sự nghiệp vụ &amp; Kiểm soát phiên real-time ({managedUsers.length})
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
                            <th style={{ padding: "9px 12px" }}>Tên hiển thị &amp; Mô tả</th>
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
                        Ma trận 26 quyền nguyên tử × {allRoles.length} vai trò (đổi quyền tự động tăng session_version &amp; ghi audit log)
                      </strong>
                    </div>
                    <div style={{ overflowX: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse" }}>
                        <thead>
                          <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                            <th style={{ padding: "10px 12px", minWidth: 260 }}>Mã quyền &amp; Mô tả</th>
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

          {/* SECTION: FR-SYS-MENU & FR-NOTI WITH EXPLICIT SAVE ("Lưu cấu hình") */}
          {section === "menu" && !menuSectionLoaded && (
            <TableSkeleton
              title="Cấu hình Menu trái & Thông báo nội bộ"
              columns={5}
              rows={6}
              showHeader
              showToolbar={false}
            />
          )}
          {section === "menu" && menuSectionLoaded && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {/* Explicit Save Toolbar */}
              <div
                style={{
                  background: hasUnsavedGovernanceChanges ? "#fffbeb" : "#fff",
                  border: `1px solid ${hasUnsavedGovernanceChanges ? "#fcd34d" : "var(--border)"}`,
                  borderRadius: 12,
                  padding: "12px 16px",
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 14, color: "var(--navy)" }}>
                    Cấu hình Menu trái &amp; Thông báo nội bộ
                  </strong>
                  {hasUnsavedGovernanceChanges ? (
                    <span className="badge badge-amber" role="status">
                      Có thay đổi chưa lưu
                    </span>
                  ) : (
                    <span style={{ fontSize: 12, color: "var(--muted)" }}>
                      Đã đồng bộ với máy chủ
                    </span>
                  )}
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    disabled={!hasUnsavedGovernanceChanges || savingGovernanceConfig}
                    onClick={rollbackGovernanceDrafts}
                  >
                    Hủy thay đổi
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!hasUnsavedGovernanceChanges || savingGovernanceConfig}
                    onClick={() => void handleSaveGovernanceConfig()}
                  >
                    {savingGovernanceConfig ? "Đang lưu..." : "Lưu cấu hình"}
                  </button>
                </div>
              </div>

              {/* 1. Menu Visibility Config */}
              <div
                style={{
                  background: "#fff",
                  border: "1px solid var(--border)",
                  borderRadius: 12,
                  padding: 18,
                  display: "flex",
                  flexDirection: "column",
                  gap: 14,
                }}
              >
                <div>
                  <h2 style={{ margin: 0, fontSize: 16, color: "var(--navy)" }}>
                    1. Cấu hình hiển thị Menu trái (<code>menu_visibility_config</code>)
                  </h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--muted)" }}>
                    Chỉ tài khoản <code>sysadmin</code> được bật/tắt mục menu theo tenant. Một mục chỉ hiển thị khi <strong>vừa được bật tại đây</strong> và <strong>vai trò người dùng có quyền tương ứng</strong>. Mục <code>Tài khoản &amp; Phân quyền</code> (<code>users</code>) và cổng <code>/sysadmin</code> luôn được khóa bật để tránh tự khóa quản trị.
                  </p>
                </div>

                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse" }}>
                    <thead>
                      <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                        <th style={{ padding: "10px 12px" }}>Mục menu</th>
                        <th style={{ padding: "10px 12px" }}>Mã khóa</th>
                        <th style={{ padding: "10px 12px" }}>Trạng thái</th>
                        <th style={{ padding: "10px 12px" }}>Cập nhật gần nhất</th>
                        <th style={{ padding: "10px 12px", textAlign: "right" }}>Bật / Tắt</th>
                      </tr>
                    </thead>
                    <tbody>
                      {menuVisibilityItems.map((item) => {
                        const checked = item.locked
                          ? true
                          : (draftMenuVisibility[item.menu_key] ?? item.is_visible);
                        const dirtyRow = !item.locked && checked !== item.is_visible;
                        return (
                          <tr
                            key={item.menu_key}
                            style={{
                              borderTop: "1px solid var(--border)",
                              background: dirtyRow ? "#fffbeb" : undefined,
                            }}
                          >
                            <td style={{ padding: "10px 12px", fontWeight: 700 }}>
                              {item.label_vi}
                              <div style={{ fontSize: 11.5, color: "var(--muted)", fontWeight: 400 }}>
                                {item.label_en}
                              </div>
                            </td>
                            <td style={{ padding: "10px 12px", fontFamily: "monospace", fontSize: 12 }}>
                              {item.menu_key}
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              {item.locked ? (
                                <span className="badge badge-sky">Bắt buộc bật (Khóa bảo vệ)</span>
                              ) : checked ? (
                                <span className="badge badge-emerald">Đang hiển thị</span>
                              ) : (
                                <span className="badge badge-rose">Đang ẩn</span>
                              )}
                            </td>
                            <td style={{ padding: "10px 12px", fontSize: 12, color: "var(--muted)" }}>
                              {fmtDateTime(item.updated_at)}
                              {item.updated_by ? ` · ${item.updated_by}` : ""}
                            </td>
                            <td style={{ padding: "10px 12px", textAlign: "right" }}>
                              <label
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 8,
                                  cursor: item.locked || initialActor.kind !== "SYSADMIN" ? "not-allowed" : "pointer",
                                  fontSize: 12.5,
                                  fontWeight: 600,
                                }}
                                title={
                                  item.locked
                                    ? "Không thể tắt menu quản trị hệ thống / tài khoản"
                                    : initialActor.kind !== "SYSADMIN"
                                      ? "Chỉ tài khoản sysadmin mới được thay đổi"
                                      : undefined
                                }
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={
                                    item.locked ||
                                    initialActor.kind !== "SYSADMIN" ||
                                    savingGovernanceConfig
                                  }
                                  onChange={() => handleDraftToggleMenu(item)}
                                />
                                <span>{checked ? "Bật" : "Tắt"}</span>
                              </label>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* 2. FR-NOTI Role Recipient Matrix */}
              {notificationRules && (
                <div
                  style={{
                    background: "#fff",
                    border: "1px solid var(--border)",
                    borderRadius: 12,
                    padding: 18,
                    display: "flex",
                    flexDirection: "column",
                    gap: 14,
                  }}
                >
                  <div>
                    <h2 style={{ margin: 0, fontSize: 16, color: "var(--navy)" }}>
                      2. Ma trận người nhận thông báo theo vai trò (<code>notification_role_rules</code>)
                    </h2>
                    <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--muted)" }}>
                      Chọn các vai trò nhận thông báo trong ứng dụng (In-App Notification Center) cho từng sự kiện nghiệp vụ. Riêng sự kiện <code>USER_APPROVED</code> luôn gửi trực tiếp cho đúng tài khoản vừa được phê duyệt.
                    </p>
                  </div>

                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <thead>
                        <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                          <th style={{ padding: "10px 12px", minWidth: 260 }}>Sự kiện thông báo</th>
                          {notificationRules.roles.map((r) => (
                            <th key={r.key} style={{ padding: "10px 8px", textAlign: "center", fontSize: 12 }}>
                              {r.labelVi}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {notificationRules.events.map((ev) => {
                          const draftRoles = new Set<string>(draftNotiMatrix[ev.event_type] ?? []);
                          const savedRoles = [...(notificationRules.matrix[ev.event_type] ?? [])].sort().join(",");
                          const curRoles = Array.from(draftRoles).sort().join(",");
                          const dirtyRow = !ev.direct_recipient_only && savedRoles !== curRoles;
                          return (
                            <tr
                              key={ev.event_type}
                              style={{
                                borderTop: "1px solid var(--border)",
                                background: dirtyRow ? "#fffbeb" : undefined,
                              }}
                            >
                              <td style={{ padding: "10px 12px" }}>
                                <div style={{ fontWeight: 700, fontSize: 13 }}>{ev.label_vi}</div>
                                <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 2 }}>
                                  <code>{ev.event_type}</code> — {ev.description_vi}
                                </div>
                              </td>
                              {ev.direct_recipient_only ? (
                                <td
                                  colSpan={notificationRules.roles.length}
                                  style={{ padding: "10px 12px", textAlign: "center" }}
                                >
                                  <span className="badge badge-sky">
                                    Gửi trực tiếp tới đúng người dùng được phê duyệt (không phát theo vai trò)
                                  </span>
                                </td>
                              ) : (
                                notificationRules.roles.map((r) => (
                                  <td key={r.key} style={{ padding: "10px 8px", textAlign: "center" }}>
                                    <input
                                      type="checkbox"
                                      aria-label={`${ev.event_type} - ${r.key}`}
                                      checked={draftRoles.has(r.key)}
                                      disabled={savingGovernanceConfig}
                                      onChange={() => handleDraftToggleNotiRole(ev.event_type, r.key)}
                                    />
                                  </td>
                                ))
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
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
                    Số ngày xuất tối đa (<code>export_max_days</code>)
                    <input
                      type="number"
                      step="1"
                      min="1"
                      max="366"
                      value={configForm.export_max_days}
                      onChange={(e) => setConfigForm((f) => ({ ...f, export_max_days: e.target.value }))}
                      className="tabular"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                    <span style={{ fontSize: 11.5, fontWeight: 400, color: "var(--muted)" }}>
                      Giới hạn 1–366 ngày (mặc định 185) cho xuất Đơn hàng, Nhập/Xuất kho, NXT, Nhật ký. Không áp dụng cho Sản phẩm &amp; Tồn khả dụng.
                    </span>
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    Số dòng xuất CSV tối đa (<code>export_max_rows_csv</code>)
                    <input
                      type="number"
                      step="100"
                      min="100"
                      max="50000"
                      value={configForm.export_max_rows_csv}
                      onChange={(e) => setConfigForm((f) => ({ ...f, export_max_rows_csv: e.target.value }))}
                      className="tabular"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                    <span style={{ fontSize: 11.5, fontWeight: 400, color: "var(--muted)" }}>
                      Giới hạn 100–50.000 dòng (mặc định 10.000). Vượt ngưỡng sẽ báo lỗi yêu cầu thu hẹp bộ lọc, không tự cắt bớt dữ liệu.
                    </span>
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    Số dòng xuất XLSX tối đa (<code>export_max_rows_xlsx</code>)
                    <input
                      type="number"
                      step="100"
                      min="100"
                      max="25000"
                      value={configForm.export_max_rows_xlsx}
                      onChange={(e) => setConfigForm((f) => ({ ...f, export_max_rows_xlsx: e.target.value }))}
                      className="tabular"
                      style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-strong)" }}
                    />
                    <span style={{ fontSize: 11.5, fontWeight: 400, color: "var(--muted)" }}>
                      Giới hạn 100–25.000 dòng (mặc định 5.000). Xuất trực tiếp từ DB theo bộ lọc hiện tại.
                    </span>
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

          {/* SECTION 3: READ-ONLY AUDIT LOGS (WITH ACTOR_TYPE, IP, UTC+7) & JOB RUNS */}
          {section === "audit" && !auditSectionLoaded && (
            <TableSkeleton
              title="Nhật ký kiểm toán & Job cuối ngày"
              columns={5}
              rows={6}
              showHeader
              showToolbar
            />
          )}
          {section === "audit" && auditSectionLoaded && (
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
                  Chế độ CHỈ ĐỌC · Ghi đầy đủ actor_type, IP &amp; thời gian UTC+7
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
                      <option value="SYSADMIN">SYSADMIN (Tài khoản hạ tầng)</option>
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
                      <option value="nxt">nxt</option>
                      <option value="products">products</option>
                      <option value="orders">orders</option>
                      <option value="inbound">inbound</option>
                      <option value="outbound">outbound</option>
                      <option value="inventory_documents">inventory_documents</option>
                      <option value="demo_data">demo_data</option>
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
                          <th style={{ padding: "10px 12px" }}>Lý do &amp; Chi tiết</th>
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

          {/* SECTION 3.5: FR-SYS-DEMO — DEMO DATA MANAGEMENT & SAFE CLEANUP (SYSADMIN ONLY) */}
          {section === "demo" && isStrictSysAdmin && !demoSectionLoaded && !demoPreview && (
            <TableSkeleton
              title="Quản lý dữ liệu Demo"
              columns={4}
              rows={6}
              showHeader
              showToolbar={false}
            />
          )}
          {section === "demo" && isStrictSysAdmin && (demoSectionLoaded || Boolean(demoPreview)) && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <section
                style={{
                  background: "#fff",
                  border: "1px solid var(--border)",
                  borderRadius: 12,
                  padding: 18,
                  display: "flex",
                  flexDirection: "column",
                  gap: 14,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    justifyContent: "space-between",
                    alignItems: "flex-start",
                    gap: 12,
                  }}
                >
                  <div>
                    <h2 style={{ margin: 0, fontSize: 16, color: "var(--navy)" }}>
                      Quản lý dữ liệu Demo &amp; Dọn sạch an toàn (<code>FR-SYS-DEMO</code>)
                    </h2>
                    <p style={{ margin: "6px 0 0", fontSize: 13, color: "var(--muted)", lineHeight: 1.5 }}>
                      Mọi bản ghi Demo đều là dòng DB thật có cờ <code>is_demo = TRUE</code> và tiền tố <code>DEMO-</code> để chạy đúng 100% trigger, <code>FLOOR_METER</code>, tự động sinh phiếu xuất <code>DRAFT</code>, RBAC/RLS và Audit Log. Lệnh xóa chỉ thực thi <code>WHERE tenant_id = $1 AND is_demo = TRUE</code> theo thứ tự khóa ngoại, tuyệt đối không ảnh hưởng dữ liệu thật.
                    </p>
                  </div>

                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={loadingDemoPreview}
                    onClick={() => void loadDemoPreview()}
                  >
                    {loadingDemoPreview ? "Đang tải..." : "Làm mới số liệu"}
                  </button>
                </div>

                {/* Lock Status Banner (demo_tools_locked) */}
                <div
                  style={{
                    padding: "12px 14px",
                    borderRadius: 10,
                    border: `1px solid ${demoPreview?.demo_tools_locked ? "#fca5a5" : "#bbf7d0"}`,
                    background: demoPreview?.demo_tools_locked ? "#fef2f2" : "#f0fdf4",
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                  }}
                >
                  <div style={{ fontSize: 13 }}>
                    <div style={{ fontWeight: 700, color: demoPreview?.demo_tools_locked ? "#991b1b" : "#166534" }}>
                      Trạng thái khóa Go-live (<code>sys_config.demo_tools_locked</code>):{" "}
                      {demoPreview?.demo_tools_locked ? "ĐÃ KHÓA (TRUE)" : "ĐANG MỞ (FALSE)"}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                      {demoPreview?.demo_tools_locked
                        ? "Cả hai chức năng Khởi tạo & Xóa dữ liệu Demo đều bị chặn (HTTP 409 Conflict) để bảo vệ môi trường vận hành chính thức."
                        : "Sau khi nghiệm thu và bàn giao Go-live, hãy bật khóa để vô hiệu hóa thao tác khởi tạo/xóa Demo."}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={demoPreview?.demo_tools_locked ? "btn-secondary" : "btn-primary"}
                    disabled={togglingDemoLock || !demoPreview}
                    onClick={() => void handleToggleDemoLock()}
                  >
                    {togglingDemoLock
                      ? "Đang cập nhật..."
                      : demoPreview?.demo_tools_locked
                        ? "Mở khóa công cụ Demo"
                        : "Khóa công cụ Demo (Go-live)"}
                  </button>
                </div>

                {/* Primary Seed & Safe Cleanup Action Controls */}
                <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={seedingDemo || Boolean(demoPreview?.demo_tools_locked)}
                    onClick={() => void handleSeedDemoData()}
                  >
                    {seedingDemo ? "Đang khởi tạo dữ liệu mẫu..." : "Khởi tạo dữ liệu mẫu"}
                  </button>

                  <button
                    type="button"
                    disabled={
                      cleaningDemo ||
                      Boolean(demoPreview?.demo_tools_locked) ||
                      (demoPreview?.total_rows ?? 0) === 0
                    }
                    onClick={() => void handleOpenCleanupModal()}
                    style={{
                      padding: "8px 14px",
                      borderRadius: 8,
                      border: "1px solid #dc2626",
                      background:
                        Boolean(demoPreview?.demo_tools_locked) || (demoPreview?.total_rows ?? 0) === 0
                          ? "#f3f4f6"
                          : "#dc2626",
                      color:
                        Boolean(demoPreview?.demo_tools_locked) || (demoPreview?.total_rows ?? 0) === 0
                          ? "#9ca3af"
                          : "#ffffff",
                      fontWeight: 700,
                      fontSize: 13,
                      cursor:
                        Boolean(demoPreview?.demo_tools_locked) || (demoPreview?.total_rows ?? 0) === 0
                          ? "not-allowed"
                          : "pointer",
                    }}
                  >
                    Xóa toàn bộ dữ liệu Demo
                  </button>

                  <span className="tabular" style={{ fontSize: 12.5, color: "var(--muted)", marginLeft: "auto" }}>
                    Tổng bản ghi Demo hiện có:{" "}
                    <strong style={{ color: "var(--navy)" }}>{demoPreview?.total_rows ?? 0}</strong> dòng
                  </span>
                </div>

                {/* 5 Representative Demo Scenarios Summary */}
                <div
                  style={{
                    background: "#f8fafc",
                    border: "1px solid var(--border)",
                    borderRadius: 10,
                    padding: "12px 14px",
                    fontSize: 12.5,
                    lineHeight: 1.6,
                  }}
                >
                  <div style={{ fontWeight: 700, color: "var(--navy)", marginBottom: 6 }}>
                    5 kịch bản nghiệp vụ được khởi tạo idempotent (tiền tố <code>DEMO-</code>):
                  </div>
                  <ol style={{ margin: 0, paddingLeft: 18, color: "#334155" }}>
                    <li>
                      <strong>5 sản phẩm:</strong> 4 mã vải <code>FABRIC</code> (<code>DEMO-BA01-1</code>, <code>DEMO-BA02-12</code>, <code>DEMO-BA03-2</code>, <code>DEMO-BA04-5</code> — khổ 280/320cm, bật xuất hủy vải lẻ) + 1 phụ kiện <code>DEMO-PK01</code> (<code>ACCESSORY</code>, tắt xuất hủy vải lẻ).
                    </li>
                    <li>
                      <strong>Nhập kho (GRN):</strong> <code>DEMO-PN001</code> (<code>CONFIRMED</code> tạo tồn đầu kỳ) + <code>DEMO-PN002</code> (<code>DRAFT</code> sửa/xóa/xác nhận).
                    </li>
                    <li>
                      <strong>Đơn hàng mới (<code>DRAFT</code>):</strong> <code>DEMO-DH001</code> — sẵn sàng bấm <strong>Xác nhận đơn</strong> để kiểm tra <code>FLOOR_METER</code> và tự sinh phiếu xuất bán <code>DRAFT</code>.
                    </li>
                    <li>
                      <strong>Đơn đã xác nhận + Phiếu xuất liên kết:</strong> <code>DEMO-DH002</code> (<code>CONFIRMED</code>) + <code>DEMO-PX001</code> (<code>DRAFT</code>) — sẵn sàng để Thủ kho xác nhận xuất kho (<code>DISPATCHED</code>).
                    </li>
                    <li>
                      <strong>Đơn đã xuất + Khu chờ hủy &amp; Thông báo:</strong> <code>DEMO-DH003</code> (<code>DISPATCHED</code>) + <code>DEMO-PX002</code> + mẫu khúc vải lẻ <code>DEMO-HUY001</code> (<code>0.65m</code>) tại <code>/disposal</code> cùng 4 thông báo mẫu tại <code>/notifications</code>.
                    </li>
                  </ol>
                </div>

                {/* Live Demo Counts Table */}
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse" }}>
                    <thead>
                      <tr style={{ background: "var(--table-head-bg)", color: "var(--navy)", textAlign: "left" }}>
                        <th style={{ padding: "10px 12px" }}>Nhóm dữ liệu</th>
                        <th style={{ padding: "10px 12px" }}>Bảng CSDL</th>
                        <th style={{ padding: "10px 12px", textAlign: "right" }}>
                          Số dòng Demo (<code>is_demo = TRUE</code>)
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {DEMO_TABLE_LABELS.map((row, idx) => {
                        const count = demoPreview?.counts[row.key] ?? 0;
                        return (
                          <tr
                            key={row.key}
                            style={{
                              borderTop: "1px solid var(--border)",
                              background: idx % 2 === 1 ? "var(--zebra-bg)" : "#fff",
                            }}
                          >
                            <td style={{ padding: "9px 12px", fontWeight: 600, fontSize: 13 }}>{row.label}</td>
                            <td style={{ padding: "9px 12px", fontSize: 12.5 }}>
                              <code>{row.table}</code>
                            </td>
                            <td
                              className="tabular"
                              style={{
                                padding: "9px 12px",
                                textAlign: "right",
                                fontWeight: 700,
                                color: count > 0 ? "#b45309" : "var(--muted)",
                              }}
                            >
                              {count}
                            </td>
                          </tr>
                        );
                      })}
                      <tr style={{ borderTop: "2px solid var(--border-strong)", background: "#eef2f7" }}>
                        <td colSpan={2} style={{ padding: "10px 12px", fontWeight: 800, color: "var(--navy)" }}>
                          TỔNG CỘNG BẢN GHI DEMO
                        </td>
                        <td
                          className="tabular"
                          style={{ padding: "10px 12px", textAlign: "right", fontWeight: 800, color: "var(--navy)" }}
                        >
                          {demoPreview?.total_rows ?? 0}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>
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

      {/* 2-Step Confirmation Modal for Safe Demo Cleanup (XOA-DEMO) */}
      {showCleanupModal && isStrictSysAdmin && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="cleanup-demo-modal-title"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
            zIndex: 1000,
          }}
        >
          <div
            style={{
              background: "#fff",
              borderRadius: 14,
              border: "1px solid #fecaca",
              maxWidth: 540,
              width: "100%",
              padding: 20,
              boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)",
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            <div>
              <h3 id="cleanup-demo-modal-title" style={{ margin: 0, fontSize: 16, color: "#991b1b" }}>
                Xác nhận xóa toàn bộ dữ liệu Demo
              </h3>
              <p style={{ margin: "6px 0 0", fontSize: 13, color: "var(--muted)", lineHeight: 1.5 }}>
                Hệ thống sẽ chỉ xóa các dòng có <code>is_demo = TRUE</code> thuộc tenant hiện tại theo đúng thứ tự khóa ngoại (con → cha) và ghi nhật ký <code>inventory_audit_logs</code>. Toàn bộ dữ liệu thật (<code>is_demo = FALSE</code>) được giữ nguyên 100%.
              </p>
            </div>

            <div
              style={{
                background: "#fef2f2",
                border: "1px solid #fecaca",
                borderRadius: 10,
                padding: 12,
                maxHeight: 210,
                overflowY: "auto",
              }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 700, color: "#991b1b", marginBottom: 6 }}>
                Số bản ghi sẽ bị xóa ({demoPreview?.total_rows ?? 0} dòng):
              </div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr auto",
                  gap: "4px 12px",
                  fontSize: 12.5,
                }}
              >
                {DEMO_TABLE_LABELS.filter((row) => (demoPreview?.counts[row.key] ?? 0) > 0).map((row) => (
                  <React.Fragment key={row.key}>
                    <span>
                      {row.label} (<code>{row.table}</code>)
                    </span>
                    <strong className="tabular" style={{ color: "#991b1b" }}>
                      {demoPreview?.counts[row.key] ?? 0}
                    </strong>
                  </React.Fragment>
                ))}
                {(demoPreview?.total_rows ?? 0) === 0 && (
                  <span style={{ color: "var(--muted)" }}>Không có bản ghi Demo nào để xóa.</span>
                )}
              </div>
            </div>

            <form onSubmit={(e) => void handleConfirmCleanupDemo(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13, fontWeight: 600 }}>
                <span>
                  Nhập chính xác mã xác nhận <code style={{ color: "#991b1b", fontWeight: 800 }}>XOA-DEMO</code> để tiếp tục:
                </span>
                <input
                  type="text"
                  autoFocus
                  value={cleanupConfirmCode}
                  onChange={(e) => setCleanupConfirmCode(e.target.value)}
                  placeholder="XOA-DEMO"
                  style={{
                    padding: "9px 11px",
                    borderRadius: 8,
                    border: "1px solid var(--border-strong)",
                    fontFamily: "monospace",
                    fontWeight: 700,
                  }}
                />
              </label>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={cleaningDemo}
                  onClick={() => {
                    setShowCleanupModal(false);
                    setCleanupConfirmCode("");
                  }}
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={cleaningDemo || cleanupConfirmCode.trim() !== "XOA-DEMO"}
                  style={{
                    padding: "8px 14px",
                    borderRadius: 8,
                    border: "1px solid #dc2626",
                    background:
                      cleaningDemo || cleanupConfirmCode.trim() !== "XOA-DEMO" ? "#f3f4f6" : "#dc2626",
                    color:
                      cleaningDemo || cleanupConfirmCode.trim() !== "XOA-DEMO" ? "#9ca3af" : "#ffffff",
                    fontWeight: 700,
                    fontSize: 13,
                    cursor:
                      cleaningDemo || cleanupConfirmCode.trim() !== "XOA-DEMO" ? "not-allowed" : "pointer",
                  }}
                >
                  {cleaningDemo ? "Đang xóa dữ liệu Demo..." : "Xác nhận xóa Demo"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
