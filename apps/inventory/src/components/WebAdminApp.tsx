"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type {
  AvailableStockPage,
  AvailableStockStatusFilter,
  CancelOrderResult,
  CloneOrderResult,
  ConfirmOrderResult,
  DailyInventorySnapshot,
  DisposalHoldInput,
  DisposalHoldReason,
  DisposalHoldReport,
  InventoryDocumentRecord,
  InventoryJobRun,
  MenuKey,
  MenuVisibilityMap,
  NotificationListPayload,
  NotificationRecord,
  NxtRow,
  NxtRowFull,
  OddLotDisposalOverview,
  OrderLineAvailability,
  OrderRecord,
  OutboundReason,
  PermissionCode,
  ProductMasterDto,
  RetroactiveActionType,
  RetroactiveApprovalRequest,
  RetroactiveEntityType,
  RoleKey,
  StaffUser,
  WarehouseSummary,
} from "@connector-platform/inventory";
import {
  CLIENT_MENU_DEFINITIONS as MENU_DEFINITIONS,
  createClientDefaultMenuVisibilityMap as createDefaultMenuVisibilityMap,
  evaluateClientVisibleMenus as evaluateVisibleMenus,
  FR_PROD_DELETE_LOCKED_MESSAGE,
  FR_PROD_EDIT_LOCKED_MESSAGE,
} from "@/lib/client-menu";
import { PwaInstallPrompt } from "./PwaInstallPrompt";

const DISPOSAL_HOLD_REASONS: Array<{ key: DisposalHoldReason; label: string }> = [
  { key: "SHORT_END_LT_1M", label: "Khúc đầu/cuối < 1m (SHORT_END_LT_1M)" },
  { key: "ODD_CUT_1_3M", label: "Khúc lẻ 1–3m (ODD_CUT_1_3M)" },
  { key: "DEFECT", label: "Lỗi vải / bẩn / rách (DEFECT)" },
  { key: "OTHER", label: "Lý do khác (OTHER)" },
];

function suggestDisposalLabel(seq: number): string {
  const d = new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `HUY-${yy}${mm}${dd}-${String(seq).padStart(3, "0")}`;
}

interface ConfirmHoldDraft {
  enabled: boolean;
  qty: string;
  label_code: string;
  reason: DisposalHoldReason;
  photo_url: string;
  note: string;
}

type Section = MenuKey;
type Lang = "vi" | "en";

const SIDEBAR_MENU_META: ReadonlyArray<{ id: MenuKey; icon: string; vi: string; en: string }> = [
  { id: "nxt", icon: "📊", vi: "Nhập – Xuất – Tồn", en: "In – Out – Balance" },
  { id: "available_stock", icon: "📋", vi: "Tồn khả dụng", en: "Available Stock" },
  { id: "orders", icon: "📦", vi: "Đơn hàng", en: "Orders" },
  { id: "products", icon: "🧵", vi: "Sản phẩm", en: "Products" },
  { id: "inbound", icon: "📥", vi: "Phiếu nhập hàng", en: "Inbound Receipts" },
  { id: "outbound", icon: "📤", vi: "Phiếu xuất kho", en: "Outbound Slips" },
  { id: "disposal", icon: "♻️", vi: "Khu chờ hủy & Xuất hủy", en: "Disposal & Odd-Lots" },
  { id: "notifications", icon: "🔔", vi: "Thông báo", en: "Notifications" },
  { id: "eod", icon: "🕒", vi: "Hồi tố & Chốt sổ 22h", en: "Retroactive & EOD" },
  { id: "users", icon: "🔐", vi: "Tài khoản & Phân quyền", en: "Users & RBAC" },
];

interface RbacMetadataPayload {
  roles: Array<{ key: RoleKey; labelVi: string; labelEn: string }>;
  permissions: Array<{ code: PermissionCode; group: string; descVi: string; descEn: string }>;
  role_permissions: Record<RoleKey, PermissionCode[]>;
  users: StaffUser[];
  pending_users: StaffUser[];
  warehouses: WarehouseSummary[];
}

const ROLE_OPTIONS: Array<{ key: RoleKey; vi: string; en: string }> = [
  { key: "OWNER", vi: "Chủ doanh nghiệp", en: "Owner" },
  { key: "ADMIN", vi: "Quản trị viên (Admin)", en: "Admin" },
  { key: "ACCOUNTANT", vi: "Kế toán", en: "Accountant" },
  { key: "WAREHOUSE_MANAGER", vi: "Quản lý kho", en: "Warehouse Manager" },
  { key: "WAREHOUSE_STAFF", vi: "Nhân viên kho", en: "Warehouse Staff" },
  { key: "SALES", vi: "Nhân viên bán hàng", en: "Sales" },
];

function fmtMoney(v: number | undefined | null, lang: Lang): string {
  if (typeof v !== "number") return "";
  return v.toLocaleString(lang === "vi" ? "vi-VN" : "en-US") + (lang === "vi" ? " đ" : " VND");
}

function getVietnamCurrentMonthRange(): { from: string; to: string } {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const todayIso = new Date(vnMs).toISOString().slice(0, 10);
  return {
    from: `${todayIso.slice(0, 7)}-01`,
    to: todayIso,
  };
}

function isWithinOneMonthClient(docDateIso: string): boolean {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const todayIso = new Date(vnMs).toISOString().slice(0, 10);
  const [yStr, mStr, dStr] = todayIso.split("-");
  let ty = Number(yStr);
  let tm = Number(mStr) - 1;
  if (tm < 1) {
    tm = 12;
    ty -= 1;
  }
  const maxDay = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
  const cutoff = `${String(ty).padStart(4, "0")}-${String(tm).padStart(2, "0")}-${String(Math.min(Number(dStr), maxDay)).padStart(2, "0")}`;
  return docDateIso >= cutoff;
}

function formatDocStatusBadge(status: InventoryDocumentRecord["doc_status"]): {
  label: string;
  cls: string;
} {
  if (status === "CONFIRMED") return { label: "Đã xác nhận (CONFIRMED)", cls: "badge-emerald" };
  if (status === "PENDING") return { label: "Chờ duyệt (PENDING)", cls: "badge-amber" };
  if (status === "CANCELLED") return { label: "Đã hủy (CANCELLED)", cls: "badge-rose" };
  return { label: status === "DRAFT" ? "Nháp (DRAFT)" : "Mới / Nháp (NEW)", cls: "badge-sky" };
}

const OUTBOUND_REASON_OPTIONS: ReadonlyArray<{ value: OutboundReason; label: string }> = [
  { value: "SALE", label: "Xuất bán" },
  { value: "SAMPLE", label: "Cắt mẫu" },
  { value: "PRODUCTION", label: "Xuất may rèm" },
  { value: "RETURN_SUPPLIER", label: "Trả NCC" },
  { value: "DISPOSAL", label: "Xuất hủy" },
];

function formatOutboundReasonBadge(
  reason: OutboundReason | null | undefined,
  isDisposal?: boolean,
): { label: string; cls: string } {
  if (isDisposal || reason === "DISPOSAL") return { label: "Xuất hủy", cls: "badge-rose" };
  if (reason === "SAMPLE") return { label: "Cắt mẫu", cls: "badge-amber" };
  if (reason === "PRODUCTION") return { label: "Xuất may rèm", cls: "badge-teal" };
  if (reason === "RETURN_SUPPLIER") return { label: "Trả NCC", cls: "badge-gold" };
  return { label: "Xuất bán", cls: "badge-sky" };
}

function formatOrderStatusBadge(status: OrderRecord["order_status"]): { label: string; cls: string } {
  if (status === "DRAFT") return { label: "Mới / Nháp (DRAFT)", cls: "badge-sky" };
  if (status === "NEW") return { label: "Mới (NEW)", cls: "badge-sky" };
  if (status === "CONFIRMED") return { label: "Đã xác nhận (CONFIRMED)", cls: "badge-teal" };
  if (status === "COMPLETED") return { label: "Hoàn thành", cls: "badge-emerald" };
  if (status === "CANCELLED") return { label: "Đã hủy (CANCELLED)", cls: "badge-rose" };
  return { label: status, cls: "badge-amber" };
}

function formatFulfillmentBadge(status: OrderRecord["fulfillment_status"]): { label: string; cls: string } {
  if (status === "UNFULFILLED") return { label: "Chưa xuất (UNFULFILLED)", cls: "badge-amber" };
  if (status === "NOT_SHIPPED") return { label: "Chưa xuất (NOT_SHIPPED)", cls: "badge-amber" };
  if (status === "DISPATCHED") return { label: "Đã xuất kho (DISPATCHED)", cls: "badge-emerald" };
  if (status === "DELIVERED") return { label: "Đã giao (DELIVERED)", cls: "badge-emerald" };
  if (status === "RETURNED" || status === "RETURNED_TO_STOCK") return { label: status, cls: "badge-rose" };
  return { label: status, cls: "badge-sky" };
}

function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

export function WebAdminApp({
  initialSection,
  initialMenuVisibility,
  disabledMenuNotice,
}: {
  initialSection?: MenuKey;
  initialMenuVisibility?: MenuVisibilityMap;
  disabledMenuNotice?: MenuKey | null;
} = {}) {
  const [role, setRole] = useState<RoleKey>("OWNER");
  const [lang, setLang] = useState<Lang>("vi");
  const [section, setSection] = useState<Section>(initialSection ?? "nxt");
  const [perms, setPerms] = useState<Set<PermissionCode>>(new Set());
  const [menuVisibility, setMenuVisibility] = useState<MenuVisibilityMap>(
    initialMenuVisibility ?? createDefaultMenuVisibilityMap(),
  );
  const [menuDisabledBanner, setMenuDisabledBanner] = useState<string | null>(() => {
    if (!disabledMenuNotice) return null;
    const def = MENU_DEFINITIONS.find((m) => m.key === disabledMenuNotice);
    return `Mục "${def?.labelVi ?? disabledMenuNotice}" hiện đang bị tắt bởi quản trị hệ thống.`;
  });
  const [toast, setToast] = useState<string | null>(null);

  // Google OAuth & Approval session state
  const [authChecked, setAuthChecked] = useState(false);
  const [authUser, setAuthUser] = useState<StaffUser | null>(null);
  const [previewMode, setPreviewMode] = useState(false);
  const [pendingDrafts, setPendingDrafts] = useState<
    Record<string, { role: RoleKey; warehouse_id: string; note: string }>
  >({});

  // Data states
  const [nxtRows, setNxtRows] = useState<NxtRow[]>([]);
  const [products, setProducts] = useState<ProductMasterDto[]>([]);
  const [availableStockPage, setAvailableStockPage] = useState<AvailableStockPage | null>(null);
  const [availableStockLoading, setAvailableStockLoading] = useState(false);
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [inboundList, setInboundList] = useState<InventoryDocumentRecord[]>([]);
  const [outboundList, setOutboundList] = useState<InventoryDocumentRecord[]>([]);
  const [oddLotOverview, setOddLotOverview] = useState<OddLotDisposalOverview | null>(null);
  const [disposalHoldReport, setDisposalHoldReport] = useState<DisposalHoldReport | null>(null);
  const [holdFilter, setHoldFilter] = useState<{ preset: "ALL" | "TODAY" | "WEEK" | "CUSTOM"; from: string; to: string; status: string }>({
    preset: "ALL",
    from: "",
    to: "",
    status: "",
  });
  const [selectedHoldIds, setSelectedHoldIds] = useState<string[]>([]);
  const [confirmOutboundTarget, setConfirmOutboundTarget] = useState<InventoryDocumentRecord | null>(null);
  const [confirmHoldDrafts, setConfirmHoldDrafts] = useState<Record<string, ConfirmHoldDraft>>({});
  const [dailySnapshots, setDailySnapshots] = useState<DailyInventorySnapshot[]>([]);
  const [jobRuns, setJobRuns] = useState<InventoryJobRun[]>([]);
  const [retroRequests, setRetroRequests] = useState<RetroactiveApprovalRequest[]>([]);
  const [retroForm, setRetroForm] = useState<{
    entity_type: RetroactiveEntityType;
    entity_id: string;
    action_type: RetroactiveActionType;
    new_qty: string;
    new_unit_cost: string;
    reason: string;
    approver_email: string;
  }>({
    entity_type: "INBOUND",
    entity_id: "",
    action_type: "EDIT",
    new_qty: "",
    new_unit_cost: "",
    reason: "",
    approver_email: "",
  });
  const [lastApprovalLink, setLastApprovalLink] = useState<string | null>(null);
  const [rbacMeta, setRbacMeta] = useState<RbacMetadataPayload | null>(null);
  const [notificationsList, setNotificationsList] = useState<NotificationRecord[]>([]);
  const [unreadNotiCount, setUnreadNotiCount] = useState(0);
  const [notiUnreadOnly, setNotiUnreadOnly] = useState(false);

  // Selected detail views
  const [selectedOrderNo, setSelectedOrderNo] = useState<string | null>(null);
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null);
  const [usersTab, setUsersTab] = useState<"list" | "matrix">("list");

  // FR-ORD-GIN: Order confirmation shortage override, clone review, and draft editing state
  const [clonedOrderNotice, setClonedOrderNotice] = useState<{
    orderId: string;
    sourceOrderNo: string;
    lineAvailability: Record<string, OrderLineAvailability>;
  } | null>(null);
  const [draftOrderEdit, setDraftOrderEdit] = useState<{
    orderId: string;
    customer_name: string;
    customer_phone: string;
    delivery_address: string;
    items: Array<{
      id: string;
      product_id: string;
      sku_code: string;
      product_name: string;
      pack_spec: string;
      unit: string;
      sets_qty: number;
      qty: string;
      unit_price: string;
      note: string;
    }>;
  } | null>(null);
  const [confirmOrderShortage, setConfirmOrderShortage] = useState<{
    order: OrderRecord;
    message: string;
    overrideReason: string;
  } | null>(null);

  // Filters
  const [nxtFilter, setNxtFilter] = useState(() => {
    const range = getVietnamCurrentMonthRange();
    return { skuQ: "", orderQ: "", from: range.from, to: range.to };
  });
  const [availFilter, setAvailFilter] = useState<{
    q: string;
    item_type: string;
    location_code: string;
    stock_status: AvailableStockStatusFilter;
    page: number;
    page_size: number;
  }>({
    q: "",
    item_type: "",
    location_code: "",
    stock_status: "ALL",
    page: 1,
    page_size: 20,
  });
  const debouncedAvailQ = useDebouncedValue(availFilter.q, 250);
  const [orderFilter, setOrderFilter] = useState({ q: "", orderStatus: "", fulfillmentStatus: "", paymentStatus: "", from: "", to: "" });
  const [productFilter, setProductFilter] = useState({ q: "", itemType: "", status: "ALL" as "ALL" | "ACTIVE" | "ARCHIVED" });
  const [inboundFilter, setInboundFilter] = useState({ q: "", status: "", from: "", to: "" });
  const [outboundFilter, setOutboundFilter] = useState({ q: "", reason: "", status: "", from: "", to: "" });

  // Modals
  const [showOrderModal, setShowOrderModal] = useState(false);
  const [orderSkuSearch, setOrderSkuSearch] = useState("");
  const debouncedOrderSku = useDebouncedValue(orderSkuSearch, 250);
  const [orderForm, setOrderForm] = useState({
    customer_name: "Màn Cửa Ngọc Diễm - Cần Thơ",
    customer_phone: "0942454939",
    delivery_address: "Cần Thơ",
    salesperson_name: "NGUYỄN NGỌC ANH TUẤN",
    bank_account_info: "5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng",
    product_id: "prod-ba01-1-280",
    pack_spec: "K32",
    sets_qty: 0,
    qty: 26.5,
    unit_price: 68000,
    discount_pct: 0,
    vat_pct: 0,
    shipping_fee: 0,
  });

  const [showProductModal, setShowProductModal] = useState(false);
  const [editingProduct, setEditingProduct] = useState<ProductMasterDto | null>(null);
  const [productForm, setProductForm] = useState({
    sku_code: "",
    width_cm: "320",
    name: "",
    item_type: "FABRIC" as "FABRIC" | "ACCESSORY" | "SERVICE",
    pack_spec: "Cây 50m",
    unit: "m",
    conversion_factor: "1",
    description: "",
    status: "ACTIVE" as "ACTIVE" | "ARCHIVED",
    default_cost: 95000,
    sale_price: 130000,
    on_hand_qty: 0,
  });

  // FR-GRN & FR-GIN Detail & Edit modals
  const [detailDoc, setDetailDoc] = useState<{
    kind: "INBOUND" | "OUTBOUND";
    doc: InventoryDocumentRecord;
  } | null>(null);
  const [editingDoc, setEditingDoc] = useState<{
    kind: "INBOUND" | "OUTBOUND";
    doc: InventoryDocumentRecord;
    doc_date: string;
    receiver_name: string;
    ref_order_code: string;
    note: string;
    qty: string;
    unit_cost: string;
  } | null>(null);

  const [showInboundModal, setShowInboundModal] = useState(false);
  const [inboundForm, setInboundForm] = useState({
    doc_date: "2026-12-29",
    supplier_code: "NCC-01",
    product_id: "prod-ba01-1-280",
    qty: 50,
    unit_cost: 85000,
    is_leftover_return: false,
    note: "",
  });

  const [showOutboundModal, setShowOutboundModal] = useState(false);
  const [outboundForm, setOutboundForm] = useState({
    doc_date: "2026-12-29",
    outbound_reason: "SALE" as "SALE" | "SAMPLE" | "PRODUCTION" | "RETURN_SUPPLIER" | "DISPOSAL",
    ref_order_code: "DH-2026-005",
    receiver_name: "Màn Cửa Ngọc Diễm",
    product_id: "prod-ba01-1-280",
    qty: 10,
    note: "",
  });

  const [refundTarget, setRefundTarget] = useState<OrderRecord | null>(null);
  const [refundForm, setRefundForm] = useState({ amount: 0, method: "BANK_TRANSFER" as "BANK_TRANSFER" | "CASH", transaction_ref: "VCB-20261229-001", note: "" });

  const [slipPreview, setSlipPreview] = useState<
    | { kind: "PROVISIONAL"; order: OrderRecord; fileBase: string }
    | { kind: "INBOUND" | "OUTBOUND"; doc: InventoryDocumentRecord; fileBase: string }
    | null
  >(null);

  const [showUserModal, setShowUserModal] = useState(false);
  const [userForm, setUserForm] = useState({ full_name: "", account_identifier: "", role: "SALES" as RoleKey });

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 3200);
  }, []);

  const loadAuthSession = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/me", { cache: "no-store" });
      const json = (await res.json()) as {
        data?: { authenticated: boolean; user: StaffUser | null; session_revoked?: boolean };
      };
      const user = json.data?.authenticated ? json.data.user : null;
      setAuthUser(user);
      if (user?.status === "ACTIVE" && user.role) {
        setRole(user.role);
        setPreviewMode(false);
      }
    } catch {
      setAuthUser(null);
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    void loadAuthSession();
  }, [loadAuthSession]);

  const handleLogout = useCallback(async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      window.location.assign("/login");
    }
  }, []);

  const isPreviewHeadersEnabled = !authUser || previewMode;

  const apiFetch = useCallback(
    async <T,>(url: string, init?: RequestInit): Promise<T> => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-inventory-role": role,
      };
      if (isPreviewHeadersEnabled) {
        headers["x-inventory-preview-mode"] = "1";
      }
      const res = await fetch(url, {
        cache: "no-store",
        ...init,
        headers: {
          ...headers,
          ...(init?.headers ?? {}),
        },
      });
      const json = (await res.json()) as { data?: T; error?: { code: string; message: string } };
      if (!res.ok) {
        if (
          json.error?.code === "SESSION_REVOKED" ||
          json.error?.code === "ACCOUNT_PENDING_APPROVAL" ||
          json.error?.code === "ACCOUNT_LOCKED" ||
          json.error?.code === "ACCOUNT_REJECTED"
        ) {
          void loadAuthSession();
        }
        throw new Error(json.error?.message || `HTTP ${res.status}`);
      }
      return json.data as T;
    },
    [isPreviewHeadersEnabled, loadAuthSession, role],
  );

  const canSeeCost = perms.has("nxt.view_cost");

  const refreshData = useCallback(async () => {
    if (!authChecked) return;
    if (authUser && authUser.status !== "ACTIVE") return;
    try {
      const permRes = await apiFetch<{ permissions: PermissionCode[] }>("/api/inventory/permissions");
      const permSet = new Set(permRes.permissions);
      setPerms(permSet);

      const runSafe = async (task: () => Promise<void>) => {
        try {
          await task();
        } catch (err) {
          showToast(err instanceof Error ? err.message : "Lỗi tải dữ liệu");
        }
      };

      await Promise.all([
        runSafe(async () => {
          const menuCfg = await apiFetch<{ map: MenuVisibilityMap }>("/api/inventory/menu-visibility");
          if (menuCfg?.map) {
            setMenuVisibility(menuCfg.map);
          }
        }),
        runSafe(async () => {
          if (permSet.has("products.view")) {
            const qs = new URLSearchParams();
            qs.set("include_archived", "true");
            if (productFilter.q) qs.set("q", productFilter.q);
            if (productFilter.itemType) qs.set("item_type", productFilter.itemType);
            setProducts(await apiFetch<ProductMasterDto[]>(`/api/inventory/products?${qs.toString()}`));
          } else {
            setProducts([]);
          }
        }),
        runSafe(async () => {
          if (permSet.has("nxt.view_qty")) {
            const qs = new URLSearchParams();
            if (nxtFilter.skuQ) qs.set("sku_q", nxtFilter.skuQ);
            if (nxtFilter.orderQ) qs.set("order_q", nxtFilter.orderQ);
            if (nxtFilter.from) qs.set("from", nxtFilter.from);
            if (nxtFilter.to) qs.set("to", nxtFilter.to);
            setNxtRows(await apiFetch<NxtRow[]>(`/api/inventory/nxt?${qs.toString()}`));
          } else {
            setNxtRows([]);
          }
        }),
        runSafe(async () => {
          if (permSet.has("orders.view")) {
            const qs = new URLSearchParams();
            if (orderFilter.q) qs.set("q", orderFilter.q);
            if (orderFilter.orderStatus) qs.set("order_status", orderFilter.orderStatus);
            if (orderFilter.fulfillmentStatus) qs.set("fulfillment_status", orderFilter.fulfillmentStatus);
            if (orderFilter.paymentStatus) qs.set("payment_status", orderFilter.paymentStatus);
            if (orderFilter.from) qs.set("from", orderFilter.from);
            if (orderFilter.to) qs.set("to", orderFilter.to);
            setOrders(await apiFetch<OrderRecord[]>(`/api/inventory/orders?${qs.toString()}`));
          } else {
            setOrders([]);
          }
        }),
        runSafe(async () => {
          if (permSet.has("inbound.view")) {
            const qs = new URLSearchParams();
            if (inboundFilter.q) qs.set("q", inboundFilter.q);
            if (inboundFilter.status) qs.set("status", inboundFilter.status);
            if (inboundFilter.from) qs.set("from", inboundFilter.from);
            if (inboundFilter.to) qs.set("to", inboundFilter.to);
            setInboundList(await apiFetch<InventoryDocumentRecord[]>(`/api/inventory/inbound?${qs.toString()}`));
          } else {
            setInboundList([]);
          }
        }),
        runSafe(async () => {
          if (permSet.has("outbound.view")) {
            const qs = new URLSearchParams();
            if (outboundFilter.q) qs.set("q", outboundFilter.q);
            if (outboundFilter.reason) qs.set("reason", outboundFilter.reason);
            if (outboundFilter.status) qs.set("status", outboundFilter.status);
            if (outboundFilter.from) qs.set("from", outboundFilter.from);
            if (outboundFilter.to) qs.set("to", outboundFilter.to);
            setOutboundList(await apiFetch<InventoryDocumentRecord[]>(`/api/inventory/outbound?${qs.toString()}`));
          } else {
            setOutboundList([]);
          }
        }),
        runSafe(async () => {
          if (permSet.has("outbound.view") || permSet.has("products.view")) {
            setOddLotOverview(await apiFetch<OddLotDisposalOverview>("/api/inventory/disposals/odd-lots"));
            const hqs = new URLSearchParams();
            if (holdFilter.from) hqs.set("from", holdFilter.from);
            if (holdFilter.to) hqs.set("to", holdFilter.to);
            if (holdFilter.status) hqs.set("status", holdFilter.status);
            setDisposalHoldReport(await apiFetch<DisposalHoldReport>(`/api/inventory/disposals/holds?${hqs.toString()}`));
          } else {
            setOddLotOverview(null);
            setDisposalHoldReport(null);
          }
        }),
        runSafe(async () => {
          if (permSet.has("nxt.view_qty")) {
            setDailySnapshots(await apiFetch<DailyInventorySnapshot[]>("/api/inventory/snapshots"));
            setJobRuns(await apiFetch<InventoryJobRun[]>("/api/inventory/jobs/eod-runs"));
          } else {
            setDailySnapshots([]);
            setJobRuns([]);
          }
        }),
        runSafe(async () => {
          setRetroRequests(await apiFetch<RetroactiveApprovalRequest[]>("/api/inventory/retroactive-requests"));
        }),
        runSafe(async () => {
          if (permSet.has("users.manage")) {
            setRbacMeta(await apiFetch<RbacMetadataPayload>("/api/inventory/users"));
          } else {
            setRbacMeta(null);
          }
        }),
        runSafe(async () => {
          const data = await apiFetch<NotificationListPayload>("/api/inventory/notifications?limit=100");
          setNotificationsList(data.items ?? []);
          setUnreadNotiCount(Number(data.unread_count ?? 0));
        }),
      ]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Lỗi tải dữ liệu");
    }
  }, [apiFetch, authChecked, authUser, holdFilter, inboundFilter, nxtFilter, orderFilter, outboundFilter, productFilter, showToast]);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  // FR-AVAIL: Server-side paginated Available Stock query (no N+1)
  const loadAvailableStock = useCallback(async () => {
    if (!authChecked) return;
    if (authUser && authUser.status !== "ACTIVE") return;
    if (!perms.has("products.view") && !perms.has("nxt.view_qty")) {
      setAvailableStockPage(null);
      return;
    }
    setAvailableStockLoading(true);
    try {
      const qs = new URLSearchParams();
      if (debouncedAvailQ.trim()) qs.set("q", debouncedAvailQ.trim());
      if (availFilter.item_type) qs.set("item_type", availFilter.item_type);
      if (availFilter.location_code) qs.set("location_code", availFilter.location_code);
      if (availFilter.stock_status && availFilter.stock_status !== "ALL") {
        qs.set("stock_status", availFilter.stock_status);
      }
      qs.set("page", String(availFilter.page));
      qs.set("page_size", String(availFilter.page_size));
      const data = await apiFetch<AvailableStockPage>(`/api/inventory/available-stock?${qs.toString()}`);
      setAvailableStockPage(data);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Lỗi tải danh sách tồn khả dụng.");
    } finally {
      setAvailableStockLoading(false);
    }
  }, [
    apiFetch,
    authChecked,
    authUser,
    availFilter.item_type,
    availFilter.location_code,
    availFilter.page,
    availFilter.page_size,
    availFilter.stock_status,
    debouncedAvailQ,
    perms,
    showToast,
  ]);

  useEffect(() => {
    if (section === "available_stock") {
      void loadAvailableStock();
    }
  }, [loadAvailableStock, section]);

  // FR-SYS-MENU: Intersect tenant menu visibility config with actor RBAC permissions
  const visibleMenuKeys = useMemo(() => {
    if (perms.size === 0) {
      return SIDEBAR_MENU_META.filter((m) => menuVisibility[m.id] === true).map((m) => m.id);
    }
    return evaluateVisibleMenus(menuVisibility, perms);
  }, [menuVisibility, perms]);

  const visibleSidebarItems = useMemo(
    () => SIDEBAR_MENU_META.filter((m) => visibleMenuKeys.includes(m.id)),
    [visibleMenuKeys],
  );

  // Gracefully redirect away if current tab is disabled for the tenant or forbidden by RBAC
  useEffect(() => {
    if (perms.size === 0) return;
    if (!visibleMenuKeys.includes(section)) {
      if (!menuVisibility[section]) {
        const def = MENU_DEFINITIONS.find((m) => m.key === section);
        setMenuDisabledBanner(
          `Mục "${def?.labelVi ?? section}" hiện đang bị tắt bởi quản trị hệ thống.`,
        );
      }
      const fallback = visibleMenuKeys[0];
      if (fallback) {
        setSection(fallback);
        if (typeof window !== "undefined") {
          window.history.replaceState(null, "", `/?tab=${fallback}`);
        }
      }
    }
  }, [menuVisibility, perms, section, visibleMenuKeys]);

  const filteredOrderProducts = useMemo(() => {
    const q = debouncedOrderSku.trim().toLowerCase();
    if (!q) return products;
    return products.filter(
      (p) =>
        p.sku_code.toLowerCase().includes(q) ||
        p.name.toLowerCase().includes(q) ||
        p.color_name.toLowerCase().includes(q),
    );
  }, [debouncedOrderSku, products]);

  const selectedOrder = useMemo(
    () => orders.find((o) => o.order_no === selectedOrderNo || o.id === selectedOrderNo) ?? null,
    [orders, selectedOrderNo],
  );

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === selectedProductId || p.sku_code === selectedProductId) ?? null,
    [products, selectedProductId],
  );

  const handleExportNxtCsv = async () => {
    if (!perms.has("nxt.data_export")) {
      showToast("Vai trò hiện tại không có quyền xuất CSV NXT (nxt.data_export).");
      return;
    }
    const qs = new URLSearchParams();
    if (nxtFilter.skuQ) qs.set("sku_q", nxtFilter.skuQ);
    if (nxtFilter.orderQ) qs.set("order_q", nxtFilter.orderQ);
    if (nxtFilter.from) qs.set("from", nxtFilter.from);
    if (nxtFilter.to) qs.set("to", nxtFilter.to);
    const exportHeaders: Record<string, string> = { "x-inventory-role": role };
    if (isPreviewHeadersEnabled) {
      exportHeaders["x-inventory-preview-mode"] = "1";
    }
    const res = await fetch(`/api/inventory/nxt/export.csv?${qs.toString()}`, {
      headers: exportHeaders,
    });
    if (!res.ok) {
      showToast("Không thể xuất CSV NXT.");
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "nhap_xuat_ton_kho_xuong_binh_an.csv";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Đã xuất báo cáo NXT (CSV).");
  };

  const handleCreateOddLotDisposal = async (productId: string, skuCode: string, oddLotQty: number) => {
    try {
      const slip = await apiFetch<InventoryDocumentRecord>("/api/inventory/disposals/odd-lots", {
        method: "POST",
        body: JSON.stringify({ product_id: productId }),
      });
      showToast(`Bước 1/2: Đã tạo phiếu xuất hủy ${slip.document_no} cho ${skuCode} (${oddLotQty}m lẻ). Chờ xác nhận hủy.`);
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể tạo phiếu xuất hủy vải lẻ.");
    }
  };

  const downloadSlipZaloPng = () => {
    if (!slipPreview) return;
    const canvas = document.createElement("canvas");
    canvas.width = 1080;
    canvas.height = 720;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#7A1C24";
    ctx.lineWidth = 6;
    ctx.strokeRect(24, 24, canvas.width - 48, canvas.height - 48);
    ctx.fillStyle = "#7A1C24";
    ctx.font = "bold 32px 'Be Vietnam Pro', Inter, sans-serif";
    const title =
      slipPreview.kind === "PROVISIONAL"
        ? "PHIẾU TẠM TÍNH — KHO XƯỞNG BÌNH AN"
        : slipPreview.kind === "INBOUND"
          ? "PHIẾU NHẬP KHO — KHO XƯỞNG BÌNH AN"
          : "PHIẾU XUẤT KHO — KHO XƯỞNG BÌNH AN";
    ctx.fillText(title, 56, 92);
    ctx.font = "600 22px 'Be Vietnam Pro', Inter, sans-serif";
    ctx.fillStyle = "#1B498E";
    const code = slipPreview.kind === "PROVISIONAL" ? slipPreview.order.order_no : slipPreview.doc.document_no;
    ctx.fillText(`Số phiếu: ${code}  |  File: ${slipPreview.fileBase}.png`, 56, 138);
    const link = document.createElement("a");
    link.download = `${slipPreview.fileBase}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
    showToast(`Đã tải ảnh Zalo: ${slipPreview.fileBase}.png`);
  };

  const handleCreateOrder = async () => {
    try {
      await apiFetch("/api/inventory/orders", {
        method: "POST",
        body: JSON.stringify({
          customer_name: orderForm.customer_name,
          customer_phone: orderForm.customer_phone,
          delivery_address: orderForm.delivery_address,
          salesperson_name: orderForm.salesperson_name,
          bank_account_info: orderForm.bank_account_info,
          discount_pct: Number(orderForm.discount_pct || 0),
          vat_pct: Number(orderForm.vat_pct || 0),
          shipping_fee: Number(orderForm.shipping_fee || 0),
          items: [
            {
              product_id: orderForm.product_id,
              pack_spec: orderForm.pack_spec,
              sets_qty: Number(orderForm.sets_qty || 0),
              qty: Number(orderForm.qty || 1),
              unit_price: Number(orderForm.unit_price || 0),
            },
          ],
        }),
      });
      setShowOrderModal(false);
      showToast("Đã tạo đơn hàng (DRAFT) & lưu snapshot giá/quy cách.");
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Lỗi tạo đơn");
    }
  };

  const resolveLineLiveAvailability = useCallback(
    (productId: string, skuCode: string) => {
      if (clonedOrderNotice && clonedOrderNotice.lineAvailability[productId]) {
        return clonedOrderNotice.lineAvailability[productId];
      }
      const prod = products.find((p) => p.id === productId || p.sku_code === skuCode);
      if (!prod) return null;
      const rawAvail = Math.max(0, Math.round((prod.on_hand_qty - prod.reserved_qty) * 100) / 100);
      const sellableFloor =
        prod.sellable_qty !== undefined
          ? prod.sellable_qty
          : prod.item_type === "FABRIC"
            ? Math.floor(rawAvail)
            : rawAvail;
      return {
        product_id: prod.id,
        sku_code: prod.sku_code,
        item_type: prod.item_type,
        unit: prod.unit,
        on_hand_qty: prod.on_hand_qty,
        reserved_qty: prod.reserved_qty,
        available_qty: rawAvail,
        sellable_floor_qty: sellableFloor,
      };
    },
    [clonedOrderNotice, products],
  );

  const startEditDraftOrder = (order: OrderRecord) => {
    setDraftOrderEdit({
      orderId: order.id,
      customer_name: order.customer_name,
      customer_phone: order.customer_phone,
      delivery_address: order.delivery_address,
      items: order.items.map((it) => ({
        id: it.id,
        product_id: it.product_id,
        sku_code: it.sku_code,
        product_name: it.product_name,
        pack_spec: it.pack_spec,
        unit: it.unit,
        sets_qty: it.sets_qty,
        qty: String(it.qty),
        unit_price: String(it.unit_price),
        note: it.note ?? "",
      })),
    });
  };

  const handleSaveDraftOrder = async () => {
    if (!draftOrderEdit) return;
    try {
      await apiFetch<OrderRecord>(`/api/inventory/orders/${draftOrderEdit.orderId}`, {
        method: "PATCH",
        body: JSON.stringify({
          customer_name: draftOrderEdit.customer_name.trim(),
          customer_phone: draftOrderEdit.customer_phone.trim(),
          delivery_address: draftOrderEdit.delivery_address.trim(),
          items: draftOrderEdit.items.map((it) => ({
            product_id: it.product_id,
            sku_code: it.sku_code,
            pack_spec: it.pack_spec,
            unit: it.unit,
            sets_qty: Number(it.sets_qty || 0),
            qty: Number(it.qty || 1),
            unit_price: Number(it.unit_price || 0),
            note: it.note.trim() || null,
          })),
        }),
      });
      setDraftOrderEdit(null);
      showToast("Đã lưu thay đổi đơn hàng nháp.");
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể cập nhật đơn hàng nháp");
    }
  };

  const handleConfirmOrder = async (
    order: OrderRecord,
    override?: { allow_overdraft: boolean; override_reason: string },
  ) => {
    try {
      const res = await apiFetch<ConfirmOrderResult>(`/api/inventory/orders/${order.id}/confirm`, {
        method: "POST",
        body: JSON.stringify(override ?? {}),
      });
      setConfirmOrderShortage(null);
      setDraftOrderEdit(null);
      setClonedOrderNotice(null);
      showToast(
        res.idempotent_replay
          ? `Đơn ${order.order_no} đã xác nhận trước đó (Phiếu xuất bán: ${res.outbound_slip.document_no}).`
          : `Đã xác nhận đơn ${order.order_no} & tự động tạo phiếu xuất bán ${res.outbound_slip.document_no} (DRAFT).`,
      );
      await refreshData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Không thể xác nhận đơn hàng";
      if (!override && msg.toLowerCase().includes("không đủ tồn")) {
        setConfirmOrderShortage({ order, message: msg, overrideReason: "" });
      } else {
        showToast(msg);
      }
    }
  };

  const handleCancelOrder = async (order: OrderRecord) => {
    const reason =
      typeof window !== "undefined"
        ? window.prompt(`Nhập lý do hủy đơn ${order.order_no} (trước khi xuất kho):`, "Khách yêu cầu hủy đơn")
        : "Khách yêu cầu hủy đơn";
    if (reason === null) return;
    try {
      const res = await apiFetch<CancelOrderResult>(`/api/inventory/orders/${order.id}/cancel`, {
        method: "POST",
        body: JSON.stringify({ reason: reason.trim() || "Hủy đơn hàng trước khi xuất kho" }),
      });
      setDraftOrderEdit(null);
      const extra = res.cancelled_outbound_slip
        ? ` • Đã tự động hủy phiếu xuất ${res.cancelled_outbound_slip.document_no}`
        : "";
      const releaseMsg = res.released_reserved ? " • Đã giải phóng tồn tạm giữ" : "";
      showToast(`Đã hủy đơn ${order.order_no}${releaseMsg}${extra}.`);
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể hủy đơn hàng");
    }
  };

  const handleCloneOrder = async (sourceOrder: OrderRecord) => {
    try {
      const res = await apiFetch<CloneOrderResult>(`/api/inventory/orders/${sourceOrder.id}/clone`, {
        method: "POST",
      });
      const availMap: Record<string, OrderLineAvailability> = {};
      for (const line of res.line_availability) {
        availMap[line.product_id] = line;
      }
      setClonedOrderNotice({
        orderId: res.order.id,
        sourceOrderNo: res.source_order_no,
        lineAvailability: availMap,
      });
      await refreshData();
      setSection("orders");
      setSelectedOrderNo(res.order.order_no);
      startEditDraftOrder(res.order);
      showToast(
        `Đã Clone đơn ${res.source_order_no} → ${res.order.order_no} (DRAFT). Kiểm tra tồn khả dụng trước khi lưu/xác nhận.`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể clone đơn hàng");
    }
  };

  const openOrderFromCode = (orderCode: string) => {
    setDetailDoc(null);
    setSection("orders");
    setSelectedOrderNo(orderCode);
    setDraftOrderEdit(null);
  };

  const openOutboundFromIdOrNo = async (idOrNo: string) => {
    setSelectedOrderNo(null);
    setDraftOrderEdit(null);
    setSection("outbound");
    const cached = outboundList.find((d) => d.id === idOrNo || d.document_no === idOrNo);
    if (cached) {
      void openDocDetail("OUTBOUND", cached);
      return;
    }
    try {
      const doc = await apiFetch<InventoryDocumentRecord>(
        `/api/inventory/outbound/${encodeURIComponent(idOrNo)}`,
      );
      setDetailDoc({ kind: "OUTBOUND", doc });
    } catch (err) {
      showToast(err instanceof Error ? err.message : `Không tìm thấy phiếu xuất ${idOrNo}`);
    }
  };

  const handleMarkNotificationRead = async (notificationId: string) => {
    try {
      await apiFetch<NotificationRecord>(`/api/inventory/notifications/${notificationId}/read`, {
        method: "PATCH",
      });
      setNotificationsList((prev) =>
        prev.map((n) => (n.id === notificationId ? { ...n, is_read: true, read_at: new Date().toISOString() } : n)),
      );
      setUnreadNotiCount((c) => Math.max(0, c - 1));
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể đánh dấu đã đọc");
    }
  };

  const handleMarkAllNotificationsRead = async () => {
    try {
      await apiFetch<{ updated_count: number }>("/api/inventory/notifications/read-all", {
        method: "POST",
      });
      const nowIso = new Date().toISOString();
      setNotificationsList((prev) => prev.map((n) => ({ ...n, is_read: true, read_at: n.read_at ?? nowIso })));
      setUnreadNotiCount(0);
      showToast("Đã đánh dấu tất cả thông báo là đã đọc.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể đánh dấu tất cả đã đọc");
    }
  };

  const handleOpenNotificationTarget = async (n: NotificationRecord) => {
    if (!n.is_read) {
      void handleMarkNotificationRead(n.id);
    }
    if (n.entity_type === "ORDER" && n.entity_id) {
      openOrderFromCode(n.entity_id);
      return;
    }
    if (n.entity_type === "OUTBOUND" && n.entity_id) {
      await openOutboundFromIdOrNo(n.entity_id);
      return;
    }
    if (n.entity_type === "INBOUND" && n.entity_id) {
      setSection("inbound");
      const cached = inboundList.find((d) => d.id === n.entity_id || d.document_no === n.entity_id);
      if (cached) {
        void openDocDetail("INBOUND", cached);
      } else {
        try {
          const doc = await apiFetch<InventoryDocumentRecord>(
            `/api/inventory/inbound/${encodeURIComponent(n.entity_id)}`,
          );
          setDetailDoc({ kind: "INBOUND", doc });
        } catch {
          // Stay on inbound list
        }
      }
      return;
    }
    if (n.entity_type === "DISPOSAL") {
      setSection("disposal");
      return;
    }
    if (n.entity_type === "USER") {
      if (perms.has("users.manage")) {
        setSection("users");
      }
      return;
    }
    if (n.entity_type === "RETROACTIVE_REQUEST") {
      setSection("eod");
    }
  };

  const openCreateProductModal = () => {
    setEditingProduct(null);
    setProductForm({
      sku_code: "",
      width_cm: "320",
      name: "",
      item_type: "FABRIC",
      pack_spec: "Cây 50m",
      unit: "m",
      conversion_factor: "1",
      description: "",
      status: "ACTIVE",
      default_cost: 95000,
      sale_price: 130000,
      on_hand_qty: 0,
    });
    setShowProductModal(true);
  };

  const openEditProductModal = (prod: ProductMasterDto) => {
    setEditingProduct(prod);
    setProductForm({
      sku_code: prod.sku_code,
      width_cm: prod.width_cm !== null && prod.width_cm !== undefined ? String(prod.width_cm) : "",
      name: prod.name,
      item_type: prod.item_type,
      pack_spec: prod.pack_spec,
      unit: prod.unit,
      conversion_factor: String(prod.conversion_factor ?? prod.unit_conversions?.[0]?.factor ?? 1),
      description: prod.description ?? "",
      status: prod.status,
      default_cost: prod.default_cost ?? 0,
      sale_price: prod.sale_price ?? 0,
      on_hand_qty: prod.on_hand_qty ?? 0,
    });
    setShowProductModal(true);
  };

  const handleSaveProduct = async () => {
    try {
      if (editingProduct) {
        const isLocked = (editingProduct.tx_count ?? 0) > 0;
        const payload: Record<string, unknown> = {
          name: productForm.name,
          item_type: productForm.item_type,
          width_cm: productForm.item_type === "FABRIC" && productForm.width_cm ? Number(productForm.width_cm) : null,
          description: productForm.description,
          status: productForm.status,
          expected_version: editingProduct.version,
        };
        if (!isLocked) {
          payload.sku_code = productForm.sku_code;
          payload.pack_spec = productForm.pack_spec;
          payload.unit = productForm.unit;
          payload.conversion_factor = Number(productForm.conversion_factor || 1);
        }
        await apiFetch(`/api/inventory/products/${editingProduct.id}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        setShowProductModal(false);
        setEditingProduct(null);
        showToast("Đã cập nhật thông tin sản phẩm.");
      } else {
        await apiFetch("/api/inventory/products", {
          method: "POST",
          body: JSON.stringify({
            sku_code: productForm.sku_code,
            width_cm: productForm.item_type === "FABRIC" && productForm.width_cm ? Number(productForm.width_cm) : null,
            name: productForm.name,
            item_type: productForm.item_type,
            pack_spec: productForm.pack_spec,
            unit: productForm.unit,
            conversion_factor: Number(productForm.conversion_factor || 1),
            description: productForm.description,
            default_cost: Number(productForm.default_cost || 0),
            sale_price: Number(productForm.sale_price || 0),
            on_hand_qty: Number(productForm.on_hand_qty || 0),
          }),
        });
        setShowProductModal(false);
        showToast("Đã thêm sản phẩm mới.");
      }
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Lỗi lưu sản phẩm");
    }
  };

  const handleToggleProductStatus = async (prod: ProductMasterDto) => {
    const nextStatus = prod.status === "ACTIVE" ? "ARCHIVED" : "ACTIVE";
    try {
      await apiFetch(`/api/inventory/products/${prod.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: nextStatus, expected_version: prod.version }),
      });
      showToast(
        nextStatus === "ARCHIVED"
          ? `Đã chuyển ${prod.sku_code} sang Ngừng kinh doanh.`
          : `Đã kích hoạt lại sản phẩm ${prod.sku_code}.`,
      );
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể đổi trạng thái sản phẩm");
    }
  };

  const handleDeleteProduct = async (prod: ProductMasterDto) => {
    if ((prod.tx_count ?? 0) > 0) {
      showToast(FR_PROD_DELETE_LOCKED_MESSAGE);
      return;
    }
    try {
      await apiFetch(`/api/inventory/products/${prod.id}`, { method: "DELETE" });
      showToast(`Đã xóa sản phẩm ${prod.sku_code}.`);
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : FR_PROD_DELETE_LOCKED_MESSAGE);
    }
  };

  const handleExportAvailableStockCsv = async () => {
    const qs = new URLSearchParams();
    if (debouncedAvailQ.trim()) qs.set("q", debouncedAvailQ.trim());
    if (availFilter.item_type) qs.set("item_type", availFilter.item_type);
    if (availFilter.location_code) qs.set("location_code", availFilter.location_code);
    if (availFilter.stock_status && availFilter.stock_status !== "ALL") {
      qs.set("stock_status", availFilter.stock_status);
    }
    const exportHeaders: Record<string, string> = { "x-inventory-role": role };
    if (isPreviewHeadersEnabled) {
      exportHeaders["x-inventory-preview-mode"] = "1";
    }
    const res = await fetch(`/api/inventory/available-stock/export.csv?${qs.toString()}`, {
      cache: "no-store",
      headers: exportHeaders,
    });
    if (!res.ok) {
      showToast("Không thể xuất dữ liệu tồn khả dụng.");
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "ton_kha_dung_kho_xuong_binh_an.csv";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Đã xuất dữ liệu Tồn khả dụng (CSV kèm dòng TỔNG CỘNG).");
  };

  const openDocDetail = async (kind: "INBOUND" | "OUTBOUND", doc: InventoryDocumentRecord) => {
    setDetailDoc({ kind, doc });
    try {
      const fresh = await apiFetch<InventoryDocumentRecord>(
        `/api/inventory/${kind === "INBOUND" ? "inbound" : "outbound"}/${doc.id}`,
      );
      setDetailDoc({ kind, doc: fresh });
    } catch {
      // Keep list row snapshot if detail reload fails
    }
  };

  const openDocEditModal = (kind: "INBOUND" | "OUTBOUND", doc: InventoryDocumentRecord) => {
    setEditingDoc({
      kind,
      doc,
      doc_date: doc.doc_date,
      receiver_name: doc.receiver_name ?? "",
      ref_order_code: doc.ref_order_code ?? "",
      note: doc.note ?? "",
      qty: doc.items[0] ? String(doc.items[0].qty) : "",
      unit_cost: doc.items[0]?.unit_cost !== undefined ? String(doc.items[0].unit_cost) : "",
    });
  };

  const handleSaveDocEdit = async () => {
    if (!editingDoc) return;
    try {
      const endpoint =
        editingDoc.kind === "INBOUND"
          ? `/api/inventory/inbound/${editingDoc.doc.id}`
          : `/api/inventory/outbound/${editingDoc.doc.id}`;
      const payload: Record<string, unknown> = {
        doc_date: editingDoc.doc_date,
        note: editingDoc.note,
      };
      if (editingDoc.qty.trim()) {
        payload.qty = Number(editingDoc.qty);
      }
      if (editingDoc.kind === "INBOUND") {
        if (editingDoc.unit_cost.trim() && canSeeCost) {
          payload.unit_cost = Number(editingDoc.unit_cost);
        }
      } else {
        if (editingDoc.receiver_name.trim()) payload.receiver_name = editingDoc.receiver_name.trim();
        payload.ref_order_code = editingDoc.ref_order_code.trim() || null;
      }
      const updated = await apiFetch<InventoryDocumentRecord>(endpoint, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      setEditingDoc(null);
      if (detailDoc && detailDoc.doc.id === updated.id) {
        setDetailDoc({ kind: editingDoc.kind, doc: updated });
      }
      showToast(`Đã cập nhật phiếu ${updated.document_no}.`);
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể cập nhật phiếu.");
    }
  };

  const handleDeleteDoc = async (kind: "INBOUND" | "OUTBOUND", doc: InventoryDocumentRecord) => {
    try {
      const endpoint =
        kind === "INBOUND"
          ? `/api/inventory/inbound/${doc.id}`
          : `/api/inventory/outbound/${doc.id}`;
      await apiFetch(endpoint, { method: "DELETE" });
      if (detailDoc?.doc.id === doc.id) {
        setDetailDoc(null);
      }
      showToast(`Đã xóa phiếu ${doc.document_no}.`);
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể xóa phiếu.");
    }
  };

  const openRetroactiveForDoc = (kind: "INBOUND" | "OUTBOUND", doc: InventoryDocumentRecord) => {
    setDetailDoc(null);
    setRetroForm((f) => ({
      ...f,
      entity_type: kind,
      entity_id: doc.document_no,
      action_type: "EDIT",
      new_qty: doc.items[0] ? String(doc.items[0].qty) : "",
      new_unit_cost: doc.items[0]?.unit_cost !== undefined ? String(doc.items[0].unit_cost) : "",
    }));
    setSection("eod");
    showToast(`Đã mở biểu mẫu duyệt hồi tố (<= 1 tháng) cho ${doc.document_no}.`);
  };

  const handleCreateInbound = async () => {
    try {
      await apiFetch("/api/inventory/inbound", {
        method: "POST",
        body: JSON.stringify({
          doc_date: inboundForm.doc_date,
          supplier_code: inboundForm.is_leftover_return ? null : inboundForm.supplier_code,
          is_leftover_return: inboundForm.is_leftover_return,
          note: inboundForm.note || null,
          items: [
            {
              product_id: inboundForm.product_id,
              qty: Number(inboundForm.qty),
              unit_cost: inboundForm.is_leftover_return ? null : Number(inboundForm.unit_cost),
            },
          ],
        }),
      });
      setShowInboundModal(false);
      showToast(
        inboundForm.is_leftover_return
          ? "Đã tạo phiếu nhập lại vải dư (áp dụng giá vốn mặc định của SKU)."
          : "Đã tạo phiếu nhập kho (100% SL chứng từ NCC).",
      );
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Lỗi tạo phiếu nhập");
    }
  };

  const handleConfirmInbound = async (docId: string) => {
    try {
      await apiFetch(`/api/inventory/inbound/${docId}/confirm`, { method: "POST" });
      showToast("Đã xác nhận nhập kho, cập nhật tồn & giá vốn bình quân.");
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể xác nhận nhập kho");
    }
  };

  const handleCreateOutbound = async () => {
    try {
      await apiFetch("/api/inventory/outbound", {
        method: "POST",
        body: JSON.stringify({
          doc_date: outboundForm.doc_date,
          outbound_reason: outboundForm.outbound_reason,
          ref_order_code: outboundForm.ref_order_code || null,
          receiver_name: outboundForm.receiver_name,
          note: outboundForm.note || null,
          items: [{ product_id: outboundForm.product_id, qty: Number(outboundForm.qty) }],
        }),
      });
      setShowOutboundModal(false);
      showToast("Đã tạo phiếu xuất kho.");
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Lỗi tạo phiếu xuất");
    }
  };

  const isOutboundItemHoldEligible = useCallback(
    (item: InventoryDocumentRecord["items"][number]): boolean => {
      if (typeof item.supports_odd_lot_disposal === "boolean") {
        return item.supports_odd_lot_disposal;
      }
      const prod = products.find((p) => p.id === item.product_id);
      return Boolean(prod?.supports_odd_lot_disposal);
    },
    [products],
  );

  const openConfirmOutboundFlow = (doc: InventoryDocumentRecord) => {
    const isDisp = Boolean(doc.is_disposal) || doc.outbound_reason === "DISPOSAL";
    const eligibleItems = isDisp ? [] : doc.items.filter(isOutboundItemHoldEligible);
    if (eligibleItems.length === 0) {
      // No supports_odd_lot_disposal=true lines -> confirm directly without showing opt-in hold UI
      void handleConfirmOutbound(doc.id, []);
      return;
    }
    const baseSeq = (disposalHoldReport?.items.length ?? 0) + 1;
    const drafts: Record<string, ConfirmHoldDraft> = {};
    eligibleItems.forEach((it, idx) => {
      drafts[it.id] = {
        enabled: false, // Opt-in: ALWAYS OFF by default
        qty: "",
        label_code: suggestDisposalLabel(baseSeq + idx),
        reason: "SHORT_END_LT_1M",
        photo_url: "",
        note: "",
      };
    });
    setConfirmHoldDrafts(drafts);
    setConfirmOutboundTarget(doc);
  };

  const handleConfirmOutbound = async (docId: string, disposalHolds: DisposalHoldInput[] = []) => {
    try {
      await apiFetch(`/api/inventory/outbound/${docId}/confirm`, {
        method: "POST",
        body: JSON.stringify({ allow_overdraft: false, disposal_holds: disposalHolds }),
      });
      setConfirmOutboundTarget(null);
      setConfirmHoldDrafts({});
      showToast(
        disposalHolds.length > 0
          ? `Đã xác nhận xuất kho & đưa ${disposalHolds.length} khúc dư vào khu chờ hủy (DISPOSAL_HOLD).`
          : "Đã xác nhận xuất kho & trừ tồn.",
      );
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể xác nhận xuất kho");
    }
  };

  const submitConfirmOutboundModal = async () => {
    if (!confirmOutboundTarget) return;
    const holds: DisposalHoldInput[] = [];
    for (const item of confirmOutboundTarget.items) {
      if (!isOutboundItemHoldEligible(item)) continue;
      const d = confirmHoldDrafts[item.id];
      if (!d?.enabled) continue;
      const qtyNum = Number(d.qty);
      if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
        showToast(`Vui lòng nhập số mét đo thực tế (> 0) cho dòng ${item.sku_code}.`);
        return;
      }
      holds.push({
        product_id: item.product_id,
        qty: qtyNum,
        label_code: d.label_code.trim() || undefined,
        reason: d.reason,
        photo_url: d.photo_url.trim() || null,
        note: d.note.trim() || null,
      });
    }
    await handleConfirmOutbound(confirmOutboundTarget.id, holds);
  };

  const applyHoldDatePreset = (preset: "ALL" | "TODAY" | "WEEK") => {
    const todayIso = new Date().toISOString().slice(0, 10);
    if (preset === "ALL") {
      setHoldFilter((f) => ({ ...f, preset, from: "", to: "" }));
    } else if (preset === "TODAY") {
      setHoldFilter((f) => ({ ...f, preset, from: todayIso, to: todayIso }));
    } else {
      const weekAgo = new Date(Date.now() - 6 * 86400 * 1000).toISOString().slice(0, 10);
      setHoldFilter((f) => ({ ...f, preset, from: weekAgo, to: todayIso }));
    }
  };

  const handleCreateBatchDisposalFromHolds = async () => {
    if (selectedHoldIds.length === 0) {
      showToast("Vui lòng tích chọn ít nhất 1 khúc chờ hủy (PENDING_DISPOSAL) để gộp phiếu.");
      return;
    }
    try {
      const res = await apiFetch<{ document_no?: string; document?: { document_no: string }; lot_count: number }>(
        "/api/inventory/disposals/holds/batch-slip",
        {
          method: "POST",
          body: JSON.stringify({ hold_ids: selectedHoldIds }),
        },
      );
      const docNo = res.document_no ?? res.document?.document_no ?? "PXH";
      setSelectedHoldIds([]);
      showToast(`Bước 1/2: Đã gộp ${res.lot_count} khúc chờ hủy vào phiếu ${docNo} (IS_DISPOSAL = TRUE). Vui lòng xác nhận hủy ở danh sách phiếu xuất.`);
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể gộp phiếu xuất hủy.");
    }
  };

  const handleConfirmRefund = async () => {
    if (!refundTarget) return;
    try {
      await apiFetch(`/api/inventory/orders/${refundTarget.id}/refund`, {
        method: "POST",
        body: JSON.stringify({
          amount: Number(refundForm.amount),
          method: refundForm.method,
          transaction_ref: refundForm.transaction_ref,
          note: refundForm.note || "Hoàn tiền đơn hàng",
        }),
      });
      setRefundTarget(null);
      showToast("Đã xác nhận hoàn tiền thành công.");
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể hoàn tiền");
    }
  };

  const getPendingDraft = (u: StaffUser) => {
    const defaultWh = rbacMeta?.warehouses?.[0]?.id ?? "";
    return pendingDrafts[u.id] ?? { role: "SALES" as RoleKey, warehouse_id: defaultWh, note: "" };
  };

  const handleApprovePendingUser = async (u: StaffUser) => {
    const draft = getPendingDraft(u);
    if (!draft.warehouse_id) {
      showToast("Vui lòng chọn kho mặc định trước khi phê duyệt.");
      return;
    }
    try {
      await apiFetch(`/api/inventory/users/${u.id}/approve`, {
        method: "POST",
        body: JSON.stringify({
          role: draft.role,
          warehouse_id: draft.warehouse_id,
          note: draft.note || undefined,
        }),
      });
      showToast(`Đã duyệt & cấp quyền ${draft.role} cho ${u.email ?? u.full_name}.`);
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể duyệt tài khoản.");
    }
  };

  const handleRejectPendingUser = async (u: StaffUser) => {
    const draft = getPendingDraft(u);
    try {
      await apiFetch(`/api/inventory/users/${u.id}/reject`, {
        method: "POST",
        body: JSON.stringify({ reason: draft.note || "Không thuộc phạm vi nhân sự kho" }),
      });
      showToast(`Đã từ chối tài khoản ${u.email ?? u.full_name}.`);
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể từ chối tài khoản.");
    }
  };

  const handleRunEodJob = async () => {
    try {
      const res = await apiFetch<{ status: string; start_date: string; end_date: string; snapshots_upserted: number }>(
        "/api/inventory/jobs/eod-recalc",
        { method: "POST", body: JSON.stringify({}) },
      );
      showToast(
        res.status === "SKIPPED_LOCKED"
          ? "Job cuối ngày đang chạy ở tiến trình khác (đã khóa advisory lock)."
          : `Job chốt sổ 22h hoàn tất (${res.start_date} → ${res.end_date}, cập nhật ${res.snapshots_upserted} snapshot NXT).`,
      );
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể chạy job cuối ngày.");
    }
  };

  const handleSubmitRetroRequest = async () => {
    if (!retroForm.entity_id.trim() || !retroForm.reason.trim()) {
      showToast("Vui lòng nhập mã/ID chứng từ và lý do sửa/hủy hồi tố.");
      return;
    }
    const newValues: Record<string, unknown> = {};
    if (retroForm.action_type === "EDIT") {
      if (retroForm.new_qty.trim()) newValues.qty = Number(retroForm.new_qty);
      if (retroForm.new_unit_cost.trim()) newValues.unit_cost = Number(retroForm.new_unit_cost);
    }
    try {
      const res = await apiFetch<{
        request: RetroactiveApprovalRequest;
        email_dispatch: { to: string; approval_url: string; mode: string };
      }>("/api/inventory/retroactive-requests", {
        method: "POST",
        body: JSON.stringify({
          entity_type: retroForm.entity_type,
          entity_id: retroForm.entity_id.trim(),
          action_type: retroForm.action_type,
          new_values: newValues,
          reason: retroForm.reason.trim(),
          approver_email: retroForm.approver_email.trim() || undefined,
        }),
      });
      setLastApprovalLink(res.email_dispatch.approval_url);
      setRetroForm((f) => ({ ...f, entity_id: "", new_qty: "", new_unit_cost: "", reason: "" }));
      showToast(`Đã tạo yêu cầu duyệt hồi tố & gửi email 1 lần tới ${res.email_dispatch.to}.`);
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể tạo yêu cầu hồi tố.");
    }
  };

  const handleReviewRetroRequest = async (id: string, decision: "APPROVE" | "REJECT") => {
    try {
      const res = await apiFetch<{ status: string; dirty_from_date?: string | null }>(
        `/api/inventory/retroactive-requests/${id}/review`,
        {
          method: "POST",
          body: JSON.stringify({ decision }),
        },
      );
      showToast(
        decision === "APPROVE"
          ? `Đã duyệt hồi tố! Đánh dấu is_dirty từ ${res.dirty_from_date ?? "ngày chứng từ"} cho job 22:00–23:59.`
          : "Đã từ chối yêu cầu hồi tố.",
      );
      await refreshData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Không thể xử lý yêu cầu hồi tố.");
    }
  };

  // Blocking gate for Gmail users who are PENDING_APPROVAL, REJECTED, or SUSPENDED
  if (authChecked && authUser && authUser.status !== "ACTIVE") {
    const isRejected = authUser.status === "REJECTED";
    const isSuspended = authUser.status === "SUSPENDED";
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, background: "#F4F6F9" }}>
        <div className="card" style={{ maxWidth: 500, width: "100%", padding: 28, textAlign: "center", display: "flex", flexDirection: "column", gap: 14 }}>
          <img
            src="/logo-binhan.png"
            alt="Kho Xưởng Bình An"
            style={{ width: 64, height: 64, objectFit: "contain", margin: "0 auto", display: "block" }}
          />
          <div style={{ fontSize: 13, fontWeight: 800, color: "#7A1C24" }}>KHO XƯỞNG BÌNH AN</div>
          <h2 style={{ margin: 0, fontSize: 21, color: "#111827" }}>
            {isRejected
              ? "Tài khoản bị từ chối cấp quyền"
              : isSuspended
                ? "Tài khoản đang bị tạm khóa"
                : "Tài khoản đang chờ Admin phê duyệt"}
          </h2>
          <p style={{ margin: 0, fontSize: 13.5, color: "#475569", lineHeight: 1.5 }}>
            {isRejected
              ? `Yêu cầu truy cập cho ${authUser.email ?? authUser.account_identifier} đã bị từ chối.${authUser.rejection_reason ? ` Lý do: ${authUser.rejection_reason}` : ""}`
              : isSuspended
                ? "Phiên truy cập của bạn đã bị thu hồi real-time. Vui lòng liên hệ Chủ doanh nghiệp / Quản trị kho."
                : "Tài khoản Gmail của bạn đã được ghi nhận ở trạng thái PENDING_APPROVAL. Bạn chưa thể đọc hoặc ghi dữ liệu kho cho đến khi Admin chọn vai trò và kho mặc định."}
          </p>
          <div style={{ background: "#f1f5f9", borderRadius: 10, padding: 12, fontSize: 12.5, textAlign: "left" }}>
            <div><strong>Họ tên:</strong> {authUser.full_name}</div>
            <div><strong>Email Gmail:</strong> <span style={{ fontFamily: "monospace" }}>{authUser.email ?? authUser.account_identifier}</span></div>
            <div><strong>Trạng thái:</strong> <span className="badge badge-amber">{authUser.status}</span></div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <button className="btn btn-primary" onClick={() => void loadAuthSession()}>
              Kiểm tra lại trạng thái phê duyệt
            </button>
            <Link href="/pending-approval" className="btn btn-outline" style={{ textDecoration: "none", textAlign: "center" }}>
              Mở trang chi tiết trạng thái
            </Link>
            <button className="btn btn-danger-outline" onClick={() => void handleLogout()}>
              Đăng xuất Gmail
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      {/* HEADER */}
      <header className="top-header">
        <div className="brand-group">
          <img src="/logo-binhan.png" alt="Kho Xưởng Bình An" className="brand-logo-img" />
          <div>
            <div className="brand-title">
              {lang === "vi" ? "Kho Xưởng Bình An" : "Binh An Warehouse"}
            </div>
            <div style={{ fontSize: 11.5, color: "#4B5563" }}>
              {lang === "vi" ? "Web Admin v9 — Quản trị tồn kho & đơn hàng" : "Web Admin v9 — Inventory & Orders"}
            </div>
          </div>
        </div>

        <div className="header-controls">
          {(!authUser || previewMode) && (
            <div style={{ display: "flex", alignItems: "center", gap: 6, background: "#f1f5f9", padding: "4px 10px", borderRadius: 10, fontSize: 12 }}>
              <span style={{ color: "#64748b", fontWeight: 600 }}>{lang === "vi" ? "Vai trò:" : "Role:"}</span>
              <select
                aria-label="Vai trò xem trước"
                value={role}
                onChange={(e) => {
                  setRole(e.target.value as RoleKey);
                  setSelectedOrderNo(null);
                  setSelectedProductId(null);
                }}
                style={{ border: "1px solid #cbd5e1", borderRadius: 6, padding: "3px 8px", fontWeight: 700, background: "#fff" }}
              >
                {ROLE_OPTIONS.map((r) => (
                  <option key={r.key} value={r.key}>
                    {lang === "vi" ? r.vi : r.en}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div style={{ display: "flex", background: "#f1f5f9", padding: 3, borderRadius: 8 }}>
            <button onClick={() => setLang("vi")} className="btn btn-sm" style={{ background: lang === "vi" ? "#fff" : "transparent", color: lang === "vi" ? "#1e3a8a" : "#64748b" }}>VI</button>
            <button onClick={() => setLang("en")} className="btn btn-sm" style={{ background: lang === "en" ? "#fff" : "transparent", color: lang === "en" ? "#1e3a8a" : "#64748b" }}>EN</button>
          </div>
        </div>
      </header>

      <div className="body-layout">
        {/* SIDEBAR */}
        <aside className="sidebar">
          <div className="sidebar-nav">
            {visibleSidebarItems.map((item) => (
              <button
                key={item.id}
                onClick={() => {
                  setSection(item.id);
                  setMenuDisabledBanner(null);
                  setSelectedOrderNo(null);
                  setSelectedProductId(null);
                  if (typeof window !== "undefined") {
                    window.history.replaceState(null, "", `/?tab=${item.id}`);
                  }
                }}
                className={`nav-btn ${section === item.id ? "active" : ""}`}
              >
                <span>{item.icon}</span>
                <span>{lang === "vi" ? item.vi : item.en}</span>
                {item.id === "notifications" && unreadNotiCount > 0 && (
                  <span
                    className="tabular"
                    style={{
                      marginLeft: "auto",
                      background: "#dc2626",
                      color: "#ffffff",
                      borderRadius: 999,
                      padding: "1px 8px",
                      fontSize: 11,
                      fontWeight: 800,
                    }}
                  >
                    {unreadNotiCount}
                  </span>
                )}
                {item.id === "users" && (rbacMeta?.pending_users?.length ?? 0) > 0 && (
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
                    {rbacMeta?.pending_users.length}
                  </span>
                )}
              </button>
            ))}
          </div>

          <div className="sidebar-footer">
            {authUser ? (
              <div className="sidebar-profile-card">
                <div className="sidebar-profile-name">
                  {authUser.email ?? authUser.account_identifier}
                </div>
                <span className="sidebar-profile-role">
                  {ROLE_OPTIONS.find((r) => r.key === authUser.role)?.vi ?? authUser.role}
                </span>
                {authUser.role === "OWNER" && (
                  <button
                    type="button"
                    className="sidebar-logout-btn"
                    style={{ padding: "6px 10px", fontSize: 11.5 }}
                    onClick={() => setPreviewMode((v) => !v)}
                  >
                    {previewMode ? "Về quyền thật" : "Xem thử vai trò"}
                  </button>
                )}
                <PwaInstallPrompt variant="menu-item" />
                <button
                  type="button"
                  className="sidebar-logout-btn"
                  onClick={() => void handleLogout()}
                >
                  Đăng xuất
                </button>
              </div>
            ) : (
              <Link
                href="/login"
                className="sidebar-logout-btn"
                style={{ textDecoration: "none", textAlign: "center", display: "block" }}
              >
                Đăng nhập
              </Link>
            )}
          </div>
        </aside>

        {/* MAIN CONTENT */}
        <main className="main-area">
          {menuDisabledBanner && (
            <div
              role="status"
              style={{
                marginBottom: 14,
                padding: "10px 14px",
                borderRadius: 10,
                background: "#fffbeb",
                border: "1px solid #fcd34d",
                color: "#92400e",
                fontSize: 13,
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 10,
              }}
            >
              <span>{menuDisabledBanner}</span>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => setMenuDisabledBanner(null)}
              >
                Đóng
              </button>
            </div>
          )}

          {/* FR-AVAIL: TỒN KHẢ DỤNG (EXACT 12 COLUMNS, SERVER-SIDE PAGINATION) */}
          {section === "available_stock" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 20 }}>Tồn khả dụng</h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12, color: "#64748b" }}>
                    Theo dõi tồn thực tế, tồn tạm giữ và khả dụng bán (Tồn thực tế − Tồn tạm giữ) theo từng SKU.
                  </p>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    className="btn btn-outline"
                    onClick={() =>
                      setAvailFilter({
                        q: "",
                        item_type: "",
                        location_code: "",
                        stock_status: "ALL",
                        page: 1,
                        page_size: availFilter.page_size,
                      })
                    }
                  >
                    Xóa bộ lọc
                  </button>
                  <button className="btn btn-outline" onClick={() => void loadAvailableStock()}>
                    Làm mới
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleExportAvailableStockCsv()}
                  >
                    Xuất dữ liệu
                  </button>
                </div>
              </div>

              <div className="card">
                <div className="filter-grid">
                  <div>
                    <label style={{ fontSize: 11.5, color: "#64748b", display: "block", marginBottom: 4 }}>
                      Tìm Mã SP / Tên sản phẩm
                    </label>
                    <input
                      className="input"
                      value={availFilter.q}
                      onChange={(e) => setAvailFilter((f) => ({ ...f, q: e.target.value, page: 1 }))}
                      placeholder="VD: BA01-1, Vải Cotton..."
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 11.5, color: "#64748b", display: "block", marginBottom: 4 }}>Loại</label>
                    <select
                      className="select"
                      value={availFilter.item_type}
                      onChange={(e) => setAvailFilter((f) => ({ ...f, item_type: e.target.value, page: 1 }))}
                    >
                      <option value="">Tất cả loại</option>
                      <option value="FABRIC">Vải (FABRIC)</option>
                      <option value="ACCESSORY">Phụ kiện (ACCESSORY)</option>
                      <option value="SERVICE">Dịch vụ (SERVICE)</option>
                    </select>
                  </div>
                  <div>
                    <label style={{ fontSize: 11.5, color: "#64748b", display: "block", marginBottom: 4 }}>Vị trí kho</label>
                    <select
                      className="select"
                      value={availFilter.location_code}
                      onChange={(e) => setAvailFilter((f) => ({ ...f, location_code: e.target.value, page: 1 }))}
                    >
                      <option value="">Tất cả vị trí</option>
                      {(availableStockPage?.locations ?? []).map((loc) => (
                        <option key={loc} value={loc}>
                          {loc}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label style={{ fontSize: 11.5, color: "#64748b", display: "block", marginBottom: 4 }}>
                      Trạng thái tồn
                    </label>
                    <select
                      className="select"
                      value={availFilter.stock_status}
                      onChange={(e) =>
                        setAvailFilter((f) => ({
                          ...f,
                          stock_status: e.target.value as AvailableStockStatusFilter,
                          page: 1,
                        }))
                      }
                    >
                      <option value="ALL">Tất cả trạng thái</option>
                      <option value="IN_STOCK">Còn hàng khả dụng (&gt; 0)</option>
                      <option value="LOW_STOCK">Sắp hết (≤ tồn tối thiểu)</option>
                      <option value="OUT_OF_STOCK">Hết hàng (= 0)</option>
                      <option value="RESERVED">Đang có tạm giữ (&gt; 0)</option>
                    </select>
                  </div>
                </div>
              </div>

              <div className="card-table">
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Mã SP</th>
                        <th>Khổ (cm)</th>
                        <th>Tem gốc</th>
                        <th>Vị trí kho</th>
                        <th>Tên sản phẩm</th>
                        <th>Loại</th>
                        <th>Quy cách / ĐVT</th>
                        <th className="num">Tồn thực tế</th>
                        <th className="num">Tồn tạm giữ</th>
                        <th className="num">Khả dụng bán</th>
                        <th className="num">Giá vốn mặc định</th>
                        <th className="num">Lịch sử</th>
                      </tr>
                    </thead>
                    <tbody>
                      {availableStockLoading && !availableStockPage ? (
                        <tr>
                          <td colSpan={12} style={{ textAlign: "center", padding: 24, color: "#64748b" }}>
                            Đang tải dữ liệu tồn khả dụng...
                          </td>
                        </tr>
                      ) : (availableStockPage?.items.length ?? 0) === 0 ? (
                        <tr>
                          <td colSpan={12} style={{ textAlign: "center", padding: 24, color: "#64748b" }}>
                            Không tìm thấy sản phẩm phù hợp với bộ lọc.
                          </td>
                        </tr>
                      ) : (
                        availableStockPage!.items.map((row) => (
                          <tr key={row.product_id}>
                            <td style={{ fontWeight: 700, fontFamily: "monospace", color: "var(--navy)" }}>
                              {row.sku_code}
                            </td>
                            <td className="tabular">{row.width_cm ? `${row.width_cm} cm` : "—"}</td>
                            <td style={{ fontFamily: "monospace", fontSize: 12 }}>{row.raw_spec_label ?? "—"}</td>
                            <td>
                              <span className="badge badge-sky">{row.location_code ?? "DEFAULT"}</span>
                            </td>
                            <td>
                              <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                                <span className="swatch" style={{ background: row.color_hex }} />
                                <span>{row.name}</span>
                              </div>
                            </td>
                            <td>
                              <span className="badge">{row.item_type}</span>
                            </td>
                            <td>
                              {row.pack_spec} / {row.unit}
                            </td>
                            <td className="num" style={{ fontWeight: 700 }}>
                              {row.on_hand_qty}
                            </td>
                            <td className="num" style={{ color: "#b45309", fontWeight: 600 }}>
                              {row.reserved_qty}
                            </td>
                            <td
                              className="num"
                              style={{
                                color: row.available_qty > 0 ? "#047857" : "#be123c",
                                fontWeight: 800,
                              }}
                            >
                              {row.available_qty} {row.unit}
                            </td>
                            <td className="num">
                              {availableStockPage!.can_view_cost && typeof row.default_cost === "number" ? (
                                fmtMoney(row.default_cost, lang)
                              ) : (
                                <span style={{ color: "#94a3b8", fontStyle: "italic", fontSize: 11.5 }}>
                                  Ẩn theo vai trò
                                </span>
                              )}
                            </td>
                            <td className="num">
                              <button
                                type="button"
                                className="btn btn-outline btn-sm"
                                disabled
                                title="Sẽ mở ở Phase 2"
                              >
                                Lịch sử
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                    {availableStockPage && availableStockPage.items.length > 0 && (
                      <tfoot>
                        <tr style={{ background: "#EEF2F7", fontWeight: 800, borderTop: "2px solid var(--border-strong)" }}>
                          <td colSpan={7} style={{ color: "var(--navy)" }}>
                            TỔNG CỘNG ({availableStockPage.total} sản phẩm theo bộ lọc)
                          </td>
                          <td className="num tabular">{availableStockPage.totals.on_hand_qty}</td>
                          <td className="num tabular" style={{ color: "#b45309" }}>
                            {availableStockPage.totals.reserved_qty}
                          </td>
                          <td className="num tabular" style={{ color: "#047857" }}>
                            {availableStockPage.totals.available_qty}
                          </td>
                          <td className="num tabular">
                            {availableStockPage.can_view_cost &&
                            typeof availableStockPage.totals.available_value === "number" ? (
                              <span title="Tổng giá trị tồn khả dụng (SUM)">
                                {fmtMoney(availableStockPage.totals.available_value, lang)}
                              </span>
                            ) : (
                              <span style={{ color: "#94a3b8", fontStyle: "italic", fontSize: 11.5, fontWeight: 400 }}>
                                Ẩn theo vai trò
                              </span>
                            )}
                          </td>
                          <td className="num">—</td>
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>

                {availableStockPage && (
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 12,
                      padding: "12px 16px",
                      borderTop: "1px solid var(--border)",
                      fontSize: 12.5,
                      color: "#4B5563",
                    }}
                  >
                    <div className="tabular">
                      Hiển thị <strong>{availableStockPage.items.length}</strong> /{" "}
                      <strong>{availableStockPage.total}</strong> sản phẩm · Trang{" "}
                      <strong>{availableStockPage.page}</strong> /{" "}
                      <strong>{availableStockPage.total_pages}</strong>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <select
                        aria-label="Số dòng mỗi trang"
                        className="select"
                        style={{ width: "auto", padding: "5px 8px", fontSize: 12 }}
                        value={availFilter.page_size}
                        onChange={(e) =>
                          setAvailFilter((f) => ({ ...f, page_size: Number(e.target.value), page: 1 }))
                        }
                      >
                        <option value={10}>10 / trang</option>
                        <option value={20}>20 / trang</option>
                        <option value={50}>50 / trang</option>
                      </select>
                      <button
                        type="button"
                        className="btn btn-outline btn-sm"
                        disabled={availableStockPage.page <= 1 || availableStockLoading}
                        onClick={() => setAvailFilter((f) => ({ ...f, page: Math.max(1, f.page - 1) }))}
                      >
                        ← Trước
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline btn-sm"
                        disabled={availableStockPage.page >= availableStockPage.total_pages || availableStockLoading}
                        onClick={() =>
                          setAvailFilter((f) => ({
                            ...f,
                            page: Math.min(availableStockPage.total_pages, f.page + 1),
                          }))
                        }
                      >
                        Sau →
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 1. NXT — EXACT 13 COLUMNS (Web Admin v9) */}
          {section === "nxt" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 20 }}>Nhập – Xuất – Tồn</h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12, color: "#64748b" }}>
                    Báo cáo 13 cột chuẩn v9 theo SKU, quy cách, giá vốn và giá trị (ẩn giá vốn với Sale & NV kho).
                  </p>
                </div>
                <div style={{ display: "flex", gap: 10 }}>
                  <button
                    className="btn btn-outline"
                    onClick={() => setNxtFilter({ skuQ: "", orderQ: "", from: "", to: "" })}
                  >
                    Xóa bộ lọc
                  </button>
                  <button
                    className="btn btn-primary"
                    disabled={!perms.has("nxt.data_export")}
                    title={perms.has("nxt.data_export") ? "" : "Thiếu quyền nxt.data_export"}
                    onClick={handleExportNxtCsv}
                  >
                    Xuất dữ liệu (CSV)
                  </button>
                </div>
              </div>

              <div className="card">
                <div className="filter-grid">
                  <div>
                    <label style={{ fontSize: 11.5, color: "#64748b", display: "block", marginBottom: 4 }}>Tìm theo SKU / tên sản phẩm</label>
                    <input className="input" value={nxtFilter.skuQ} onChange={(e) => setNxtFilter((f) => ({ ...f, skuQ: e.target.value }))} placeholder="VD: BA01-1, BA02-12..." />
                  </div>
                  <div>
                    <label style={{ fontSize: 11.5, color: "#64748b", display: "block", marginBottom: 4 }}>Tìm đơn hàng</label>
                    <input className="input" value={nxtFilter.orderQ} onChange={(e) => setNxtFilter((f) => ({ ...f, orderQ: e.target.value }))} placeholder="VD: DH-2026-001" />
                  </div>
                  <div>
                    <label style={{ fontSize: 11.5, color: "#64748b", display: "block", marginBottom: 4 }}>Từ ngày</label>
                    <input type="date" className="input" value={nxtFilter.from} onChange={(e) => setNxtFilter((f) => ({ ...f, from: e.target.value }))} />
                  </div>
                  <div>
                    <label style={{ fontSize: 11.5, color: "#64748b", display: "block", marginBottom: 4 }}>Đến ngày</label>
                    <input type="date" className="input" value={nxtFilter.to} onChange={(e) => setNxtFilter((f) => ({ ...f, to: e.target.value }))} />
                  </div>
                </div>
              </div>

              <div className="card-table">
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Mã SP</th>
                        <th>Tên sản phẩm</th>
                        <th>Quy cách</th>
                        <th>ĐVT chính</th>
                        <th className="num">Giá vốn</th>
                        <th className="num">SL đầu kỳ</th>
                        <th className="num">Giá trị đầu kỳ</th>
                        <th className="num" style={{ color: "#047857" }}>SL nhập</th>
                        <th className="num" style={{ color: "#047857" }}>Giá trị nhập</th>
                        <th className="num" style={{ color: "#be123c" }}>SL xuất</th>
                        <th className="num" style={{ color: "#be123c" }}>Giá trị xuất</th>
                        <th className="num">SL cuối kỳ</th>
                        <th className="num">Giá trị cuối kỳ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {nxtRows.map((r) => {
                        const full = r as NxtRowFull;
                        const hiddenSpan = <span style={{ color: "#94a3b8", fontStyle: "italic", fontSize: 11.5 }}>Ẩn theo vai trò</span>;
                        return (
                          <tr key={r.product_id}>
                            <td>
                              <button className="code-link" onClick={() => { setSection("products"); setSelectedProductId(r.product_id); }}>
                                {r.sku_code}{r.width_cm ? ` (${r.width_cm}cm)` : ""}
                              </button>
                            </td>
                            <td>
                              <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                                <span className="swatch" style={{ background: r.color_hex }} />
                                <span>{r.product_name}</span>
                              </div>
                            </td>
                            <td>{r.pack_spec}</td>
                            <td>{r.unit}</td>
                            <td className="num">{canSeeCost && typeof full.unit_cost === "number" ? fmtMoney(full.unit_cost, lang) : hiddenSpan}</td>
                            <td className="num">{r.opening_qty}</td>
                            <td className="num">{canSeeCost && typeof full.opening_val === "number" ? fmtMoney(full.opening_val, lang) : hiddenSpan}</td>
                            <td className="num" style={{ color: "#047857", fontWeight: 700 }}>+{r.inbound_qty}</td>
                            <td className="num" style={{ color: "#047857" }}>{canSeeCost && typeof full.inbound_val === "number" ? fmtMoney(full.inbound_val, lang) : hiddenSpan}</td>
                            <td className="num" style={{ color: "#be123c", fontWeight: 700 }}>-{r.outbound_qty}</td>
                            <td className="num" style={{ color: "#be123c" }}>{canSeeCost && typeof full.outbound_val === "number" ? fmtMoney(full.outbound_val, lang) : hiddenSpan}</td>
                            <td className="num" style={{ fontWeight: 800 }}>{r.closing_qty}</td>
                            <td className="num" style={{ fontWeight: 700 }}>{canSeeCost && typeof full.closing_val === "number" ? fmtMoney(full.closing_val, lang) : hiddenSpan}</td>
                          </tr>
                        );
                      })}
                      {nxtRows.length === 0 && (
                        <tr><td colSpan={13} style={{ textAlign: "center", padding: 32, color: "#94a3b8" }}>Không tìm thấy dữ liệu phù hợp.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* 2. ORDERS LIST & DETAIL */}
          {section === "orders" && !selectedOrder && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 20 }}>Đơn hàng</h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12, color: "#4B5563" }}>
                    Vòng đời chuẩn: <strong>Mới/Nháp (DRAFT)</strong> → <strong>Xác nhận đơn (CONFIRMED)</strong> (giữ tồn &amp; tự động tạo Phiếu xuất bán <code>DRAFT</code>) → <strong>Xuất kho (DISPATCHED)</strong>.
                  </p>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  {perms.has("orders.create") && (
                    <button className="btn btn-emerald" onClick={() => setShowOrderModal(true)}>+ Tạo đơn hàng</button>
                  )}
                  <button className="btn btn-outline" onClick={() => setOrderFilter({ q: "", orderStatus: "", fulfillmentStatus: "", paymentStatus: "", from: "", to: "" })}>
                    Xóa bộ lọc
                  </button>
                </div>
              </div>

              <div className="card">
                <div className="filter-grid">
                  <input className="input" value={orderFilter.q} onChange={(e) => setOrderFilter((f) => ({ ...f, q: e.target.value }))} placeholder="Tìm theo mã đơn, tên KH, SĐT hoặc SKU..." />
                  <select className="select" value={orderFilter.orderStatus} onChange={(e) => setOrderFilter((f) => ({ ...f, orderStatus: e.target.value }))}>
                    <option value="">Trạng thái đơn: Tất cả</option>
                    {["DRAFT", "NEW", "CONFIRMED", "PROCESSING", "SHIPPING", "COMPLETED", "CANCELLED"].map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                  <select className="select" value={orderFilter.fulfillmentStatus} onChange={(e) => setOrderFilter((f) => ({ ...f, fulfillmentStatus: e.target.value }))}>
                    <option value="">Vận chuyển: Tất cả</option>
                    {["UNFULFILLED", "NOT_SHIPPED", "PICKING", "DISPATCHED", "SHIPPING", "DELIVERED", "RETURNED"].map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                  <select className="select" value={orderFilter.paymentStatus} onChange={(e) => setOrderFilter((f) => ({ ...f, paymentStatus: e.target.value }))}>
                    <option value="">Thanh toán: Tất cả</option>
                    {["UNPAID", "PARTIAL", "PAID", "REFUND_PENDING", "REFUNDED"].map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
              </div>

              <div className="card-table">
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Mã đơn</th>
                        <th>Khách hàng</th>
                        <th>Số điện thoại</th>
                        <th>Ngày đơn</th>
                        <th>Người tạo</th>
                        <th>Trạng thái đơn</th>
                        <th>Vận chuyển / Phiếu xuất</th>
                        <th>Thanh toán</th>
                        <th className="num">Tổng thanh toán</th>
                        <th className="num">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {orders.map((o) => {
                        const isDraft = o.order_status === "DRAFT" || o.order_status === "NEW";
                        const canConfirm = isDraft && (perms.has("orders.create") || perms.has("orders.cancel_approve"));
                        const canCancelPreDispatch =
                          o.order_status !== "CANCELLED" &&
                          (o.fulfillment_status === "UNFULFILLED" || o.fulfillment_status === "NOT_SHIPPED") &&
                          (isDraft ? perms.has("orders.create") || perms.has("orders.cancel_approve") : perms.has("orders.cancel_approve"));
                        const canDirectDelete = isDraft ? perms.has("orders.create") : perms.has("orders.cancel_approve");
                        const ordBadge = formatOrderStatusBadge(o.order_status);
                        const fulBadge = formatFulfillmentBadge(o.fulfillment_status);
                        return (
                          <tr key={o.id}>
                            <td>
                              <button className="code-link" onClick={() => { setSelectedOrderNo(o.order_no); setDraftOrderEdit(null); }}>
                                {o.order_no}
                              </button>
                            </td>
                            <td style={{ fontWeight: 600 }}>{o.customer_name}</td>
                            <td className="tabular">{o.customer_phone}</td>
                            <td className="tabular">{o.order_date}</td>
                            <td style={{ fontSize: 12.5, color: "#374151" }}>{o.created_by_name || "—"}</td>
                            <td><span className={`badge ${ordBadge.cls}`}>{ordBadge.label}</span></td>
                            <td>
                              <div style={{ display: "flex", flexDirection: "column", gap: 4, alignItems: "flex-start" }}>
                                <span className={`badge ${fulBadge.cls}`}>{fulBadge.label}</span>
                                {o.linked_outbound_no && (
                                  <button
                                    type="button"
                                    className="code-link"
                                    style={{ fontSize: 11.5 }}
                                    onClick={() => void openOutboundFromIdOrNo(o.linked_outbound_id ?? o.linked_outbound_no!)}
                                  >
                                    ↗ {o.linked_outbound_no}
                                  </button>
                                )}
                              </div>
                            </td>
                            <td><span className={`badge ${o.payment_status === "PAID" ? "badge-emerald" : o.payment_status === "REFUNDED" ? "badge-teal" : ""}`}>{o.payment_status}</span></td>
                            <td className="num tabular" style={{ fontWeight: 700 }}>{fmtMoney(o.total_amount, lang)}</td>
                            <td className="num">
                              <div style={{ display: "inline-flex", justifyContent: "flex-end", gap: 6, flexWrap: "nowrap" }}>
                                {canConfirm && (
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-sm"
                                    onClick={() => void handleConfirmOrder(o)}
                                  >
                                    Xác nhận đơn
                                  </button>
                                )}
                                {perms.has("orders.create") && (
                                  <button
                                    type="button"
                                    className="btn btn-outline btn-sm"
                                    onClick={() => void handleCloneOrder(o)}
                                  >
                                    Clone đơn hàng
                                  </button>
                                )}
                                {canCancelPreDispatch && (
                                  <button
                                    type="button"
                                    className="btn btn-danger-outline btn-sm"
                                    onClick={() => void handleCancelOrder(o)}
                                  >
                                    Hủy đơn
                                  </button>
                                )}
                                {isDraft && (
                                  <button
                                    type="button"
                                    className="btn btn-danger-outline btn-sm"
                                    disabled={!canDirectDelete}
                                    title={canDirectDelete ? "" : "Đơn đã qua trạng thái Mới — yêu cầu quyền orders.cancel_approve"}
                                    onClick={async () => {
                                      try {
                                        await apiFetch(`/api/inventory/orders/${o.id}`, { method: "DELETE" });
                                        showToast(`Đã xóa đơn ${o.order_no}.`);
                                        await refreshData();
                                      } catch (err) {
                                        showToast(err instanceof Error ? err.message : "Không thể xóa đơn");
                                      }
                                    }}
                                  >
                                    Xóa
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* 2B. ORDER DETAIL */}
          {section === "orders" && selectedOrder && (() => {
            const isDraft = selectedOrder.order_status === "DRAFT" || selectedOrder.order_status === "NEW";
            const isEditingDraft = Boolean(draftOrderEdit && draftOrderEdit.orderId === selectedOrder.id);
            const canConfirm = isDraft && (perms.has("orders.create") || perms.has("orders.cancel_approve"));
            const canCancelPreDispatch =
              selectedOrder.order_status !== "CANCELLED" &&
              (selectedOrder.fulfillment_status === "UNFULFILLED" || selectedOrder.fulfillment_status === "NOT_SHIPPED") &&
              (isDraft ? perms.has("orders.create") || perms.has("orders.cancel_approve") : perms.has("orders.cancel_approve"));
            const ordBadge = formatOrderStatusBadge(selectedOrder.order_status);
            const fulBadge = formatFulfillmentBadge(selectedOrder.fulfillment_status);
            return (
              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                <button
                  className="code-link"
                  style={{ textAlign: "left" }}
                  onClick={() => {
                    setSelectedOrderNo(null);
                    setDraftOrderEdit(null);
                    setClonedOrderNotice(null);
                  }}
                >
                  ← Quay lại danh sách đơn hàng
                </button>
                <div className="card" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                  <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12, borderBottom: "1px solid #f1f5f9", paddingBottom: 14 }}>
                    <div>
                      <h2 style={{ margin: 0 }}>Đơn hàng: {selectedOrder.order_no}</h2>
                      <div style={{ fontSize: 12, color: "#64748b", marginTop: 4 }}>
                        Ngày lập: {selectedOrder.order_date} • Người tạo: <strong>{selectedOrder.created_by_name || "—"}</strong>
                        {selectedOrder.confirmed_by_name && (
                          <> • Người xác nhận: <strong>{selectedOrder.confirmed_by_name}</strong></>
                        )}
                        {" "}• NV phụ trách: {selectedOrder.salesperson_name}
                      </div>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {canConfirm && !isEditingDraft && (
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => void handleConfirmOrder(selectedOrder)}
                        >
                          Xác nhận đơn
                        </button>
                      )}
                      {isDraft && perms.has("orders.create") && !isEditingDraft && (
                        <button
                          type="button"
                          className="btn btn-outline"
                          onClick={() => startEditDraftOrder(selectedOrder)}
                        >
                          Chỉnh sửa đơn nháp
                        </button>
                      )}
                      {perms.has("orders.create") && (
                        <button
                          type="button"
                          className="btn btn-outline"
                          onClick={() => void handleCloneOrder(selectedOrder)}
                        >
                          Clone đơn hàng
                        </button>
                      )}
                      {canCancelPreDispatch && (
                        <button
                          type="button"
                          className="btn btn-danger-outline"
                          onClick={() => void handleCancelOrder(selectedOrder)}
                        >
                          Hủy đơn
                        </button>
                      )}
                      {perms.has("orders.slip_export") && (
                        <button
                          className="btn btn-blue"
                          onClick={() =>
                            setSlipPreview({
                              kind: "PROVISIONAL",
                              order: selectedOrder,
                              fileBase: `PTT_${selectedOrder.order_date.replace(/-/g, "")}_${selectedOrder.order_no}`,
                            })
                          }
                        >
                          Phiếu tạm tính (Zalo/In)
                        </button>
                      )}
                      {(() => {
                        const canRefund =
                          perms.has("orders.refund") &&
                          selectedOrder.order_status === "CANCELLED" &&
                          (selectedOrder.payment_status === "PAID" || selectedOrder.payment_status === "REFUND_PENDING");
                        return (
                          <button
                            className="btn btn-primary"
                            disabled={!canRefund}
                            title={canRefund ? "Thực hiện hoàn tiền" : "Chỉ bật khi đơn hàng Đã hủy, Đã thanh toán và có quyền orders.refund"}
                            onClick={() => {
                              setRefundTarget(selectedOrder);
                              setRefundForm({ amount: selectedOrder.total_amount, method: "BANK_TRANSFER", transaction_ref: "VCB-20261229-001", note: "" });
                            }}
                          >
                            Hoàn tiền
                          </button>
                        );
                      })()}
                    </div>
                  </div>

                  {clonedOrderNotice && clonedOrderNotice.orderId === selectedOrder.id && (
                    <div
                      role="status"
                      style={{
                        padding: "10px 14px",
                        borderRadius: 10,
                        background: "#eff6ff",
                        border: "1px solid #93c5fd",
                        color: "#1e3a8a",
                        fontSize: 12.5,
                      }}
                    >
                      <strong>Đơn hàng vừa được nhân bản từ {clonedOrderNotice.sourceOrderNo}</strong> ở trạng thái <code>DRAFT / UNFULFILLED / UNPAID</code> (chưa giữ tồn, chưa sinh phiếu xuất). Vui lòng kiểm tra cột <strong>Tồn khả dụng thực tế (FLOOR_METER)</strong> bên dưới trước khi lưu hoặc bấm <strong>Xác nhận đơn</strong>.
                    </div>
                  )}

                  {selectedOrder.linked_outbound_no && (
                    <div
                      style={{
                        padding: "10px 14px",
                        borderRadius: 10,
                        background: "#f8fafc",
                        border: "1px solid #cbd5e1",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 8,
                        fontSize: 13,
                      }}
                    >
                      <div>
                        <strong>Phiếu xuất bán liên kết:</strong>{" "}
                        <button
                          type="button"
                          className="code-link"
                          style={{ fontFamily: "monospace", fontSize: 13.5 }}
                          onClick={() =>
                            void openOutboundFromIdOrNo(
                              selectedOrder.linked_outbound_id ?? selectedOrder.linked_outbound_no!,
                            )
                          }
                        >
                          {selectedOrder.linked_outbound_no} ↗
                        </button>
                      </div>
                      <span style={{ fontSize: 12, color: "#4B5563" }}>
                        Bấm mã phiếu để mở chi tiết phiếu xuất kho
                      </span>
                    </div>
                  )}

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10 }}>
                    <div className="card">
                      Trạng thái đơn: <span className={`badge ${ordBadge.cls}`} style={{ marginLeft: 6 }}>{ordBadge.label}</span>
                    </div>
                    <div className="card">
                      Vận chuyển: <span className={`badge ${fulBadge.cls}`} style={{ marginLeft: 6 }}>{fulBadge.label}</span>
                    </div>
                    <div className="card">
                      Thanh toán: <strong style={{ marginLeft: 6 }}>{selectedOrder.payment_status}</strong>
                    </div>
                  </div>

                  {isEditingDraft && draftOrderEdit ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: 14, borderRadius: 10, border: "1px solid #bfdbfe", background: "#f8fafc" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <strong style={{ color: "#1B498E" }}>Chỉnh sửa đơn hàng nháp ({selectedOrder.order_no})</strong>
                        <div style={{ display: "flex", gap: 8 }}>
                          <button type="button" className="btn btn-outline btn-sm" onClick={() => setDraftOrderEdit(null)}>
                            Hủy sửa
                          </button>
                          <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleSaveDraftOrder()}>
                            Lưu thay đổi
                          </button>
                          {canConfirm && (
                            <button
                              type="button"
                              className="btn btn-emerald btn-sm"
                              onClick={async () => {
                                await handleSaveDraftOrder();
                                await handleConfirmOrder(selectedOrder);
                              }}
                            >
                              Lưu &amp; Xác nhận đơn
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="filter-grid">
                        <div>
                          <label style={{ fontSize: 11.5 }}>Khách hàng</label>
                          <input
                            className="input"
                            value={draftOrderEdit.customer_name}
                            onChange={(e) => setDraftOrderEdit((d) => (d ? { ...d, customer_name: e.target.value } : d))}
                          />
                        </div>
                        <div>
                          <label style={{ fontSize: 11.5 }}>Số điện thoại</label>
                          <input
                            className="input"
                            value={draftOrderEdit.customer_phone}
                            onChange={(e) => setDraftOrderEdit((d) => (d ? { ...d, customer_phone: e.target.value } : d))}
                          />
                        </div>
                        <div style={{ gridColumn: "1 / -1" }}>
                          <label style={{ fontSize: 11.5 }}>Địa chỉ giao hàng</label>
                          <input
                            className="input"
                            value={draftOrderEdit.delivery_address}
                            onChange={(e) => setDraftOrderEdit((d) => (d ? { ...d, delivery_address: e.target.value } : d))}
                          />
                        </div>
                      </div>
                      <div className="table-scroll">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Mã SP</th>
                              <th>Tên hàng</th>
                              <th className="num">Khả dụng thực tế (FLOOR)</th>
                              <th className="num">SL đặt</th>
                              <th className="num">Đơn giá</th>
                              <th>Ghi chú dòng</th>
                            </tr>
                          </thead>
                          <tbody>
                            {draftOrderEdit.items.map((it, idx) => {
                              const live = resolveLineLiveAvailability(it.product_id, it.sku_code);
                              const reqNum = Number(it.qty || 0);
                              const isShort = live && live.item_type !== "SERVICE" && reqNum > live.sellable_floor_qty;
                              return (
                                <tr key={it.id}>
                                  <td style={{ fontFamily: "monospace", fontWeight: 700, color: "#1d4ed8" }}>{it.sku_code}</td>
                                  <td>{it.product_name}</td>
                                  <td className="num tabular">
                                    {live ? (
                                      <span style={{ fontWeight: 700, color: isShort ? "#be123c" : "#047857" }}>
                                        {live.sellable_floor_qty} {live.unit}
                                        {live.available_qty !== live.sellable_floor_qty && (
                                          <span style={{ fontSize: 11, color: "#64748b", fontWeight: 400 }}>
                                            {" "}(gốc: {live.available_qty})
                                          </span>
                                        )}
                                      </span>
                                    ) : "—"}
                                  </td>
                                  <td className="num" style={{ width: 110 }}>
                                    <input
                                      type="number"
                                      step="0.01"
                                      min="0.01"
                                      className="input"
                                      value={it.qty}
                                      onChange={(e) =>
                                        setDraftOrderEdit((d) =>
                                          d
                                            ? {
                                                ...d,
                                                items: d.items.map((row, i) =>
                                                  i === idx ? { ...row, qty: e.target.value } : row,
                                                ),
                                              }
                                            : d,
                                        )
                                      }
                                    />
                                  </td>
                                  <td className="num" style={{ width: 130 }}>
                                    <input
                                      type="number"
                                      min="0"
                                      className="input"
                                      value={it.unit_price}
                                      onChange={(e) =>
                                        setDraftOrderEdit((d) =>
                                          d
                                            ? {
                                                ...d,
                                                items: d.items.map((row, i) =>
                                                  i === idx ? { ...row, unit_price: e.target.value } : row,
                                                ),
                                              }
                                            : d,
                                        )
                                      }
                                    />
                                  </td>
                                  <td>
                                    <input
                                      className="input"
                                      value={it.note}
                                      placeholder="Ghi chú cắt / màu..."
                                      onChange={(e) =>
                                        setDraftOrderEdit((d) =>
                                          d
                                            ? {
                                                ...d,
                                                items: d.items.map((row, i) =>
                                                  i === idx ? { ...row, note: e.target.value } : row,
                                                ),
                                              }
                                            : d,
                                        )
                                      }
                                    />
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div style={{ fontSize: 13 }}>
                        <strong>Khách hàng:</strong> {selectedOrder.customer_name} • <strong>SĐT:</strong> {selectedOrder.customer_phone} • <strong>Địa chỉ:</strong> {selectedOrder.delivery_address}<br />
                        <strong>TK thanh toán:</strong> {selectedOrder.bank_account_info}
                      </div>

                      <div className="table-scroll">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Mã SP</th>
                              <th>Tên hàng (Snapshot)</th>
                              <th>Quy cách (Snapshot)</th>
                              <th>ĐVT</th>
                              <th className="num">Số bộ</th>
                              <th className="num">SL</th>
                              {isDraft && <th className="num">Khả dụng hiện tại (FLOOR)</th>}
                              <th className="num">Đơn giá (Snapshot)</th>
                              <th className="num">Thành tiền</th>
                              <th>Ghi chú</th>
                            </tr>
                          </thead>
                          <tbody>
                            {selectedOrder.items.map((it) => {
                              const live = isDraft ? resolveLineLiveAvailability(it.product_id, it.sku_code) : null;
                              const isShort = live && live.item_type !== "SERVICE" && it.qty > live.sellable_floor_qty;
                              return (
                                <tr key={it.id}>
                                  <td style={{ fontWeight: 700, color: "#1d4ed8", fontFamily: "monospace" }}>{it.sku_code}</td>
                                  <td>{it.product_name}</td>
                                  <td>{it.pack_spec}</td>
                                  <td>{it.unit}</td>
                                  <td className="num tabular">{it.sets_qty}</td>
                                  <td className="num tabular">{it.qty}</td>
                                  {isDraft && (
                                    <td className="num tabular">
                                      {live ? (
                                        <span style={{ fontWeight: 700, color: isShort ? "#be123c" : "#047857" }}>
                                          {live.sellable_floor_qty} {live.unit}
                                          {isShort ? " (Thiếu)" : ""}
                                        </span>
                                      ) : "—"}
                                    </td>
                                  )}
                                  <td className="num tabular">{fmtMoney(it.unit_price, lang)}</td>
                                  <td className="num tabular" style={{ fontWeight: 700 }}>{fmtMoney(it.total_price, lang)}</td>
                                  <td style={{ fontSize: 12, color: "#4B5563" }}>{it.note || "—"}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}

                  <div style={{ textAlign: "right", fontSize: 13.5 }}>
                    <div>Tạm tính: <strong className="tabular">{fmtMoney(selectedOrder.subtotal_amount, lang)}</strong></div>
                    <div>Chiết khấu ({selectedOrder.discount_pct}%): <strong className="tabular">-{fmtMoney(selectedOrder.discount_amount, lang)}</strong> • GTGT ({selectedOrder.vat_pct}%): <strong className="tabular">+{fmtMoney(selectedOrder.vat_amount, lang)}</strong> • Phí VC: <strong className="tabular">{fmtMoney(selectedOrder.shipping_fee, lang)}</strong></div>
                    <div style={{ fontSize: 16, marginTop: 6 }}>Tổng cộng: <strong className="tabular">{fmtMoney(selectedOrder.total_amount, lang)}</strong></div>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* 3. PRODUCTS */}
          {section === "products" && !selectedProduct && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 20 }}>Sản phẩm (Danh mục gốc)</h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12, color: "#64748b" }}>
                    Quản lý thông tin danh mục sản phẩm (Master Data). Xem số lượng tồn thực tế &amp; khả dụng tại mục <strong>Tồn khả dụng</strong>.
                  </p>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  {perms.has("products.create") && (
                    <button className="btn btn-primary" onClick={openCreateProductModal}>+ Thêm sản phẩm</button>
                  )}
                </div>
              </div>

              <div className="card">
                <div className="filter-grid">
                  <input className="input" value={productFilter.q} onChange={(e) => setProductFilter((f) => ({ ...f, q: e.target.value }))} placeholder="Tìm Mã SP, tên sản phẩm..." />
                  <select className="select" value={productFilter.itemType} onChange={(e) => setProductFilter((f) => ({ ...f, itemType: e.target.value }))}>
                    <option value="">Loại sản phẩm: Tất cả</option>
                    <option value="FABRIC">Vải (FABRIC)</option>
                    <option value="ACCESSORY">Phụ kiện (ACCESSORY)</option>
                    <option value="SERVICE">Dịch vụ (SERVICE)</option>
                  </select>
                  <select
                    className="select"
                    value={productFilter.status}
                    onChange={(e) => setProductFilter((f) => ({ ...f, status: e.target.value as "ALL" | "ACTIVE" | "ARCHIVED" }))}
                  >
                    <option value="ALL">Trạng thái: Tất cả</option>
                    <option value="ACTIVE">Đang kinh doanh</option>
                    <option value="ARCHIVED">Ngừng kinh doanh</option>
                  </select>
                </div>
              </div>

              <div className="card-table">
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Mã SP</th>
                        <th>Tên sản phẩm</th>
                        <th>Loại</th>
                        <th>Khổ (cm)</th>
                        <th>Quy cách / ĐVT</th>
                        <th className="num">Hệ số</th>
                        <th>Trạng thái</th>
                        <th className="num">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {products
                        .filter((p) => productFilter.status === "ALL" || p.status === productFilter.status)
                        .map((p) => {
                          const hasTx = (p.tx_count ?? 0) > 0;
                          const factor = p.conversion_factor ?? p.unit_conversions?.[0]?.factor ?? 1;
                          return (
                            <tr key={p.id}>
                              <td>
                                <button className="code-link" onClick={() => setSelectedProductId(p.id)}>
                                  {p.sku_code}
                                </button>
                              </td>
                              <td>
                                <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                                  <span className="swatch" style={{ background: p.color_hex }} />
                                  <span>{p.name}</span>
                                </div>
                              </td>
                              <td><span className="badge">{p.item_type}</span></td>
                              <td className="tabular">{p.width_cm ? `${p.width_cm} cm` : "—"}</td>
                              <td>{p.pack_spec} / {p.unit}</td>
                              <td className="num tabular">{factor}</td>
                              <td>
                                <span className={`badge ${p.status === "ACTIVE" ? "badge-emerald" : "badge-rose"}`}>
                                  {p.status === "ACTIVE" ? "Đang kinh doanh" : "Ngừng kinh doanh"}
                                </span>
                              </td>
                              <td className="num">
                                <div style={{ display: "inline-flex", gap: 6, justifyContent: "flex-end" }}>
                                  {(perms.has("products.create") || perms.has("products.manage_approve")) && (
                                    <button
                                      type="button"
                                      className="btn btn-outline btn-sm"
                                      title={hasTx ? FR_PROD_EDIT_LOCKED_MESSAGE : "Chỉnh sửa thông tin sản phẩm"}
                                      onClick={() => openEditProductModal(p)}
                                    >
                                      Sửa
                                    </button>
                                  )}
                                  {(perms.has("products.create") || perms.has("products.manage_approve")) && (
                                    <button
                                      type="button"
                                      className="btn btn-outline btn-sm"
                                      onClick={() => void handleToggleProductStatus(p)}
                                    >
                                      {p.status === "ACTIVE" ? "Ngừng KD" : "Kích hoạt"}
                                    </button>
                                  )}
                                  {perms.has("products.delete_unused") && (
                                    <button
                                      type="button"
                                      className="btn btn-danger-outline btn-sm"
                                      disabled={hasTx}
                                      title={hasTx ? FR_PROD_DELETE_LOCKED_MESSAGE : "Xóa sản phẩm chưa phát sinh giao dịch"}
                                      onClick={() => void handleDeleteProduct(p)}
                                    >
                                      Xóa
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {section === "products" && selectedProduct && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <button className="code-link" style={{ textAlign: "left" }} onClick={() => setSelectedProductId(null)}>
                ← Quay lại danh sách sản phẩm
              </button>
              <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <h2 style={{ margin: 0 }}>{selectedProduct.sku_code} — {selectedProduct.name}</h2>
                <div style={{ fontSize: 13, color: "#4B5563" }}>
                  Loại: <strong>{selectedProduct.item_type}</strong> • Khổ: <strong>{selectedProduct.width_cm ? `${selectedProduct.width_cm}cm` : "N/A"}</strong> • Quy cách: <strong>{selectedProduct.pack_spec}</strong> • ĐVT: <strong>{selectedProduct.unit}</strong> • Hệ số: <strong>{selectedProduct.conversion_factor ?? 1}</strong>
                </div>
                <div className="kpi-grid">
                  <div className="kpi-card">
                    <div className="kpi-label">Tồn thực tế (NUMERIC 12,2)</div>
                    <div className="kpi-value">{selectedProduct.on_hand_qty} {selectedProduct.unit}</div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Tồn tạm giữ</div>
                    <div className="kpi-value" style={{ color: "#b45309" }}>{selectedProduct.reserved_qty} {selectedProduct.unit}</div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Khả dụng bán (FLOOR_METER)</div>
                    <div className="kpi-value" style={{ color: "#047857" }}>
                      {selectedProduct.sellable_qty ?? Math.floor(Math.max(0, selectedProduct.on_hand_qty - selectedProduct.reserved_qty))} {selectedProduct.unit}
                    </div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Vải lẻ (&lt; 1m) / Lỗi hỏng</div>
                    <div className="kpi-value" style={{ color: "#7A1C24" }}>
                      {selectedProduct.odd_lot_qty ?? 0} / {selectedProduct.damaged_qty} {selectedProduct.unit}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 4. INBOUND */}
          {section === "inbound" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 20 }}>Phiếu nhập hàng</h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12, color: "#64748b" }}>
                    Nhập 100% SL chứng từ NCC (không tự trừ 3%). Vải dư nhập lại tự áp dụng giá vốn mặc định của SKU.
                  </p>
                </div>
                {perms.has("inbound.create") && (
                  <button className="btn btn-emerald" onClick={() => setShowInboundModal(true)}>+ Tạo phiếu nhập</button>
                )}
              </div>

              <div className="card-table">
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Mã phiếu</th>
                        <th>Loại</th>
                        <th>NCC</th>
                        <th>Ngày nhập</th>
                        <th>Chi tiết SKU</th>
                        <th>Trạng thái</th>
                        <th className="num">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {inboundList.map((doc) => {
                        const badge = formatDocStatusBadge(doc.doc_status);
                        const isDraft = doc.doc_status === "NEW" || doc.doc_status === "DRAFT";
                        const isPending = doc.doc_status === "PENDING";
                        const isConfirmed = doc.doc_status === "CONFIRMED";
                        const isCancelled = doc.doc_status === "CANCELLED";
                        const canEditOrDelete =
                          (isDraft && (perms.has("inbound.create") || perms.has("inbound.cancel_approve"))) ||
                          (isPending && perms.has("inbound.cancel_approve"));
                        const within1Month = isWithinOneMonthClient(doc.doc_date);
                        const lockHint = isCancelled
                          ? "Chứng từ đã hủy (CANCELLED) chỉ được xem chi tiết."
                          : isConfirmed
                            ? within1Month
                              ? "Phiếu đã xác nhận không thể sửa/xóa trực tiếp — hãy gửi yêu cầu hồi tố (<= 1 tháng)."
                              : "Chứng từ đã quá 1 tháng — bị khóa sửa/hủy hồi tố."
                            : isPending
                              ? "Phiếu chờ duyệt yêu cầu quyền inbound.cancel_approve."
                              : "Thiếu quyền thao tác phiếu nhập.";
                        return (
                          <tr key={doc.id}>
                            <td style={{ fontWeight: 700, fontFamily: "monospace" }}>
                              <button className="code-link" onClick={() => void openDocDetail("INBOUND", doc)}>
                                {doc.document_no}
                              </button>
                            </td>
                            <td><span className="badge">{doc.is_leftover_return ? "Vải dư nhập lại" : "Nhập NCC"}</span></td>
                            <td>{doc.supplier_name ?? doc.supplier_code ?? "—"}</td>
                            <td className="tabular">{doc.doc_date}</td>
                            <td>{doc.items.map((i) => `${i.sku_code} (${i.qty}${i.unit})`).join(", ")}</td>
                            <td><span className={`badge ${badge.cls}`}>{badge.label}</span></td>
                            <td className="num">
                              <div style={{ display: "inline-flex", justifyContent: "flex-end", gap: 6, flexWrap: "nowrap" }}>
                                <button
                                  type="button"
                                  className="btn btn-outline btn-sm"
                                  onClick={() => void openDocDetail("INBOUND", doc)}
                                >
                                  Xem chi tiết
                                </button>
                                {(isDraft || isPending) && perms.has("inbound.confirm") && (
                                  <button className="btn btn-emerald btn-sm" onClick={() => handleConfirmInbound(doc.id)}>
                                    Xác nhận nhập
                                  </button>
                                )}
                                {canEditOrDelete && (
                                  <>
                                    <button
                                      type="button"
                                      className="btn btn-outline btn-sm"
                                      onClick={() => openDocEditModal("INBOUND", doc)}
                                    >
                                      Sửa
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-danger-outline btn-sm"
                                      onClick={() => void handleDeleteDoc("INBOUND", doc)}
                                    >
                                      Xóa
                                    </button>
                                  </>
                                )}
                                {isConfirmed && (
                                  <button
                                    type="button"
                                    className="btn btn-outline btn-sm"
                                    disabled={!within1Month}
                                    title={lockHint}
                                    onClick={() => openRetroactiveForDoc("INBOUND", doc)}
                                  >
                                    Sửa/Hủy hồi tố
                                  </button>
                                )}
                                {!canEditOrDelete && !isConfirmed && (
                                  <button type="button" className="btn btn-outline btn-sm" disabled title={lockHint}>
                                    Sửa
                                  </button>
                                )}
                                {perms.has("inbound.slip_export") && (
                                  <button className="btn btn-outline btn-sm" onClick={() => setSlipPreview({ kind: "INBOUND", doc, fileBase: `PN_${doc.doc_date.replace(/-/g, "")}_${doc.document_no}` })}>
                                    In / Zalo
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* 5. UNIFIED OUTBOUND SLIPS (Matches Orders list clean layout) */}
          {section === "outbound" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 20 }}>Phiếu xuất kho</h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12, color: "#4B5563" }}>
                    Danh sách hợp nhất toàn bộ phiếu xuất kho (Xuất bán, Cắt mẫu, Xuất may rèm, Trả NCC, Xuất hủy).
                  </p>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  {perms.has("outbound.create") && (
                    <button className="btn btn-primary" onClick={() => setShowOutboundModal(true)}>+ Tạo phiếu xuất</button>
                  )}
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => setOutboundFilter({ q: "", reason: "", status: "", from: "", to: "" })}
                  >
                    Xóa bộ lọc
                  </button>
                </div>
              </div>

              {/* Unified Outbound Filter Toolbar (Search + Lý do + Trạng thái + Date Range) */}
              <div className="card">
                <div className="filter-grid">
                  <input
                    className="input"
                    value={outboundFilter.q}
                    onChange={(e) => setOutboundFilter((f) => ({ ...f, q: e.target.value }))}
                    placeholder="Tìm mã phiếu, mã đơn hàng, người nhận, SKU..."
                  />
                  <select
                    className="select"
                    aria-label="Lọc theo lý do xuất"
                    value={outboundFilter.reason}
                    onChange={(e) => setOutboundFilter((f) => ({ ...f, reason: e.target.value }))}
                  >
                    <option value="">Lý do: Tất cả</option>
                    {OUTBOUND_REASON_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <select
                    className="select"
                    aria-label="Lọc theo trạng thái phiếu xuất"
                    value={outboundFilter.status}
                    onChange={(e) => setOutboundFilter((f) => ({ ...f, status: e.target.value }))}
                  >
                    <option value="">Trạng thái: Tất cả</option>
                    <option value="DRAFT">Nháp (DRAFT)</option>
                    <option value="NEW">Mới (NEW)</option>
                    <option value="PENDING">Chờ duyệt (PENDING)</option>
                    <option value="CONFIRMED">Đã xác nhận (CONFIRMED)</option>
                    <option value="CANCELLED">Đã hủy (CANCELLED)</option>
                  </select>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="date"
                      className="input"
                      aria-label="Từ ngày"
                      value={outboundFilter.from}
                      onChange={(e) => setOutboundFilter((f) => ({ ...f, from: e.target.value }))}
                    />
                    <span style={{ color: "#64748b", fontSize: 12 }}>–</span>
                    <input
                      type="date"
                      className="input"
                      aria-label="Đến ngày"
                      value={outboundFilter.to}
                      onChange={(e) => setOutboundFilter((f) => ({ ...f, to: e.target.value }))}
                    />
                  </div>
                </div>
              </div>

              {/* Single Unified Outbound Slips Table */}
              <div className="card-table">
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Mã phiếu</th>
                        <th>Lý do</th>
                        <th>Đơn tham chiếu</th>
                        <th>Người nhận</th>
                        <th>Ngày xuất</th>
                        <th>Chi tiết</th>
                        <th>Trạng thái</th>
                        <th className="num">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {outboundList.length === 0 ? (
                        <tr>
                          <td colSpan={8} style={{ textAlign: "center", padding: 24, color: "#64748b" }}>
                            Không có phiếu xuất kho nào khớp bộ lọc hiện tại.
                          </td>
                        </tr>
                      ) : (
                        outboundList.map((doc) => {
                          const isDisp = Boolean(doc.is_disposal) || doc.outbound_reason === "DISPOSAL";
                          const reasonBadge = formatOutboundReasonBadge(doc.outbound_reason, isDisp);
                          const badge = formatDocStatusBadge(doc.doc_status);
                          const sourceOrderCode = doc.source_order_code ?? doc.ref_order_code;
                          const isDraft = doc.doc_status === "NEW" || doc.doc_status === "DRAFT";
                          const isPending = doc.doc_status === "PENDING";
                          const isConfirmed = doc.doc_status === "CONFIRMED";
                          const isCancelled = doc.doc_status === "CANCELLED";
                          const canEditOrDelete =
                            (isDraft && (perms.has("outbound.create") || perms.has("outbound.cancel_approve"))) ||
                            (isPending && perms.has("outbound.cancel_approve"));
                          const within1Month = isWithinOneMonthClient(doc.doc_date);
                          const lockHint = isCancelled
                            ? "Chứng từ đã hủy (CANCELLED) chỉ được xem chi tiết."
                            : isConfirmed
                              ? within1Month
                                ? "Phiếu đã xác nhận không thể sửa/xóa trực tiếp — hãy gửi yêu cầu hồi tố (<= 1 tháng)."
                                : "Chứng từ đã quá 1 tháng — bị khóa sửa/hủy hồi tố."
                              : isPending
                                ? "Phiếu chờ duyệt yêu cầu quyền outbound.cancel_approve."
                                : "Thiếu quyền thao tác phiếu xuất.";
                          return (
                            <tr key={doc.id}>
                              <td style={{ fontWeight: 700, fontFamily: "monospace" }}>
                                <button className="code-link" onClick={() => void openDocDetail("OUTBOUND", doc)}>
                                  {doc.document_no}
                                </button>
                              </td>
                              <td>
                                <span className={`badge ${reasonBadge.cls}`}>
                                  {reasonBadge.label}
                                </span>
                              </td>
                              <td>
                                {sourceOrderCode ? (
                                  <button
                                    type="button"
                                    className="code-link"
                                    style={{ fontFamily: "monospace" }}
                                    onClick={() => openOrderFromCode(sourceOrderCode)}
                                  >
                                    {sourceOrderCode} ↗
                                  </button>
                                ) : (
                                  "—"
                                )}
                              </td>
                              <td>{doc.receiver_name ?? "—"}</td>
                              <td className="tabular">{doc.doc_date}</td>
                              <td className="tabular">{doc.items.map((i) => `${i.sku_code} (${i.qty}${i.unit})`).join(", ")}</td>
                              <td><span className={`badge ${badge.cls}`}>{badge.label}</span></td>
                              <td className="num">
                                <div style={{ display: "inline-flex", justifyContent: "flex-end", gap: 6, flexWrap: "nowrap" }}>
                                  <button
                                    type="button"
                                    className="btn btn-outline btn-sm"
                                    onClick={() => void openDocDetail("OUTBOUND", doc)}
                                  >
                                    Xem chi tiết
                                  </button>
                                  {(isDraft || isPending) && perms.has("outbound.confirm") && (
                                    <button className="btn btn-primary btn-sm" onClick={() => openConfirmOutboundFlow(doc)}>
                                      {isDisp ? "Xác nhận hủy (B2)" : "Xác nhận xuất"}
                                    </button>
                                  )}
                                  {canEditOrDelete && (
                                    <>
                                      <button
                                        type="button"
                                        className="btn btn-outline btn-sm"
                                        onClick={() => openDocEditModal("OUTBOUND", doc)}
                                      >
                                        Sửa
                                      </button>
                                      <button
                                        type="button"
                                        className="btn btn-danger-outline btn-sm"
                                        onClick={() => void handleDeleteDoc("OUTBOUND", doc)}
                                      >
                                        Xóa
                                      </button>
                                    </>
                                  )}
                                  {isConfirmed && (
                                    <button
                                      type="button"
                                      className="btn btn-outline btn-sm"
                                      disabled={!within1Month}
                                      title={lockHint}
                                      onClick={() => openRetroactiveForDoc("OUTBOUND", doc)}
                                    >
                                      Sửa/Hủy hồi tố
                                    </button>
                                  )}
                                  {!canEditOrDelete && !isConfirmed && (
                                    <button type="button" className="btn btn-outline btn-sm" disabled title={lockHint}>
                                      Sửa
                                    </button>
                                  )}
                                  {perms.has("outbound.slip_export") && (
                                    <button className="btn btn-outline btn-sm" onClick={() => setSlipPreview({ kind: "OUTBOUND", doc, fileBase: `PX_${doc.doc_date.replace(/-/g, "")}_${doc.document_no}` })}>
                                      In / Zalo
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* 5A. DEDICATED SCREEN: KHU CHỜ HỦY & BÁO CÁO XUẤT HỦY (FLOOR_METER ODD-LOT + DISPOSAL_HOLD) */}
          {section === "disposal" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 20 }}>Khu chờ hủy &amp; Báo cáo xuất hủy</h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12, color: "#4B5563" }}>
                    Theo dõi quy tắc bán mét nguyên <code>FLOOR_METER</code>, đề xuất xuất hủy vải lẻ (&lt; 1m) và quy trình gộp duyệt xuất hủy 2 bước (<code>IS_DISPOSAL = TRUE</code>).
                  </p>
                </div>
                {perms.has("outbound.view") && menuVisibility.outbound && (
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => {
                      setOutboundFilter((f) => ({ ...f, reason: "DISPOSAL" }));
                      setSection("outbound");
                      if (typeof window !== "undefined") {
                        window.history.replaceState(null, "", "/?tab=outbound");
                      }
                    }}
                  >
                    Xem phiếu xuất hủy (PXH) ↗
                  </button>
                )}
              </div>

              {/* Disposal KPI Summary Strip */}
              {oddLotOverview && (
                <div className="kpi-grid">
                  <div className="kpi-card">
                    <div className="kpi-label">Cấu hình làm tròn bán</div>
                    <div className="kpi-value" style={{ fontSize: 17, color: "#1B498E" }}>{oddLotOverview.rounding_mode}</div>
                    <div style={{ fontSize: 11.5, color: "#4B5563", marginTop: 2 }}>VD: 0.5m → bán 0m; 1.5m → bán 1m</div>
                  </div>
                  <div className="kpi-card" style={{ borderLeft: "4px solid #EAB308" }}>
                    <div className="kpi-label">SKU có vải lẻ (&lt; 1m)</div>
                    <div className="kpi-value" style={{ color: "#854d0e" }}>{oddLotOverview.suggestions.length} SKU</div>
                    <div style={{ fontSize: 11.5, color: "#4B5563", marginTop: 2 }}>Đề xuất tạo phiếu xuất hủy 2 bước</div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Tổng SL hàng đã xuất hủy</div>
                    <div className="kpi-value" style={{ color: "#7A1C24" }}>
                      {oddLotOverview.summary.total_disposed_qty} m
                    </div>
                    <div style={{ fontSize: 11.5, color: "#4B5563", marginTop: 2 }}>
                      {oddLotOverview.summary.confirmed_slip_count} phiếu đã xác nhận • {oddLotOverview.summary.pending_slip_count} chờ duyệt
                    </div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Tổng giá trị hàng đã hủy</div>
                    <div className="kpi-value" style={{ color: "#7A1C24" }}>
                      {canSeeCost && typeof oddLotOverview.summary.total_disposed_value === "number"
                        ? fmtMoney(oddLotOverview.summary.total_disposed_value, lang)
                        : <span style={{ fontSize: 13, color: "#94a3b8", fontStyle: "italic" }}>Ẩn theo vai trò</span>}
                    </div>
                    <div style={{ fontSize: 11.5, color: "#4B5563", marginTop: 2 }}>Theo dõi riêng giá trị xuất hủy</div>
                  </div>
                </div>
              )}

              {/* Odd-Lot (< 1m) Disposal Suggestions Table */}
              {oddLotOverview && (
                <div className="card-table" style={{ borderColor: oddLotOverview.suggestions.length > 0 ? "#fde047" : "#e5e7eb" }}>
                  <div style={{ padding: "12px 16px", background: "#FEFCE8", borderBottom: "1px solid #FDE047", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong style={{ color: "#854d0e", fontSize: 14 }}>
                        Đề xuất xuất hủy vải lẻ (&lt; 1m) ({oddLotOverview.suggestions.length})
                      </strong>
                      <div style={{ fontSize: 12, color: "#713f12" }}>
                        Phát hiện tự động phần lẻ <code>qty - FLOOR(qty)</code>. Bước 1: Tạo phiếu xuất hủy (<code>IS_DISPOSAL = TRUE</code>) → Bước 2: Xác nhận xuất hủy tại danh sách phiếu xuất bên dưới.
                      </div>
                    </div>
                  </div>
                  {oddLotOverview.suggestions.length === 0 ? (
                    <div style={{ padding: 16, fontSize: 13, color: "#4B5563" }}>
                      Hiện không có SKU vải nào phát sinh phần lẻ (&lt; 1m).
                    </div>
                  ) : (
                    <div className="table-scroll">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>Mã SP</th>
                            <th>Tên sản phẩm</th>
                            <th>Vị trí</th>
                            <th className="num">Tồn thực tế</th>
                            <th className="num">Khả dụng bán (FLOOR)</th>
                            <th className="num">SL lẻ (&lt; 1m)</th>
                            <th className="num">Đơn giá vốn</th>
                            <th className="num">Giá trị dự kiến hủy</th>
                            <th className="num">Thao tác (Bước 1)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {oddLotOverview.suggestions.map((s) => (
                            <tr key={s.product_id}>
                              <td style={{ fontWeight: 700, fontFamily: "monospace", color: "#1B498E" }}>
                                {s.sku_code}{s.width_cm ? ` (${s.width_cm}cm)` : ""}
                              </td>
                              <td>
                                <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                                  <span className="swatch" style={{ background: s.color_hex }} />
                                  <span>{s.product_name}</span>
                                </div>
                              </td>
                              <td><span className="badge badge-sky">{s.location_code ?? "DEFAULT"}</span></td>
                              <td className="num">{s.on_hand_qty} {s.unit}</td>
                              <td className="num" style={{ color: "#047857", fontWeight: 700 }}>{s.sellable_floor_qty} {s.unit}</td>
                              <td className="num" style={{ color: "#7A1C24", fontWeight: 800 }}>{s.odd_lot_qty} {s.unit}</td>
                              <td className="num">
                                {canSeeCost && typeof s.unit_cost === "number"
                                  ? fmtMoney(s.unit_cost, lang)
                                  : <span style={{ color: "#94a3b8", fontStyle: "italic", fontSize: 11.5 }}>Ẩn theo vai trò</span>}
                              </td>
                              <td className="num" style={{ fontWeight: 700, color: "#7A1C24" }}>
                                {canSeeCost && typeof s.estimated_disposal_value === "number"
                                  ? fmtMoney(s.estimated_disposal_value, lang)
                                  : <span style={{ color: "#94a3b8", fontStyle: "italic", fontSize: 11.5 }}>Ẩn theo vai trò</span>}
                              </td>
                              <td className="num">
                                {s.has_pending_disposal_slip ? (
                                  <span className="badge badge-gold">Đã có phiếu chờ duyệt</span>
                                ) : (
                                  <button
                                    className="btn btn-primary btn-sm"
                                    disabled={!perms.has("outbound.create")}
                                    onClick={() => void handleCreateOddLotDisposal(s.product_id, s.sku_code, s.odd_lot_qty)}
                                  >
                                    Tạo phiếu xuất hủy
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* KHU CHỜ HỦY (DISPOSAL_HOLD) — LỌC NGÀY / TUẦN & GỘP DUYỆT XUẤT HỦY 2 BƯỚC */}
              {disposalHoldReport && (
                <div className="card" style={{ display: "flex", flexDirection: "column", gap: 14, borderLeft: "4px solid #7A1C24" }}>
                  <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                    <div>
                      <h3 style={{ margin: 0, fontSize: 16, color: "#7A1C24" }}>
                        Khu chờ hủy (DISPOSAL_HOLD) — Gộp duyệt xuất hủy 2 bước
                      </h3>
                      <p style={{ margin: "3px 0 0", fontSize: 12, color: "#4B5563" }}>
                        Khúc dư đo thực tế khi xác nhận xuất hàng (opt-in cho SP có <code>supports_odd_lot_disposal = TRUE</code>) được đẩy vào <code>damaged_qty</code>, lọc theo ngày/tuần để Quản lý kho hoặc Kế toán kho gộp phiếu hủy.
                      </p>
                    </div>
                    {(perms.has("outbound.create") || (perms.has("outbound.view") && perms.has("nxt.view_cost"))) && (
                      <button
                        className="btn btn-primary"
                        disabled={selectedHoldIds.length === 0}
                        onClick={() => void handleCreateBatchDisposalFromHolds()}
                      >
                        Gộp tạo phiếu xuất hủy ({selectedHoldIds.length} khúc)
                      </button>
                    )}
                  </div>

                  {/* Date / Week Filters */}
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                    <button className={`chip ${holdFilter.preset === "ALL" ? "active" : ""}`} onClick={() => applyHoldDatePreset("ALL")}>Tất cả</button>
                    <button className={`chip ${holdFilter.preset === "TODAY" ? "active" : ""}`} onClick={() => applyHoldDatePreset("TODAY")}>Hôm nay</button>
                    <button className={`chip ${holdFilter.preset === "WEEK" ? "active" : ""}`} onClick={() => applyHoldDatePreset("WEEK")}>Tuần này (7 ngày)</button>
                    <input
                      type="date"
                      className="input"
                      style={{ width: 150 }}
                      value={holdFilter.from}
                      onChange={(e) => setHoldFilter((f) => ({ ...f, preset: "CUSTOM", from: e.target.value }))}
                    />
                    <span style={{ color: "#4B5563", fontSize: 12 }}>đến</span>
                    <input
                      type="date"
                      className="input"
                      style={{ width: 150 }}
                      value={holdFilter.to}
                      onChange={(e) => setHoldFilter((f) => ({ ...f, preset: "CUSTOM", to: e.target.value }))}
                    />
                    <select
                      className="select"
                      style={{ width: 190 }}
                      value={holdFilter.status}
                      onChange={(e) => setHoldFilter((f) => ({ ...f, status: e.target.value }))}
                    >
                      <option value="">Trạng thái: Tất cả</option>
                      <option value="PENDING_DISPOSAL">Chờ gộp hủy</option>
                      <option value="IN_DISPOSAL_SLIP">Đã gộp phiếu (B1)</option>
                      <option value="DISPOSED">Đã xuất hủy (B2)</option>
                    </select>
                  </div>

                  {/* Hold & Disposed Summary KPIs */}
                  <div className="kpi-grid">
                    <div className="kpi-card">
                      <div className="kpi-label">Đang chờ hủy (DISPOSAL_HOLD)</div>
                      <div className="kpi-value" style={{ color: "#b45309" }}>
                        {disposalHoldReport.summary.pending_hold_qty} m <span style={{ fontSize: 13, fontWeight: 600 }}>({disposalHoldReport.summary.pending_hold_count} khúc)</span>
                      </div>
                      <div style={{ fontSize: 12, color: "#4B5563", marginTop: 2 }}>
                        Giá trị chờ hủy:{" "}
                        <strong>
                          {canSeeCost && typeof disposalHoldReport.summary.pending_hold_value === "number"
                            ? fmtMoney(disposalHoldReport.summary.pending_hold_value, lang)
                            : "Ẩn theo vai trò"}
                        </strong>
                      </div>
                    </div>
                    <div className="kpi-card">
                      <div className="kpi-label">Đã gộp phiếu chờ xác nhận (B1→B2)</div>
                      <div className="kpi-value" style={{ color: "#1B498E" }}>
                        {disposalHoldReport.summary.in_slip_qty} m <span style={{ fontSize: 13, fontWeight: 600 }}>({disposalHoldReport.summary.in_slip_count} khúc)</span>
                      </div>
                    </div>
                    <div className="kpi-card">
                      <div className="kpi-label">Đã xuất hủy từ khu chờ hủy</div>
                      <div className="kpi-value" style={{ color: "#7A1C24" }}>
                        {disposalHoldReport.summary.disposed_qty} m <span style={{ fontSize: 13, fontWeight: 600 }}>({disposalHoldReport.summary.disposed_count} khúc)</span>
                      </div>
                      <div style={{ fontSize: 12, color: "#4B5563", marginTop: 2 }}>
                        Giá trị đã hủy:{" "}
                        <strong>
                          {canSeeCost && typeof disposalHoldReport.summary.disposed_value === "number"
                            ? fmtMoney(disposalHoldReport.summary.disposed_value, lang)
                            : "Ẩn theo vai trò"}
                        </strong>
                      </div>
                    </div>
                  </div>

                  {/* Hold Lots Table */}
                  {disposalHoldReport.items.length === 0 ? (
                    <div style={{ fontSize: 13, color: "#4B5563", padding: "6px 0" }}>
                      Chưa có khúc dư nào trong khu chờ hủy theo bộ lọc hiện tại.
                    </div>
                  ) : (
                    <div className="table-scroll" style={{ border: "1px solid #e5e7eb", borderRadius: 10 }}>
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th style={{ width: 38 }}>
                              <input
                                type="checkbox"
                                aria-label="Chọn tất cả khúc chờ hủy"
                                checked={
                                  disposalHoldReport.items.filter((h) => h.status === "PENDING_DISPOSAL").length > 0 &&
                                  disposalHoldReport.items
                                    .filter((h) => h.status === "PENDING_DISPOSAL")
                                    .every((h) => selectedHoldIds.includes(h.id))
                                }
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setSelectedHoldIds(
                                      disposalHoldReport.items
                                        .filter((h) => h.status === "PENDING_DISPOSAL")
                                        .map((h) => h.id),
                                    );
                                  } else {
                                    setSelectedHoldIds([]);
                                  }
                                }}
                              />
                            </th>
                            <th>Mã tem chờ hủy</th>
                            <th>Phiếu xuất gốc</th>
                            <th>Mã SP</th>
                            <th className="num">SL đo thực tế</th>
                            <th>Lý do</th>
                            <th className="num">Đơn giá vốn</th>
                            <th className="num">Giá trị chờ hủy</th>
                            <th>Trạng thái / Phiếu hủy</th>
                            <th>Ngày ghi nhận</th>
                          </tr>
                        </thead>
                        <tbody>
                          {disposalHoldReport.items.map((h) => {
                            const selectable = h.status === "PENDING_DISPOSAL";
                            return (
                              <tr key={h.id}>
                                <td>
                                  <input
                                    type="checkbox"
                                    disabled={!selectable}
                                    checked={selectedHoldIds.includes(h.id)}
                                    onChange={(e) => {
                                      setSelectedHoldIds((prev) =>
                                        e.target.checked ? [...prev, h.id] : prev.filter((id) => id !== h.id),
                                      );
                                    }}
                                  />
                                </td>
                                <td style={{ fontFamily: "monospace", fontWeight: 700, color: "#7A1C24" }}>{h.label_code}</td>
                                <td style={{ fontFamily: "monospace", color: "#1B498E" }}>{h.source_outbound_no}</td>
                                <td style={{ fontWeight: 600 }}>
                                  {h.sku_code} — {h.product_name}
                                </td>
                                <td className="num" style={{ fontWeight: 800 }}>{h.qty} {h.unit}</td>
                                <td><span className="badge badge-gold">{h.reason}</span></td>
                                <td className="num">
                                  {canSeeCost && typeof h.unit_cost === "number"
                                    ? fmtMoney(h.unit_cost, lang)
                                    : <span style={{ color: "#94a3b8", fontStyle: "italic", fontSize: 11.5 }}>Ẩn theo vai trò</span>}
                                </td>
                                <td className="num" style={{ fontWeight: 700, color: "#7A1C24" }}>
                                  {canSeeCost && typeof h.hold_value === "number"
                                    ? fmtMoney(h.hold_value, lang)
                                    : <span style={{ color: "#94a3b8", fontStyle: "italic", fontSize: 11.5 }}>Ẩn theo vai trò</span>}
                                </td>
                                <td>
                                  <span className={`badge ${h.status === "DISPOSED" ? "badge-emerald" : h.status === "IN_DISPOSAL_SLIP" ? "badge-sky" : "badge-amber"}`}>
                                    {h.status === "PENDING_DISPOSAL" ? "Chờ gộp hủy" : h.status === "IN_DISPOSAL_SLIP" ? `Gộp ${h.disposal_document_no ?? "PXH"}` : "Đã hủy"}
                                  </span>
                                </td>
                                <td className="tabular">{h.created_at.slice(0, 10)}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 5B. FR-NOTI: IN-APP NOTIFICATION CENTER */}
          {section === "notifications" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 20 }}>
                    Thông báo {unreadNotiCount > 0 && <span className="badge badge-rose" style={{ marginLeft: 8 }}>{unreadNotiCount} chưa đọc</span>}
                  </h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12, color: "#4B5563" }}>
                    Trung tâm thông báo nội bộ theo cấu hình ma trận vai trò. Bấm vào thông báo để đi thẳng đến đơn hàng hoặc chứng từ liên quan.
                  </p>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className={`chip ${!notiUnreadOnly ? "active" : ""}`}
                    onClick={() => setNotiUnreadOnly(false)}
                  >
                    Tất cả ({notificationsList.length})
                  </button>
                  <button
                    type="button"
                    className={`chip ${notiUnreadOnly ? "active" : ""}`}
                    onClick={() => setNotiUnreadOnly(true)}
                  >
                    Chưa đọc ({unreadNotiCount})
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    disabled={unreadNotiCount === 0}
                    onClick={() => void handleMarkAllNotificationsRead()}
                  >
                    Đánh dấu tất cả đã đọc
                  </button>
                </div>
              </div>

              <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {(() => {
                  const visibleNotis = notiUnreadOnly
                    ? notificationsList.filter((n) => !n.is_read)
                    : notificationsList;
                  if (visibleNotis.length === 0) {
                    return (
                      <div style={{ padding: 24, textAlign: "center", color: "#64748b", fontSize: 13 }}>
                        {notiUnreadOnly ? "Không có thông báo chưa đọc." : "Chưa có thông báo nào."}
                      </div>
                    );
                  }
                  return visibleNotis.map((n) => (
                    <div
                      key={n.id}
                      style={{
                        padding: "12px 14px",
                        borderRadius: 10,
                        border: `1px solid ${n.is_read ? "#e5e7eb" : "#bfdbfe"}`,
                        background: n.is_read ? "#ffffff" : "#eff6ff",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        gap: 12,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ minWidth: 0, flex: "1 1 320px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          {!n.is_read && (
                            <span
                              style={{
                                width: 8,
                                height: 8,
                                borderRadius: "50%",
                                background: "#dc2626",
                                display: "inline-block",
                                flexShrink: 0,
                              }}
                            />
                          )}
                          <strong style={{ fontSize: 13.5, color: "#111827" }}>{n.title}</strong>
                          <span className="badge badge-sky" style={{ fontSize: 10.5 }}>{n.event_type}</span>
                        </div>
                        <div style={{ fontSize: 12.5, color: "#374151", marginTop: 4 }}>{n.body}</div>
                        <div style={{ fontSize: 11.5, color: "#64748b", marginTop: 4 }} className="tabular">
                          {new Date(n.created_at).toLocaleString("vi-VN")}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                        {n.entity_type && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => void handleOpenNotificationTarget(n)}
                          >
                            Mở chi tiết ↗
                          </button>
                        )}
                        {!n.is_read && (
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            onClick={() => void handleMarkNotificationRead(n.id)}
                          >
                            Đánh dấu đã đọc
                          </button>
                        )}
                      </div>
                    </div>
                  ));
                })()}
              </div>
            </div>
          )}

          {/* 5C. RETROACTIVE APPROVALS (<= 1 MONTH) & EOD 22:00-23:59 SNAPSHOTS */}
          {section === "eod" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 20 }}>Duyệt hồi tố (&le; 1 tháng) &amp; Chốt sổ NXT 22:00–23:59 (UTC+7)</h2>
                  <p style={{ margin: "4px 0 0", fontSize: 12, color: "#4B5563" }}>
                    Chặn cứng sửa/hủy quá 1 tháng (<code>RETROACTIVE_PERIOD_EXCEEDED</code>). Yêu cầu hợp lệ tạo link duyệt 1 lần qua email; sau duyệt đánh dấu <code>is_dirty = TRUE</code> để job cuối ngày tính lại WAC và chốt <code>closing(D) == opening(D+1)</code>.
                  </p>
                </div>
                {(perms.has("inbound.confirm") || perms.has("nxt.view_cost") || perms.has("users.manage")) && (
                  <button className="btn btn-primary" onClick={() => void handleRunEodJob()}>
                    ▶ Chạy Job cuối ngày ngay (Idempotent)
                  </button>
                )}
              </div>

              <div className="kpi-grid">
                <div className="kpi-card">
                  <div className="kpi-label">Khung lịch chạy job cuối ngày</div>
                  <div className="kpi-value" style={{ fontSize: 17, color: "#1B498E" }}>22:00 – 23:59 UTC+7</div>
                  <div style={{ fontSize: 11.5, color: "#4B5563", marginTop: 2 }}>Cron: <code>0 22 * * *</code> (Asia/Ho_Chi_Minh) + pg_advisory_lock</div>
                </div>
                <div className="kpi-card" style={{ borderLeft: "4px solid #EAB308" }}>
                  <div className="kpi-label">Yêu cầu hồi tố chờ duyệt</div>
                  <div className="kpi-value" style={{ color: "#854d0e" }}>
                    {retroRequests.filter((r) => r.status === "PENDING_APPROVAL").length} yêu cầu
                  </div>
                  <div style={{ fontSize: 11.5, color: "#4B5563", marginTop: 2 }}>Giới hạn hồi tố: tối đa 1 tháng</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Snapshot NXT đang đánh dấu dirty</div>
                  <div className="kpi-value" style={{ color: "#7A1C24" }}>
                    {dailySnapshots.filter((s) => s.is_dirty).length} dòng
                  </div>
                  <div style={{ fontSize: 11.5, color: "#4B5563", marginTop: 2 }}>Sẽ tự tính lại trong khung 22:00–23:59</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Lần chạy job cuối gần nhất</div>
                  <div className="kpi-value" style={{ fontSize: 16, color: "#047857" }}>
                    {jobRuns[0] ? `${jobRuns[0].status} (${jobRuns[0].snapshots_upserted})` : "Chưa chạy"}
                  </div>
                  <div style={{ fontSize: 11.5, color: "#4B5563", marginTop: 2 }}>
                    {jobRuns[0] ? `${jobRuns[0].start_date} → ${jobRuns[0].end_date}` : "Bấm chạy ngay để tạo snapshot đầu tiên"}
                  </div>
                </div>
              </div>

              {/* Submit Retroactive Edit/Cancel Request Form */}
              <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <h3 style={{ margin: 0, fontSize: 15.5, color: "#111827" }}>Gửi yêu cầu sửa / hủy chứng từ quá khứ (&le; 1 tháng)</h3>
                <div className="filter-grid">
                  <div>
                    <label style={{ fontSize: 11.5, color: "#4B5563" }}>Loại chứng từ</label>
                    <select
                      className="select"
                      value={retroForm.entity_type}
                      onChange={(e) => setRetroForm((f) => ({ ...f, entity_type: e.target.value as RetroactiveEntityType }))}
                    >
                      <option value="INBOUND">Phiếu nhập (INBOUND)</option>
                      <option value="OUTBOUND">Phiếu xuất (OUTBOUND)</option>
                      <option value="ORDER">Đơn hàng (ORDER)</option>
                    </select>
                  </div>
                  <div>
                    <label style={{ fontSize: 11.5, color: "#4B5563" }}>Mã phiếu / Mã đơn (VD: PN-2026-001)</label>
                    <input
                      className="input"
                      value={retroForm.entity_id}
                      onChange={(e) => setRetroForm((f) => ({ ...f, entity_id: e.target.value }))}
                      placeholder="PN-2026-001 hoặc UUID"
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 11.5, color: "#4B5563" }}>Hành động</label>
                    <select
                      className="select"
                      value={retroForm.action_type}
                      onChange={(e) => setRetroForm((f) => ({ ...f, action_type: e.target.value as RetroactiveActionType }))}
                    >
                      <option value="EDIT">Sửa hồi tố (EDIT)</option>
                      <option value="CANCEL">Hủy hồi tố (CANCEL)</option>
                    </select>
                  </div>
                  {retroForm.action_type === "EDIT" && (
                    <>
                      <div>
                        <label style={{ fontSize: 11.5, color: "#4B5563" }}>SL mới (tùy chọn)</label>
                        <input
                          type="number"
                          step="0.01"
                          className="input"
                          value={retroForm.new_qty}
                          onChange={(e) => setRetroForm((f) => ({ ...f, new_qty: e.target.value }))}
                          placeholder="VD: 95"
                        />
                      </div>
                      <div>
                        <label style={{ fontSize: 11.5, color: "#4B5563" }}>Đơn giá nhập mới (tùy chọn)</label>
                        <input
                          type="number"
                          className="input"
                          value={retroForm.new_unit_cost}
                          onChange={(e) => setRetroForm((f) => ({ ...f, new_unit_cost: e.target.value }))}
                          placeholder="VD: 90000"
                        />
                      </div>
                    </>
                  )}
                  <div>
                    <label style={{ fontSize: 11.5, color: "#4B5563" }}>Email người duyệt (mặc định Chủ DN)</label>
                    <input
                      type="email"
                      className="input"
                      value={retroForm.approver_email}
                      onChange={(e) => setRetroForm((f) => ({ ...f, approver_email: e.target.value }))}
                      placeholder="owner@binhan.vn"
                    />
                  </div>
                  <div style={{ gridColumn: "1 / -1" }}>
                    <label style={{ fontSize: 11.5, color: "#4B5563" }}>Lý do sửa/hủy hồi tố (bắt buộc)</label>
                    <input
                      className="input"
                      value={retroForm.reason}
                      onChange={(e) => setRetroForm((f) => ({ ...f, reason: e.target.value }))}
                      placeholder="VD: NCC xuất hóa đơn điều chỉnh giá vốn đợt nhập ngày 20/12"
                    />
                  </div>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                  {lastApprovalLink ? (
                    <div style={{ fontSize: 12, color: "#1B498E" }}>
                      Link duyệt 1 lần (qua email):{" "}
                      <a href={lastApprovalLink} style={{ fontFamily: "monospace", color: "#7A1C24" }}>{lastApprovalLink}</a>
                    </div>
                  ) : <span />}
                  <button className="btn btn-primary" onClick={() => void handleSubmitRetroRequest()}>
                    Gửi yêu cầu &amp; Email duyệt 1 lần
                  </button>
                </div>
              </div>

              {/* Retroactive Approval Queue */}
              <div className="card-table">
                <div style={{ padding: "12px 16px", background: "#EEF2F7", borderBottom: "1px solid #d1d5db", fontWeight: 700, color: "#1B498E" }}>
                  Hàng đợi phê duyệt hồi tố ({retroRequests.length})
                </div>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Chứng từ</th>
                        <th>Ngày CT</th>
                        <th>Hành động</th>
                        <th>Lý do</th>
                        <th>Diff đề xuất</th>
                        <th>Người duyệt</th>
                        <th>Trạng thái</th>
                        <th className="num">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {retroRequests.map((r) => (
                        <tr key={r.id}>
                          <td style={{ fontFamily: "monospace", fontWeight: 700, color: "#1B498E" }}>
                            {r.entity_no} <span className="badge">{r.entity_type}</span>
                          </td>
                          <td className="tabular">{r.document_date}</td>
                          <td><span className="badge badge-gold">{r.action_type}</span></td>
                          <td style={{ maxWidth: 260, whiteSpace: "normal" }}>{r.reason}</td>
                          <td style={{ fontFamily: "monospace", fontSize: 11.5 }}>{JSON.stringify(r.new_values)}</td>
                          <td style={{ fontSize: 12 }}>{r.approver_email ?? "Chủ DN"}</td>
                          <td>
                            <span className={`badge ${r.status === "APPROVED" ? "badge-emerald" : r.status === "REJECTED" ? "badge-rose" : "badge-amber"}`}>
                              {r.status}
                            </span>
                          </td>
                          <td className="num" style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                            {r.status === "PENDING_APPROVAL" && (
                              <>
                                <button className="btn btn-primary btn-sm" onClick={() => void handleReviewRetroRequest(r.id, "APPROVE")}>
                                  Phê duyệt
                                </button>
                                <button className="btn btn-danger-outline btn-sm" onClick={() => void handleReviewRetroRequest(r.id, "REJECT")}>
                                  Từ chối
                                </button>
                              </>
                            )}
                          </td>
                        </tr>
                      ))}
                      {retroRequests.length === 0 && (
                        <tr><td colSpan={8} style={{ textAlign: "center", padding: 20, color: "#4B5563" }}>Chưa có yêu cầu sửa/hủy hồi tố nào.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Daily Inventory Snapshots Table */}
              <div className="card-table">
                <div style={{ padding: "12px 16px", background: "#EEF2F7", borderBottom: "1px solid #d1d5db", fontWeight: 700, color: "#1B498E" }}>
                  Snapshot tồn đầu/cuối kỳ NXT theo ngày (daily_inventory_snapshots — {dailySnapshots.length} dòng)
                </div>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Ngày chốt</th>
                        <th>Mã SP</th>
                        <th className="num">SL đầu kỳ</th>
                        <th className="num">GT đầu kỳ</th>
                        <th className="num">SL nhập</th>
                        <th className="num">SL xuất</th>
                        <th className="num">SL cuối kỳ</th>
                        <th className="num">GT cuối kỳ</th>
                        <th className="num">Giá vốn</th>
                        <th>Trạng thái</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dailySnapshots.slice(0, 40).map((s) => (
                        <tr key={s.id}>
                          <td className="tabular" style={{ fontWeight: 700 }}>{s.snapshot_date}</td>
                          <td style={{ fontFamily: "monospace", color: "#1B498E", fontWeight: 700 }}>
                            {s.sku_code}{s.width_cm ? ` (${s.width_cm}cm)` : ""}
                          </td>
                          <td className="num">{s.opening_qty}</td>
                          <td className="num">{canSeeCost && typeof s.opening_value === "number" ? fmtMoney(s.opening_value, lang) : "Ẩn theo vai trò"}</td>
                          <td className="num" style={{ color: "#047857" }}>+{s.inbound_qty}</td>
                          <td className="num" style={{ color: "#be123c" }}>-{s.outbound_qty}</td>
                          <td className="num" style={{ fontWeight: 800 }}>{s.closing_qty}</td>
                          <td className="num" style={{ fontWeight: 700 }}>{canSeeCost && typeof s.closing_value === "number" ? fmtMoney(s.closing_value, lang) : "Ẩn theo vai trò"}</td>
                          <td className="num">{canSeeCost && typeof s.unit_cost === "number" ? fmtMoney(s.unit_cost, lang) : "Ẩn theo vai trò"}</td>
                          <td>
                            <span className={`badge ${s.is_dirty ? "badge-rose" : "badge-emerald"}`}>
                              {s.is_dirty ? "DIRTY (Chờ job 22h)" : "Đã chốt"}
                            </span>
                          </td>
                        </tr>
                      ))}
                      {dailySnapshots.length === 0 && (
                        <tr><td colSpan={10} style={{ textAlign: "center", padding: 20, color: "#4B5563" }}>Chưa có snapshot ngày nào. Bấm "Chạy Job cuối ngày ngay" để chốt tồn.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Job Run Audit Log */}
              <div className="card-table">
                <div style={{ padding: "12px 16px", background: "#EEF2F7", borderBottom: "1px solid #d1d5db", fontWeight: 700, color: "#1B498E" }}>
                  Lịch sử chạy job cuối ngày (inventory_job_runs)
                </div>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Tên Job</th>
                        <th>Khung giờ</th>
                        <th>Khoảng ngày</th>
                        <th className="num">SKU tính lại</th>
                        <th className="num">Snapshot chốt</th>
                        <th>Trạng thái</th>
                        <th>Thời điểm chạy</th>
                      </tr>
                    </thead>
                    <tbody>
                      {jobRuns.map((j) => (
                        <tr key={j.id}>
                          <td style={{ fontFamily: "monospace", fontWeight: 700 }}>{j.job_name}</td>
                          <td>{j.schedule_window_tz}</td>
                          <td className="tabular">{j.start_date} → {j.end_date}</td>
                          <td className="num">{j.products_recalculated}</td>
                          <td className="num" style={{ fontWeight: 700 }}>{j.snapshots_upserted}</td>
                          <td><span className={`badge ${j.status === "COMPLETED" ? "badge-emerald" : "badge-amber"}`}>{j.status}</span></td>
                          <td className="tabular">{j.started_at.slice(0, 19).replace("T", " ")}</td>
                        </tr>
                      ))}
                      {jobRuns.length === 0 && (
                        <tr><td colSpan={7} style={{ textAlign: "center", padding: 18, color: "#4B5563" }}>Chưa có lịch sử chạy job.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* 6. USERS & 26-PERMISSION RBAC MATRIX */}
          {section === "users" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {!rbacMeta ? (
                <div className="card">Vai trò <strong>{role}</strong> không có quyền quản trị tài khoản & phân quyền (<code>users.manage</code>).</div>
              ) : (
                <>
                  <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                    <div>
                      <h2 style={{ margin: 0, fontSize: 20 }}>Tài khoản & Phân quyền (26 quyền nguyên tử)</h2>
                    </div>
                    {usersTab === "list" && (
                      <button className="btn btn-emerald" onClick={() => setShowUserModal(true)}>+ Thêm nhân sự</button>
                    )}
                  </div>

                  <div style={{ display: "flex", gap: 8 }}>
                    <button className={`chip ${usersTab === "list" ? "active" : ""}`} onClick={() => setUsersTab("list")}>Danh sách nhân sự</button>
                    <button className={`chip ${usersTab === "matrix" ? "active" : ""}`} onClick={() => setUsersTab("matrix")}>Quyền theo vai trò (26×5)</button>
                  </div>

                  {usersTab === "list" ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                      {/* PENDING GMAIL APPROVALS */}
                      <div className="card" style={{ borderColor: (rbacMeta.pending_users?.length ?? 0) > 0 ? "#fcd34d" : "#e2e8f0", background: (rbacMeta.pending_users?.length ?? 0) > 0 ? "#fffbeb" : "#fff" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                          <div>
                            <h3 style={{ margin: 0, fontSize: 15.5, color: "#92400e" }}>
                              Tài khoản chờ duyệt ({rbacMeta.pending_users?.length ?? 0})
                            </h3>
                            <p style={{ margin: "2px 0 0", fontSize: 12, color: "#78716c" }}>
                              Nhân sự đăng nhập Gmail cá nhân lần đầu sẽ ở trạng thái <code>PENDING_APPROVAL</code> và bị RLS chặn hoàn toàn dữ liệu kho cho đến khi Admin chọn vai trò & kho mặc định.
                            </p>
                          </div>
                        </div>

                        {(rbacMeta.pending_users?.length ?? 0) === 0 ? (
                          <div style={{ fontSize: 12.5, color: "#64748b", padding: "8px 0" }}>
                            Hiện không có tài khoản Gmail nào đang chờ phê duyệt.
                          </div>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                            {rbacMeta.pending_users.map((u) => {
                              const draft = getPendingDraft(u);
                              return (
                                <div
                                  key={u.id}
                                  style={{
                                    background: "#fff",
                                    border: "1px solid #fde68a",
                                    borderRadius: 10,
                                    padding: 12,
                                    display: "grid",
                                    gridTemplateColumns: "minmax(180px, 1.3fr) minmax(150px, 1fr) minmax(150px, 1fr) minmax(140px, 1fr) auto",
                                    gap: 10,
                                    alignItems: "center",
                                  }}
                                >
                                  <div>
                                    <div style={{ fontWeight: 700, fontSize: 13.5 }}>{u.full_name}</div>
                                    <div style={{ fontFamily: "monospace", fontSize: 12, color: "#1d4ed8" }}>{u.email ?? u.account_identifier}</div>
                                    <span className="badge badge-amber" style={{ marginTop: 4 }}>Chờ duyệt</span>
                                  </div>
                                  <div>
                                    <label style={{ fontSize: 11, color: "#64748b", display: "block", marginBottom: 3 }}>Chọn vai trò</label>
                                    <select
                                      className="select"
                                      value={draft.role}
                                      onChange={(e) =>
                                        setPendingDrafts((prev) => ({
                                          ...prev,
                                          [u.id]: { ...draft, role: e.target.value as RoleKey },
                                        }))
                                      }
                                    >
                                      {(rbacMeta.roles?.length
                                        ? rbacMeta.roles.map((r) => ({ key: r.key, vi: r.labelVi }))
                                        : ROLE_OPTIONS
                                      ).map((r) => (
                                        <option key={r.key} value={r.key}>{r.vi}</option>
                                      ))}
                                    </select>
                                  </div>
                                  <div>
                                    <label style={{ fontSize: 11, color: "#64748b", display: "block", marginBottom: 3 }}>Kho mặc định</label>
                                    <select
                                      className="select"
                                      value={draft.warehouse_id}
                                      onChange={(e) =>
                                        setPendingDrafts((prev) => ({
                                          ...prev,
                                          [u.id]: { ...draft, warehouse_id: e.target.value },
                                        }))
                                      }
                                    >
                                      {(rbacMeta.warehouses ?? []).map((w) => (
                                        <option key={w.id} value={w.id}>{w.code} — {w.name}</option>
                                      ))}
                                    </select>
                                  </div>
                                  <div>
                                    <label style={{ fontSize: 11, color: "#64748b", display: "block", marginBottom: 3 }}>Ghi chú / Lý do từ chối</label>
                                    <input
                                      className="input"
                                      value={draft.note}
                                      onChange={(e) =>
                                        setPendingDrafts((prev) => ({
                                          ...prev,
                                          [u.id]: { ...draft, note: e.target.value },
                                        }))
                                      }
                                      placeholder="Tùy chọn..."
                                    />
                                  </div>
                                  <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                                    <button className="btn btn-emerald btn-sm" onClick={() => void handleApprovePendingUser(u)}>
                                      Duyệt & Cấp quyền
                                    </button>
                                    <button className="btn btn-danger-outline btn-sm" onClick={() => void handleRejectPendingUser(u)}>
                                      Từ chối
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {/* ACTIVE / SUSPENDED / REJECTED STAFF TABLE */}
                      <div className="card-table">
                        <div className="table-scroll">
                          <table className="data-table">
                            <thead>
                              <tr>
                                <th>Họ tên</th>
                                <th>Email / Tài khoản</th>
                                <th>Kho mặc định</th>
                                <th>Vai trò</th>
                                <th>Session Ver</th>
                                <th>Trạng thái</th>
                                <th className="num">Thao tác</th>
                              </tr>
                            </thead>
                            <tbody>
                              {rbacMeta.users
                                .filter((u) => u.status !== "PENDING_APPROVAL")
                                .map((u) => {
                                  const whName =
                                    rbacMeta.warehouses?.find((w) => w.id === u.default_warehouse_id)?.name ??
                                    u.default_warehouse_id ??
                                    "—";
                                  return (
                                    <tr key={u.id}>
                                      <td style={{ fontWeight: 600 }}>{u.full_name}</td>
                                      <td style={{ fontFamily: "monospace", fontSize: 12.5 }}>{u.email ?? u.account_identifier}</td>
                                      <td style={{ fontSize: 12 }}>{whName}</td>
                                      <td>
                                        {u.role ? (
                                          <select
                                            className="select"
                                            style={{ width: "auto" }}
                                            value={u.role}
                                            onChange={async (e) => {
                                              await apiFetch(`/api/inventory/users/${u.id}/role`, {
                                                method: "PATCH",
                                                body: JSON.stringify({ role: e.target.value }),
                                              });
                                              showToast("Đã đổi vai trò & thu hồi phiên real-time.");
                                              await refreshData();
                                            }}
                                          >
                                            {ROLE_OPTIONS.map((r) => <option key={r.key} value={r.key}>{r.vi}</option>)}
                                          </select>
                                        ) : (
                                          <span style={{ color: "#94a3b8", fontStyle: "italic", fontSize: 12 }}>Chưa gán</span>
                                        )}
                                      </td>
                                      <td style={{ fontFamily: "monospace" }}>v{u.session_version}</td>
                                      <td>
                                        <span className={`badge ${u.status === "ACTIVE" ? "badge-emerald" : u.status === "REJECTED" ? "badge-amber" : "badge-rose"}`}>
                                          {u.status === "ACTIVE" ? "Đang hoạt động" : u.status === "REJECTED" ? "Từ chối" : "Tạm khóa"}
                                        </span>
                                      </td>
                                      <td className="num">
                                        {u.status === "REJECTED" && !u.role ? (
                                          <button
                                            className="btn btn-emerald btn-sm"
                                            onClick={() => void handleApprovePendingUser(u)}
                                          >
                                            Duyệt lại
                                          </button>
                                        ) : (
                                          <button
                                            className="btn btn-outline btn-sm"
                                            onClick={async () => {
                                              await apiFetch(`/api/inventory/users/${u.id}/status`, {
                                                method: "PATCH",
                                                body: JSON.stringify({ status: u.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE" }),
                                              });
                                              showToast(u.status === "ACTIVE" ? "Đã tạm khóa & thu hồi phiên ngay." : "Đã mở khóa tài khoản.");
                                              await refreshData();
                                            }}
                                          >
                                            {u.status === "ACTIVE" ? "Tạm khóa" : "Mở khóa"}
                                          </button>
                                        )}
                                      </td>
                                    </tr>
                                  );
                                })}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="card-table">
                      <div className="table-scroll">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Phân hệ</th>
                              <th>Mã quyền</th>
                              <th>Mô tả</th>
                              {rbacMeta.roles.map((r) => <th key={r.key} style={{ textAlign: "center" }}>{r.labelVi}</th>)}
                            </tr>
                          </thead>
                          <tbody>
                            {rbacMeta.permissions.map((p) => (
                              <tr key={p.code}>
                                <td style={{ fontWeight: 600 }}>{p.group}</td>
                                <td style={{ fontFamily: "monospace", color: "#1d4ed8" }}>{p.code}</td>
                                <td>{p.descVi}</td>
                                {rbacMeta.roles.map((r) => {
                                  const checked = rbacMeta.role_permissions[r.key].includes(p.code);
                                  const locked = r.key === "OWNER" && p.code === "users.manage";
                                  return (
                                    <td key={r.key} style={{ textAlign: "center" }}>
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        disabled={locked}
                                        onChange={async (e) => {
                                          await apiFetch(`/api/inventory/roles/${r.key}/permissions`, {
                                            method: "PATCH",
                                            body: JSON.stringify({ permission_code: p.code, granted: e.target.checked }),
                                          });
                                          showToast(`Đã cập nhật quyền ${p.code} cho ${r.labelVi}.`);
                                          await refreshData();
                                        }}
                                      />
                                    </td>
                                  );
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </main>
      </div>

      {/* CREATE ORDER MODAL (with 250ms debounced SKU search) */}
      {showOrderModal && (
        <div className="modal-backdrop">
          <div className="modal-box" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <h3 style={{ margin: 0 }}>Tạo đơn hàng / Phiếu tạm tính mới</h3>
            <div className="filter-grid">
              <div><label style={{ fontSize: 11.5 }}>Khách hàng</label><input className="input" value={orderForm.customer_name} onChange={(e) => setOrderForm((f) => ({ ...f, customer_name: e.target.value }))} /></div>
              <div><label style={{ fontSize: 11.5 }}>Số điện thoại</label><input className="input" value={orderForm.customer_phone} onChange={(e) => setOrderForm((f) => ({ ...f, customer_phone: e.target.value }))} /></div>
              <div><label style={{ fontSize: 11.5 }}>Địa chỉ giao hàng</label><input className="input" value={orderForm.delivery_address} onChange={(e) => setOrderForm((f) => ({ ...f, delivery_address: e.target.value }))} /></div>
              <div><label style={{ fontSize: 11.5 }}>Nhân viên phụ trách</label><input className="input" value={orderForm.salesperson_name} onChange={(e) => setOrderForm((f) => ({ ...f, salesperson_name: e.target.value }))} /></div>
              <div style={{ gridColumn: "1 / -1" }}><label style={{ fontSize: 11.5 }}>Tài khoản thanh toán</label><input className="input" value={orderForm.bank_account_info} onChange={(e) => setOrderForm((f) => ({ ...f, bank_account_info: e.target.value }))} /></div>
              <div style={{ gridColumn: "1 / -1" }}>
                <label style={{ fontSize: 11.5 }}>Tìm nhanh SKU (debounce 250ms)</label>
                <input className="input" value={orderSkuSearch} onChange={(e) => setOrderSkuSearch(e.target.value)} placeholder="Gõ mã vải hoặc tên màu..." />
              </div>
              <div style={{ gridColumn: "1 / -1" }}>
                <label style={{ fontSize: 11.5 }}>Chọn sản phẩm</label>
                <select className="select" value={orderForm.product_id} onChange={(e) => setOrderForm((f) => ({ ...f, product_id: e.target.value }))}>
                  {filteredOrderProducts.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.sku_code}{p.width_cm ? ` (${p.width_cm}cm)` : ""} — {p.name} (Khả dụng: {Math.max(0, p.on_hand_qty - p.reserved_qty)}{p.unit})
                    </option>
                  ))}
                </select>
              </div>
              <div><label style={{ fontSize: 11.5 }}>Quy cách</label><input className="input" value={orderForm.pack_spec} onChange={(e) => setOrderForm((f) => ({ ...f, pack_spec: e.target.value }))} /></div>
              <div><label style={{ fontSize: 11.5 }}>Số bộ</label><input type="number" className="input" value={orderForm.sets_qty} onChange={(e) => setOrderForm((f) => ({ ...f, sets_qty: Number(e.target.value) }))} /></div>
              <div><label style={{ fontSize: 11.5 }}>Số lượng (SL)</label><input type="number" step="0.01" className="input" value={orderForm.qty} onChange={(e) => setOrderForm((f) => ({ ...f, qty: Number(e.target.value) }))} /></div>
              <div><label style={{ fontSize: 11.5 }}>Đơn giá</label><input type="number" className="input" value={orderForm.unit_price} onChange={(e) => setOrderForm((f) => ({ ...f, unit_price: Number(e.target.value) }))} /></div>
              <div><label style={{ fontSize: 11.5 }}>CK (%)</label><input type="number" step="0.01" className="input" value={orderForm.discount_pct} onChange={(e) => setOrderForm((f) => ({ ...f, discount_pct: Number(e.target.value) }))} /></div>
              <div><label style={{ fontSize: 11.5 }}>GTGT (%)</label><input type="number" step="0.01" className="input" value={orderForm.vat_pct} onChange={(e) => setOrderForm((f) => ({ ...f, vat_pct: Number(e.target.value) }))} /></div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button className="btn btn-outline" onClick={() => setShowOrderModal(false)}>Hủy</button>
              <button className="btn btn-primary" onClick={handleCreateOrder}>Lưu đơn hàng</button>
            </div>
          </div>
        </div>
      )}

      {/* CREATE / EDIT PRODUCT MODAL (FR-PROD) */}
      {showProductModal && (() => {
        const isEditLocked = Boolean(editingProduct && (editingProduct.tx_count ?? 0) > 0);
        return (
          <div className="modal-backdrop">
            <div className="modal-box" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <h3 style={{ margin: 0 }}>
                {editingProduct ? `Chỉnh sửa sản phẩm — ${editingProduct.sku_code}` : "Thêm sản phẩm mới"}
              </h3>
              {isEditLocked && (
                <div
                  role="note"
                  style={{
                    padding: "10px 12px",
                    borderRadius: 10,
                    background: "#fffbeb",
                    border: "1px solid #fcd34d",
                    color: "#92400e",
                    fontSize: 12.5,
                    lineHeight: 1.5,
                  }}
                >
                  <strong>Khóa chỉnh sửa định lượng:</strong> {FR_PROD_EDIT_LOCKED_MESSAGE} Bạn vẫn có thể cập nhật tên sản phẩm, ghi chú và trạng thái kinh doanh.
                </div>
              )}
              <div className="filter-grid">
                <div>
                  <label style={{ fontSize: 11.5 }}>Mã SP (VD: BA02-12)</label>
                  <input
                    className="input"
                    disabled={isEditLocked}
                    title={isEditLocked ? FR_PROD_EDIT_LOCKED_MESSAGE : undefined}
                    value={productForm.sku_code}
                    onChange={(e) => setProductForm((f) => ({ ...f, sku_code: e.target.value }))}
                  />
                </div>
                <div>
                  <label style={{ fontSize: 11.5 }}>Loại SP</label>
                  <select
                    className="select"
                    value={productForm.item_type}
                    onChange={(e) => setProductForm((f) => ({ ...f, item_type: e.target.value as "FABRIC" | "ACCESSORY" | "SERVICE" }))}
                  >
                    <option value="FABRIC">FABRIC</option>
                    <option value="ACCESSORY">ACCESSORY</option>
                    <option value="SERVICE">SERVICE</option>
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 11.5 }}>Khổ vải cm (trống nếu PK/DV)</label>
                  <input
                    className="input"
                    value={productForm.width_cm}
                    onChange={(e) => setProductForm((f) => ({ ...f, width_cm: e.target.value }))}
                    placeholder="280 hoặc 320"
                  />
                </div>
                <div style={{ gridColumn: "1 / -1" }}>
                  <label style={{ fontSize: 11.5 }}>Tên sản phẩm</label>
                  <input
                    className="input"
                    value={productForm.name}
                    onChange={(e) => setProductForm((f) => ({ ...f, name: e.target.value }))}
                  />
                </div>
                <div>
                  <label style={{ fontSize: 11.5 }}>Quy cách</label>
                  <input
                    className="input"
                    disabled={isEditLocked}
                    title={isEditLocked ? FR_PROD_EDIT_LOCKED_MESSAGE : undefined}
                    value={productForm.pack_spec}
                    onChange={(e) => setProductForm((f) => ({ ...f, pack_spec: e.target.value }))}
                  />
                </div>
                <div>
                  <label style={{ fontSize: 11.5 }}>ĐVT chính</label>
                  <input
                    className="input"
                    disabled={isEditLocked}
                    title={isEditLocked ? FR_PROD_EDIT_LOCKED_MESSAGE : undefined}
                    value={productForm.unit}
                    onChange={(e) => setProductForm((f) => ({ ...f, unit: e.target.value }))}
                  />
                </div>
                <div>
                  <label style={{ fontSize: 11.5 }}>Hệ số quy đổi</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.0001"
                    className="input"
                    disabled={isEditLocked}
                    title={isEditLocked ? FR_PROD_EDIT_LOCKED_MESSAGE : undefined}
                    value={productForm.conversion_factor}
                    onChange={(e) => setProductForm((f) => ({ ...f, conversion_factor: e.target.value }))}
                  />
                </div>
                {editingProduct ? (
                  <div>
                    <label style={{ fontSize: 11.5 }}>Trạng thái</label>
                    <select
                      className="select"
                      value={productForm.status}
                      onChange={(e) => setProductForm((f) => ({ ...f, status: e.target.value as "ACTIVE" | "ARCHIVED" }))}
                    >
                      <option value="ACTIVE">Đang kinh doanh</option>
                      <option value="ARCHIVED">Ngừng kinh doanh</option>
                    </select>
                  </div>
                ) : (
                  <div>
                    <label style={{ fontSize: 11.5 }}>Giá vốn mặc định</label>
                    <input
                      type="number"
                      className="input"
                      value={productForm.default_cost}
                      onChange={(e) => setProductForm((f) => ({ ...f, default_cost: Number(e.target.value) }))}
                    />
                  </div>
                )}
                <div style={{ gridColumn: "1 / -1" }}>
                  <label style={{ fontSize: 11.5 }}>Ghi chú</label>
                  <input
                    className="input"
                    value={productForm.description}
                    onChange={(e) => setProductForm((f) => ({ ...f, description: e.target.value }))}
                    placeholder="Ghi chú mô tả sản phẩm..."
                  />
                </div>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => {
                    setShowProductModal(false);
                    setEditingProduct(null);
                  }}
                >
                  Hủy
                </button>
                <button type="button" className="btn btn-primary" onClick={() => void handleSaveProduct()}>
                  {editingProduct ? "Lưu thay đổi" : "Lưu sản phẩm"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* FR-ORD-GIN SHORTAGE / OVERDRAFT OVERRIDE MODAL */}
      {confirmOrderShortage && (() => {
        const canOverride =
          perms.has("orders.cancel_approve") ||
          perms.has("outbound.confirm") ||
          perms.has("users.manage");
        return (
          <div className="modal-backdrop">
            <div className="modal-box" style={{ maxWidth: 560, display: "flex", flexDirection: "column", gap: 12 }}>
              <h3 style={{ margin: 0, color: "#be123c" }}>
                Thiếu tồn khả dụng — {confirmOrderShortage.order.order_no}
              </h3>
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: 10,
                  background: "#fff1f2",
                  border: "1px solid #fecdd3",
                  color: "#9f1239",
                  fontSize: 13,
                  lineHeight: 1.5,
                }}
              >
                {confirmOrderShortage.message}
              </div>
              {canOverride ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <label style={{ fontSize: 12, fontWeight: 600 }}>
                    Lý do duyệt xác nhận vượt tồn (bắt buộc — ghi nhận vào nhật ký kiểm toán):
                  </label>
                  <textarea
                    className="input"
                    rows={3}
                    value={confirmOrderShortage.overrideReason}
                    placeholder="VD: Hàng NCC đang trên xe giao chiều nay, Chủ DN duyệt giữ đơn..."
                    onChange={(e) =>
                      setConfirmOrderShortage((prev) =>
                        prev ? { ...prev, overrideReason: e.target.value } : prev,
                      )
                    }
                  />
                </div>
              ) : (
                <div style={{ fontSize: 12.5, color: "#4B5563" }}>
                  Bạn không có quyền duyệt xác nhận vượt tồn. Vui lòng giảm số lượng đặt hoặc liên hệ Quản lý kho / Chủ doanh nghiệp.
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setConfirmOrderShortage(null)}
                >
                  Đóng
                </button>
                {canOverride && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={confirmOrderShortage.overrideReason.trim().length < 3}
                    onClick={() =>
                      void handleConfirmOrder(confirmOrderShortage.order, {
                        allow_overdraft: true,
                        override_reason: confirmOrderShortage.overrideReason.trim(),
                      })
                    }
                  >
                    Duyệt xác nhận vượt tồn
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* FR-GRN & FR-GIN DETAIL MODAL */}
      {detailDoc && (() => {
        const { kind, doc } = detailDoc;
        const badge = formatDocStatusBadge(doc.doc_status);
        const isDraft = doc.doc_status === "NEW" || doc.doc_status === "DRAFT";
        const isPending = doc.doc_status === "PENDING";
        const isConfirmed = doc.doc_status === "CONFIRMED";
        const isCancelled = doc.doc_status === "CANCELLED";
        const createPerm: PermissionCode = kind === "INBOUND" ? "inbound.create" : "outbound.create";
        const approvePerm: PermissionCode = kind === "INBOUND" ? "inbound.cancel_approve" : "outbound.cancel_approve";
        const canEditOrDelete =
          (isDraft && (perms.has(createPerm) || perms.has(approvePerm))) ||
          (isPending && perms.has(approvePerm));
        const within1Month = isWithinOneMonthClient(doc.doc_date);
        return (
          <div className="modal-backdrop">
            <div className="modal-box" style={{ maxWidth: 760, display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                <div>
                  <h3 style={{ margin: 0 }}>
                    {kind === "INBOUND" ? "Chi tiết Phiếu nhập hàng" : "Chi tiết Phiếu xuất hàng"} —{" "}
                    <span style={{ fontFamily: "monospace", color: "var(--navy)" }}>{doc.document_no}</span>
                  </h3>
                  <div style={{ marginTop: 4, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <span className={`badge ${badge.cls}`}>{badge.label}</span>
                    <span style={{ fontSize: 12, color: "#4B5563" }}>
                      Ngày chứng từ: <strong className="tabular">{doc.doc_date}</strong> · Phiên bản: <code>v{doc.version}</code>
                    </span>
                  </div>
                </div>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => setDetailDoc(null)}>
                  Đóng
                </button>
              </div>

              <div
                style={{
                  background: "#F8FAFC",
                  border: "1px solid var(--border)",
                  borderRadius: 10,
                  padding: 12,
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
                  gap: 8,
                  fontSize: 12.5,
                }}
              >
                {kind === "INBOUND" ? (
                  <>
                    <div><strong>Loại nhập:</strong> {doc.is_leftover_return ? "Vải dư nhập lại" : "Nhập NCC"}</div>
                    <div><strong>Nhà cung cấp:</strong> {doc.supplier_name ?? doc.supplier_code ?? "—"}</div>
                  </>
                ) : (
                  <>
                    <div>
                      <strong>Lý do xuất:</strong>{" "}
                      {(() => {
                        const rb = formatOutboundReasonBadge(doc.outbound_reason, doc.is_disposal);
                        return <span className={`badge ${rb.cls}`}>{rb.label}</span>;
                      })()}
                    </div>
                    <div><strong>Người nhận:</strong> {doc.receiver_name ?? "—"}</div>
                    <div>
                      <strong>Đơn tham chiếu:</strong>{" "}
                      {(doc.source_order_code ?? doc.ref_order_code) ? (
                        <button
                          type="button"
                          className="code-link"
                          style={{ fontFamily: "monospace" }}
                          onClick={() => openOrderFromCode((doc.source_order_code ?? doc.ref_order_code)!)}
                        >
                          {doc.source_order_code ?? doc.ref_order_code} ↗
                        </button>
                      ) : (
                        "—"
                      )}
                    </div>
                  </>
                )}
                <div><strong>Người tạo:</strong> {doc.created_by_name || "—"}</div>
                {doc.confirmed_by_name && (
                  <div><strong>Người xác nhận:</strong> {doc.confirmed_by_name}</div>
                )}
                <div style={{ gridColumn: "1 / -1" }}><strong>Ghi chú:</strong> {doc.note || "—"}</div>
              </div>

              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Mã SP</th>
                      <th>Tên sản phẩm</th>
                      <th className="num">Số lượng</th>
                      <th>ĐVT</th>
                      {canSeeCost && <th className="num">Đơn giá</th>}
                      {canSeeCost && <th className="num">Thành tiền</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {doc.items.map((it) => (
                      <tr key={it.id}>
                        <td style={{ fontFamily: "monospace", fontWeight: 700 }}>{it.sku_code}</td>
                        <td>{it.product_name}</td>
                        <td className="num tabular" style={{ fontWeight: 700 }}>{it.qty}</td>
                        <td>{it.unit}</td>
                        {canSeeCost && (
                          <td className="num tabular">
                            {typeof it.unit_cost === "number" ? fmtMoney(it.unit_cost, lang) : "—"}
                          </td>
                        )}
                        {canSeeCost && (
                          <td className="num tabular" style={{ fontWeight: 700 }}>
                            {typeof it.unit_cost === "number" ? fmtMoney(it.qty * it.unit_cost, lang) : "—"}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {isConfirmed && (
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: 10,
                    background: within1Month ? "#fffbeb" : "#fff1f2",
                    border: `1px solid ${within1Month ? "#fcd34d" : "#fecdd3"}`,
                    color: within1Month ? "#92400e" : "#be123c",
                    fontSize: 12.5,
                  }}
                >
                  {within1Month
                    ? "Phiếu đã xác nhận (CONFIRMED) không thể sửa/xóa trực tiếp. Trong hạn <= 1 tháng, bạn có thể gửi yêu cầu sửa/hủy hồi tố để phê duyệt và ghi audit log."
                    : "Chứng từ đã xác nhận quá 1 tháng — bị khóa cứng sửa/hủy hồi tố theo chính sách kế toán kho."}
                </div>
              )}
              {isCancelled && (
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: 10,
                    background: "#F8FAFC",
                    border: "1px solid var(--border)",
                    color: "#4B5563",
                    fontSize: 12.5,
                  }}
                >
                  Chứng từ đã hủy (CANCELLED) chỉ được phép xem chi tiết để bảo toàn dấu vết kiểm toán.
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
                {canEditOrDelete && (
                  <>
                    <button
                      type="button"
                      className="btn btn-outline"
                      onClick={() => openDocEditModal(kind, doc)}
                    >
                      Sửa phiếu
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger-outline"
                      onClick={() => void handleDeleteDoc(kind, doc)}
                    >
                      Xóa phiếu
                    </button>
                  </>
                )}
                {isConfirmed && within1Month && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => openRetroactiveForDoc(kind, doc)}
                  >
                    Gửi yêu cầu sửa/hủy hồi tố (≤ 1 tháng)
                  </button>
                )}
                <button type="button" className="btn btn-outline" onClick={() => setDetailDoc(null)}>
                  Đóng
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* FR-GRN & FR-GIN EDIT MODAL (DRAFT/NEW or PENDING with *_cancel_approve) */}
      {editingDoc && (
        <div className="modal-backdrop">
          <div className="modal-box" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <h3 style={{ margin: 0 }}>
              Chỉnh sửa {editingDoc.kind === "INBOUND" ? "Phiếu nhập" : "Phiếu xuất"} — {editingDoc.doc.document_no}
            </h3>
            <div className="filter-grid">
              <div>
                <label style={{ fontSize: 11.5 }}>Ngày chứng từ</label>
                <input
                  type="date"
                  className="input"
                  value={editingDoc.doc_date}
                  onChange={(e) => setEditingDoc((d) => (d ? { ...d, doc_date: e.target.value } : d))}
                />
              </div>
              {editingDoc.kind === "OUTBOUND" && (
                <>
                  <div>
                    <label style={{ fontSize: 11.5 }}>Người nhận</label>
                    <input
                      className="input"
                      value={editingDoc.receiver_name}
                      onChange={(e) => setEditingDoc((d) => (d ? { ...d, receiver_name: e.target.value } : d))}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 11.5 }}>Đơn tham chiếu</label>
                    <input
                      className="input"
                      value={editingDoc.ref_order_code}
                      onChange={(e) => setEditingDoc((d) => (d ? { ...d, ref_order_code: e.target.value } : d))}
                    />
                  </div>
                </>
              )}
              <div>
                <label style={{ fontSize: 11.5 }}>Số lượng dòng chính</label>
                <input
                  type="number"
                  step="0.01"
                  className="input"
                  value={editingDoc.qty}
                  onChange={(e) => setEditingDoc((d) => (d ? { ...d, qty: e.target.value } : d))}
                />
              </div>
              {editingDoc.kind === "INBOUND" && canSeeCost && (
                <div>
                  <label style={{ fontSize: 11.5 }}>Đơn giá nhập</label>
                  <input
                    type="number"
                    className="input"
                    value={editingDoc.unit_cost}
                    onChange={(e) => setEditingDoc((d) => (d ? { ...d, unit_cost: e.target.value } : d))}
                  />
                </div>
              )}
              <div style={{ gridColumn: "1 / -1" }}>
                <label style={{ fontSize: 11.5 }}>Ghi chú</label>
                <input
                  className="input"
                  value={editingDoc.note}
                  onChange={(e) => setEditingDoc((d) => (d ? { ...d, note: e.target.value } : d))}
                />
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn btn-outline" onClick={() => setEditingDoc(null)}>
                Hủy
              </button>
              <button type="button" className="btn btn-primary" onClick={() => void handleSaveDocEdit()}>
                Lưu thay đổi
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CREATE INBOUND MODAL */}
      {showInboundModal && (
        <div className="modal-backdrop">
          <div className="modal-box" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <h3 style={{ margin: 0 }}>Tạo phiếu nhập kho</h3>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 600 }}>
              <input type="checkbox" checked={inboundForm.is_leftover_return} onChange={(e) => setInboundForm((f) => ({ ...f, is_leftover_return: e.target.checked }))} />
              Vải dư nhập lại kho (tự động lấy giá vốn mặc định của SKU)
            </label>
            <div className="filter-grid">
              <div><label style={{ fontSize: 11.5 }}>Ngày nhập</label><input type="date" className="input" value={inboundForm.doc_date} onChange={(e) => setInboundForm((f) => ({ ...f, doc_date: e.target.value }))} /></div>
              <div>
                <label style={{ fontSize: 11.5 }}>Sản phẩm</label>
                <select className="select" value={inboundForm.product_id} onChange={(e) => setInboundForm((f) => ({ ...f, product_id: e.target.value }))}>
                  {products.map((p) => <option key={p.id} value={p.id}>{p.sku_code} — {p.name}</option>)}
                </select>
              </div>
              <div><label style={{ fontSize: 11.5 }}>SL nhập (100% chứng từ)</label><input type="number" step="0.01" className="input" value={inboundForm.qty} onChange={(e) => setInboundForm((f) => ({ ...f, qty: Number(e.target.value) }))} /></div>
              {!inboundForm.is_leftover_return && (
                <div><label style={{ fontSize: 11.5 }}>Đơn giá nhập</label><input type="number" className="input" value={inboundForm.unit_cost} onChange={(e) => setInboundForm((f) => ({ ...f, unit_cost: Number(e.target.value) }))} /></div>
              )}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button className="btn btn-outline" onClick={() => setShowInboundModal(false)}>Hủy</button>
              <button className="btn btn-primary" onClick={handleCreateInbound}>Lưu phiếu nhập</button>
            </div>
          </div>
        </div>
      )}

      {/* CREATE OUTBOUND MODAL */}
      {showOutboundModal && (
        <div className="modal-backdrop">
          <div className="modal-box" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <h3 style={{ margin: 0 }}>Tạo phiếu xuất kho</h3>
            <div className="filter-grid">
              <div><label style={{ fontSize: 11.5 }}>Ngày xuất</label><input type="date" className="input" value={outboundForm.doc_date} onChange={(e) => setOutboundForm((f) => ({ ...f, doc_date: e.target.value }))} /></div>
              <div><label style={{ fontSize: 11.5 }}>Lý do xuất</label><select className="select" value={outboundForm.outbound_reason} onChange={(e) => setOutboundForm((f) => ({ ...f, outbound_reason: e.target.value as "SALE" | "SAMPLE" | "PRODUCTION" | "RETURN_SUPPLIER" | "DISPOSAL" }))}><option value="SALE">Bán hàng</option><option value="SAMPLE">Cắt mẫu</option><option value="PRODUCTION">Xuất may rèm</option><option value="RETURN_SUPPLIER">Trả NCC</option><option value="DISPOSAL">Xuất hủy</option></select></div>
              <div><label style={{ fontSize: 11.5 }}>Người nhận</label><input className="input" value={outboundForm.receiver_name} onChange={(e) => setOutboundForm((f) => ({ ...f, receiver_name: e.target.value }))} /></div>
              <div><label style={{ fontSize: 11.5 }}>Đơn tham chiếu</label><input className="input" value={outboundForm.ref_order_code} onChange={(e) => setOutboundForm((f) => ({ ...f, ref_order_code: e.target.value }))} /></div>
              <div>
                <label style={{ fontSize: 11.5 }}>Sản phẩm</label>
                <select className="select" value={outboundForm.product_id} onChange={(e) => setOutboundForm((f) => ({ ...f, product_id: e.target.value }))}>
                  {products.map((p) => <option key={p.id} value={p.id}>{p.sku_code} — {p.name} (Tồn: {p.on_hand_qty})</option>)}
                </select>
              </div>
              <div><label style={{ fontSize: 11.5 }}>SL xuất</label><input type="number" step="0.01" className="input" value={outboundForm.qty} onChange={(e) => setOutboundForm((f) => ({ ...f, qty: Number(e.target.value) }))} /></div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button className="btn btn-outline" onClick={() => setShowOutboundModal(false)}>Hủy</button>
              <button className="btn btn-primary" onClick={handleCreateOutbound}>Lưu phiếu xuất</button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIRM OUTBOUND MODAL WITH PER-LINE OPT-IN "KHU CHỜ HỦY" (ONLY FOR supports_odd_lot_disposal = TRUE) */}
      {confirmOutboundTarget && (
        <div className="modal-backdrop">
          <div className="modal-box" style={{ maxWidth: 680, display: "flex", flexDirection: "column", gap: 14 }}>
            <div>
              <h3 style={{ margin: 0, color: "#111827" }}>
                Xác nhận xuất kho — {confirmOutboundTarget.document_no}
              </h3>
              <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "#4B5563" }}>
                Mặc định phiếu xuất trừ tồn bình thường. Chỉ tick chọn nếu dòng vải cắt mét phát sinh khúc dư cần đưa vào <strong>Khu chờ hủy</strong> (<code>damaged_qty</code>).
              </p>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {confirmOutboundTarget.items.map((item) => {
                const eligible = isOutboundItemHoldEligible(item);
                const draft = confirmHoldDrafts[item.id];
                return (
                  <div
                    key={item.id}
                    style={{
                      border: "1px solid #e5e7eb",
                      borderRadius: 10,
                      padding: 12,
                      background: draft?.enabled ? "#FEFCE8" : "#F9FAFB",
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <div>
                        <strong style={{ fontFamily: "monospace", color: "#1B498E" }}>{item.sku_code}</strong>{" "}
                        <span style={{ fontWeight: 600 }}>{item.product_name}</span>
                      </div>
                      <span className="badge badge-sky tabular">Xuất: {item.qty} {item.unit}</span>
                    </div>

                    {eligible && draft && (
                      <>
                        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 600, cursor: "pointer", color: "#7A1C24" }}>
                          <input
                            type="checkbox"
                            checked={draft.enabled}
                            onChange={(e) =>
                              setConfirmHoldDrafts((prev) => ({
                                ...prev,
                                [item.id]: { ...draft, enabled: e.target.checked },
                              }))
                            }
                          />
                          Có khúc dư đưa vào khu chờ hủy
                        </label>

                        {draft.enabled && (
                          <div className="filter-grid" style={{ background: "#fff", padding: 10, borderRadius: 8, border: "1px solid #fde047" }}>
                            <div>
                              <label style={{ fontSize: 11.5, color: "#4B5563" }}>Số mét đo thực tế (&gt; 0)</label>
                              <input
                                type="number"
                                step="0.01"
                                min="0.01"
                                className="input"
                                value={draft.qty}
                                onChange={(e) =>
                                  setConfirmHoldDrafts((prev) => ({
                                    ...prev,
                                    [item.id]: { ...draft, qty: e.target.value },
                                  }))
                                }
                                placeholder="VD: 0.75"
                              />
                            </div>
                            <div>
                              <label style={{ fontSize: 11.5, color: "#4B5563" }}>Mã tem / nhãn (gợi ý HUY-YYMMDD-STT)</label>
                              <input
                                className="input"
                                value={draft.label_code}
                                onChange={(e) =>
                                  setConfirmHoldDrafts((prev) => ({
                                    ...prev,
                                    [item.id]: { ...draft, label_code: e.target.value },
                                  }))
                                }
                              />
                            </div>
                            <div>
                              <label style={{ fontSize: 11.5, color: "#4B5563" }}>Lý do đưa vào chờ hủy</label>
                              <select
                                className="select"
                                value={draft.reason}
                                onChange={(e) =>
                                  setConfirmHoldDrafts((prev) => ({
                                    ...prev,
                                    [item.id]: { ...draft, reason: e.target.value as DisposalHoldReason },
                                  }))
                                }
                              >
                                {DISPOSAL_HOLD_REASONS.map((r) => (
                                  <option key={r.key} value={r.key}>{r.label}</option>
                                ))}
                              </select>
                            </div>
                            <div>
                              <label style={{ fontSize: 11.5, color: "#4B5563" }}>Link ảnh minh chứng (tùy chọn)</label>
                              <input
                                className="input"
                                value={draft.photo_url}
                                onChange={(e) =>
                                  setConfirmHoldDrafts((prev) => ({
                                    ...prev,
                                    [item.id]: { ...draft, photo_url: e.target.value },
                                  }))
                                }
                                placeholder="https://... (tùy chọn)"
                              />
                            </div>
                            <div style={{ gridColumn: "1 / -1" }}>
                              <label style={{ fontSize: 11.5, color: "#4B5563" }}>Ghi chú khúc dư (tùy chọn)</label>
                              <input
                                className="input"
                                value={draft.note}
                                onChange={(e) =>
                                  setConfirmHoldDrafts((prev) => ({
                                    ...prev,
                                    [item.id]: { ...draft, note: e.target.value },
                                  }))
                                }
                                placeholder="VD: Khúc đầu cây sau khi cắt đơn khách"
                              />
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button className="btn btn-outline" onClick={() => setConfirmOutboundTarget(null)}>Hủy</button>
              <button className="btn btn-primary" onClick={() => void submitConfirmOutboundModal()}>
                Xác nhận xuất kho
              </button>
            </div>
          </div>
        </div>
      )}

      {/* REFUND MODAL */}
      {refundTarget && (
        <div className="modal-backdrop">
          <div className="modal-box" style={{ maxWidth: 460, display: "flex", flexDirection: "column", gap: 12 }}>
            <h3 style={{ margin: 0 }}>Xác nhận hoàn tiền — {refundTarget.order_no}</h3>
            <div><label style={{ fontSize: 11.5 }}>Số tiền hoàn</label><input type="number" className="input" value={refundForm.amount} onChange={(e) => setRefundForm((f) => ({ ...f, amount: Number(e.target.value) }))} /></div>
            <div><label style={{ fontSize: 11.5 }}>Hình thức</label><select className="select" value={refundForm.method} onChange={(e) => setRefundForm((f) => ({ ...f, method: e.target.value as "BANK_TRANSFER" | "CASH" }))}><option value="BANK_TRANSFER">Chuyển khoản ngân hàng</option><option value="CASH">Tiền mặt</option></select></div>
            <div><label style={{ fontSize: 11.5 }}>Mã giao dịch ngân hàng</label><input className="input" value={refundForm.transaction_ref} onChange={(e) => setRefundForm((f) => ({ ...f, transaction_ref: e.target.value }))} /></div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button className="btn btn-outline" onClick={() => setRefundTarget(null)}>Hủy</button>
              <button className="btn btn-primary" onClick={handleConfirmRefund}>Xác nhận hoàn tiền</button>
            </div>
          </div>
        </div>
      )}

      {/* ADD USER MODAL */}
      {showUserModal && (
        <div className="modal-backdrop">
          <div className="modal-box" style={{ maxWidth: 460, display: "flex", flexDirection: "column", gap: 12 }}>
            <h3 style={{ margin: 0 }}>Thêm nhân sự mới</h3>
            <div><label style={{ fontSize: 11.5 }}>Họ tên</label><input className="input" value={userForm.full_name} onChange={(e) => setUserForm((f) => ({ ...f, full_name: e.target.value }))} /></div>
            <div><label style={{ fontSize: 11.5 }}>SĐT / Email đăng nhập</label><input className="input" value={userForm.account_identifier} onChange={(e) => setUserForm((f) => ({ ...f, account_identifier: e.target.value }))} /></div>
            <div><label style={{ fontSize: 11.5 }}>Vai trò</label><select className="select" value={userForm.role} onChange={(e) => setUserForm((f) => ({ ...f, role: e.target.value as RoleKey }))}>{ROLE_OPTIONS.map((r) => <option key={r.key} value={r.key}>{r.vi}</option>)}</select></div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button className="btn btn-outline" onClick={() => setShowUserModal(false)}>Hủy</button>
              <button className="btn btn-primary" onClick={async () => {
                try {
                  await apiFetch("/api/inventory/users", { method: "POST", body: JSON.stringify(userForm) });
                  setShowUserModal(false);
                  setUserForm({ full_name: "", account_identifier: "", role: "SALES" });
                  showToast("Đã thêm nhân sự mới.");
                  await refreshData();
                } catch (err) {
                  showToast(err instanceof Error ? err.message : "Lỗi thêm nhân sự");
                }
              }}>Lưu nhân sự</button>
            </div>
          </div>
        </div>
      )}

      {/* SLIP / PROVISIONAL SLIP PRINT & ZALO EXPORT MODAL */}
      {slipPreview && (
        <div className="modal-backdrop">
          <div className="modal-box" style={{ maxWidth: 860, background: "#f1f5f9", display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 10, background: "#fff", padding: 12, borderRadius: 12 }}>
              <div>
                <div style={{ fontWeight: 700 }}>{slipPreview.kind === "PROVISIONAL" ? "Phiếu Tạm Tính — Kho Xưởng Bình An" : `Xem trước ${slipPreview.kind === "INBOUND" ? "Phiếu Nhập" : "Phiếu Xuất"} — Kho Xưởng Bình An`}</div>
                <div style={{ fontSize: 12, fontFamily: "monospace", color: "#1d4ed8" }}>{slipPreview.fileBase}.png | {slipPreview.fileBase}.pdf</div>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button className="btn btn-dark btn-sm" onClick={() => window.print()}>In / Lưu PDF</button>
                <button className="btn btn-blue btn-sm" onClick={downloadSlipZaloPng}>Tải ảnh Zalo (PNG)</button>
                <button className="btn btn-outline btn-sm" onClick={() => setSlipPreview(null)}>Đóng</button>
              </div>
            </div>

            <div id="printableSlip" className="slip-paper">
              {slipPreview.kind === "PROVISIONAL" ? (
                <>
                  <div style={{ textAlign: "center", borderBottom: "2px solid #7A1C24", paddingBottom: 10, marginBottom: 12 }}>
                    <img src="/logo-binhan.png" alt="Kho Xưởng Bình An" style={{ width: 48, height: 48, objectFit: "contain", margin: "0 auto 6px", display: "block" }} />
                    <div style={{ fontWeight: 800, fontSize: 15, color: "#7A1C24" }}>KHO XƯỞNG BÌNH AN — CÔNG TY TNHH SX KD XNK BÌNH AN</div>
                    <div style={{ fontSize: 12, color: "#4B5563" }}>199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM • Hotline: 0913.118.135 - 0912.581.838 - 0916.249.696</div>
                    <div style={{ fontSize: 22, fontWeight: 800, marginTop: 6, color: "#111827" }}>PHIẾU TẠM TÍNH</div>
                    <div style={{ fontSize: 13 }}>Ngày {slipPreview.order.order_date} • Số: {slipPreview.order.order_no}</div>
                  </div>
                  <div style={{ fontSize: 13.5, lineHeight: 1.6 }}>
                    <div><strong>Khách hàng:</strong> {slipPreview.order.customer_name} — <strong>ĐT:</strong> {slipPreview.order.customer_phone}</div>
                    <div><strong>Địa chỉ:</strong> {slipPreview.order.delivery_address}</div>
                    <div><strong>Nhân viên phụ trách:</strong> {slipPreview.order.salesperson_name}</div>
                    <div><strong>Thanh toán theo TK:</strong> {slipPreview.order.bank_account_info}</div>
                  </div>
                  <table className="slip-table">
                    <thead>
                      <tr>
                        <th>Mã hàng</th><th>Tên hàng</th><th>ĐVT</th><th>Quy cách</th><th style={{ textAlign: "right" }}>Số bộ</th><th style={{ textAlign: "right" }}>SL</th><th style={{ textAlign: "right" }}>Đơn giá</th><th style={{ textAlign: "right" }}>Thành tiền</th>
                      </tr>
                    </thead>
                    <tbody>
                      {slipPreview.order.items.map((it) => (
                        <tr key={it.id}>
                          <td style={{ fontWeight: 700 }}>{it.sku_code}</td>
                          <td>{it.product_name}</td>
                          <td>{it.unit}</td>
                          <td>{it.pack_spec}</td>
                          <td style={{ textAlign: "right" }}>{it.sets_qty}</td>
                          <td style={{ textAlign: "right", fontWeight: 700 }}>{it.qty}</td>
                          <td style={{ textAlign: "right" }}>{it.unit_price.toLocaleString("vi-VN")}</td>
                          <td style={{ textAlign: "right", fontWeight: 700 }}>{it.total_price.toLocaleString("vi-VN")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div style={{ display: "flex", justifyContent: "space-between", marginTop: 12, fontSize: 14 }}>
                    <span>CK: <strong>{slipPreview.order.discount_pct.toFixed(2)}%</strong> • GTGT: <strong>{slipPreview.order.vat_pct.toFixed(2)}%</strong></span>
                    <span style={{ fontSize: 16, fontWeight: 800 }}>Tổng cộng: {fmtMoney(slipPreview.order.total_amount, "vi")}</span>
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", textAlign: "center", marginTop: 28, fontWeight: 600 }}>
                    <div>Người giao hàng<div style={{ fontWeight: 400, fontSize: 12, color: "#64748b" }}>(Ký, họ tên)</div></div>
                    <div>Người nhận hàng<div style={{ fontWeight: 400, fontSize: 12, color: "#64748b" }}>(Ký, họ tên)</div></div>
                    <div>Kế toán<div style={{ fontWeight: 400, fontSize: 12, color: "#64748b" }}>(Ký, họ tên)</div></div>
                  </div>
                </>
              ) : (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "2px solid #7A1C24", paddingBottom: 10 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                      <img src="/logo-binhan.png" alt="Kho Xưởng Bình An" style={{ width: 44, height: 44, objectFit: "contain" }} />
                      <div>
                        <div style={{ fontSize: 19, fontWeight: 800, color: "#7A1C24" }}>{slipPreview.kind === "INBOUND" ? "PHIẾU NHẬP KHO" : slipPreview.doc.is_disposal ? "PHIẾU XUẤT HỦY VẢI LẺ" : "PHIẾU XUẤT KHO"} — KHO XƯỞNG BÌNH AN</div>
                        <div>Số phiếu: {slipPreview.doc.document_no} • Ngày: {slipPreview.doc.doc_date}</div>
                      </div>
                    </div>
                    <div style={{ fontWeight: 800 }}>{slipPreview.doc.doc_status}</div>
                  </div>
                  <table className="slip-table">
                    <thead><tr><th>Mã SP</th><th>Tên & Màu</th><th>Quy cách</th><th style={{ textAlign: "right" }}>SL</th><th>ĐVT</th></tr></thead>
                    <tbody>
                      {slipPreview.doc.items.map((it) => (
                        <tr key={it.id}>
                          <td style={{ fontWeight: 700 }}>{it.sku_code}</td>
                          <td>{it.product_name} ({it.color_name})</td>
                          <td>{it.pack_spec}</td>
                          <td style={{ textAlign: "right", fontWeight: 800 }}>{it.qty}</td>
                          <td>{it.unit}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
