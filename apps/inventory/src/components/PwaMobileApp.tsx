"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { PwaInstallPrompt } from "./PwaInstallPrompt";
import { ToastMessageBox, useToastQueue } from "./ToastMessageBox";
import type {
  DisposalHoldInput,
  DisposalHoldReason,
  InventoryDocumentRecord,
  OrderRecord,
  PublicProduct,
  RoleKey,
  StaffUser,
} from "@connector-platform/inventory";

interface PwaHoldDraft {
  enabled: boolean;
  qty: string;
  label_code: string;
  reason: DisposalHoldReason;
  photo_url: string;
}

function suggestPwaHoldLabel(seq: number): string {
  const d = new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `HUY-${yy}${mm}${dd}-${String(seq).padStart(3, "0")}`;
}

type PwaRole = "OWNER" | "WAREHOUSE_MANAGER" | "SALES";
type TabId = "home" | "orders" | "slips" | "nxt" | "lookup";

function mapRoleToPwa(r: RoleKey): PwaRole {
  if (r === "OWNER" || r === "ADMIN") return "OWNER";
  if (r === "WAREHOUSE_MANAGER" || r === "WAREHOUSE_STAFF") return "WAREHOUSE_MANAGER";
  return "SALES";
}

function fmtMoney(v: number): string {
  return v.toLocaleString("vi-VN") + " đ";
}

function getVietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function PwaMobileApp({
  initialAuthUser,
}: {
  initialAuthUser?: StaffUser | null;
} = {}) {
  const hasInitialSsrAuth = Boolean(initialAuthUser);
  const [role, setRole] = useState<PwaRole>(
    initialAuthUser?.status === "ACTIVE" && initialAuthUser.role
      ? mapRoleToPwa(initialAuthUser.role)
      : "OWNER",
  );
  const [tab, setTab] = useState<TabId>("home");
  const [skuSearch, setSkuSearch] = useState("");
  const [debouncedSku, setDebouncedSku] = useState("");
  const [ownerOrderFilter, setOwnerOrderFilter] = useState<"TODAY" | "NEW" | "UNDELIVERED" | "UNPAID">("TODAY");
  const [ownerSlipFilter, setOwnerSlipFilter] = useState<"ALL" | "IN" | "OUT">("ALL");
  const [whOrderFilter, setWhOrderFilter] = useState<"NO_SLIP" | "NOT_DELIVERED">("NO_SLIP");
  const [whSlipFilter, setWhSlipFilter] = useState<"OUT" | "IN">("OUT");
  const [saleOrderFilter, setSaleOrderFilter] = useState<"NO_SLIP" | "UNDELIVERED" | "UNPAID">("NO_SLIP");

  const [products, setProducts] = useState<PublicProduct[]>([]);
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [inbound, setInbound] = useState<InventoryDocumentRecord[]>([]);
  const [outbound, setOutbound] = useState<InventoryDocumentRecord[]>([]);
  const [holdDrafts, setHoldDrafts] = useState<Record<string, PwaHoldDraft>>({});
  const { toasts, pushToast: showToast, dismissToast } = useToastQueue();

  const [authChecked, setAuthChecked] = useState<boolean>(hasInitialSsrAuth);
  const [authUser, setAuthUser] = useState<StaffUser | null>(initialAuthUser ?? null);

  const today = useMemo(() => getVietnamTodayIso(), []);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSku(skuSearch), 250);
    return () => clearTimeout(t);
  }, [skuSearch]);

  const loadAuthSession = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/me", { cache: "no-store" });
      const json = (await res.json()) as { data?: { authenticated: boolean; user: StaffUser | null } };
      const user = json.data?.authenticated ? json.data.user : null;
      setAuthUser(user);
      if (user?.status === "ACTIVE" && user.role) {
        setRole(mapRoleToPwa(user.role));
      }
    } catch {
      setAuthUser(null);
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    if (!hasInitialSsrAuth) {
      void loadAuthSession();
    }
  }, [hasInitialSsrAuth, loadAuthSession]);

  const handleLogout = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      window.location.assign("/login?next=/pwa");
    }
  };

  const apiRole: RoleKey = authUser?.status === "ACTIVE" && authUser.role ? authUser.role : role;
  const buildHeaders = useCallback((): Record<string, string> => {
    const h: Record<string, string> = {
      "x-inventory-role": apiRole,
      "content-type": "application/json",
    };
    if (!authUser) {
      h["x-inventory-preview-mode"] = "1";
    }
    return h;
  }, [apiRole, authUser]);

  const loadData = useCallback(async () => {
    if (!authChecked) return;
    if (authUser && authUser.status !== "ACTIVE") return;
    try {
      const headers = buildHeaders();
      const [prodRes, ordRes, inRes, outRes] = await Promise.all([
        fetch("/api/inventory/products", { headers }).then((r) => r.json()),
        fetch("/api/inventory/orders", { headers }).then((r) => r.json()),
        role !== "SALES"
          ? fetch("/api/inventory/inbound?include_items=true", { headers }).then((r) => r.json())
          : Promise.resolve({ data: [] }),
        role !== "SALES"
          ? fetch("/api/inventory/outbound?include_items=true", { headers }).then((r) => r.json())
          : Promise.resolve({ data: [] }),
      ]);
      setProducts((prodRes.data ?? []) as PublicProduct[]);
      setOrders((ordRes.data ?? []) as OrderRecord[]);
      setInbound((inRes.data ?? []) as InventoryDocumentRecord[]);
      setOutbound((outRes.data ?? []) as InventoryDocumentRecord[]);
    } catch {
      showToast("Không thể tải dữ liệu PWA.", "error");
    }
  }, [authChecked, authUser, buildHeaders, role, showToast]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const allSlips = useMemo(() => {
    const merged = [
      ...outbound.map((d) => ({ kind: "OUT" as const, doc: d })),
      ...inbound.map((d) => ({ kind: "IN" as const, doc: d })),
    ];
    // Always pin unconfirmed slips to the top (TC-PWA-01)
    return merged.sort(
      (a, b) => Number(a.doc.doc_status === "CONFIRMED") - Number(b.doc.doc_status === "CONFIRMED"),
    );
  }, [inbound, outbound]);

  const filteredProducts = useMemo(() => {
    const q = debouncedSku.trim().toLowerCase();
    if (!q) return products;
    return products.filter(
      (p) =>
        p.sku_code.toLowerCase().includes(q) ||
        p.name.toLowerCase().includes(q) ||
        p.color_name.toLowerCase().includes(q),
    );
  }, [debouncedSku, products]);

  const isPwaItemHoldEligible = (item: InventoryDocumentRecord["items"][number]): boolean => {
    if (typeof item.supports_odd_lot_disposal === "boolean") return item.supports_odd_lot_disposal;
    const prod = products.find((p) => p.id === item.product_id);
    return Boolean(prod?.supports_odd_lot_disposal);
  };

  const getPwaHoldDraft = (itemId: string, seqHint: number): PwaHoldDraft =>
    holdDrafts[itemId] ?? {
      enabled: false,
      qty: "",
      label_code: suggestPwaHoldLabel(seqHint),
      reason: "SHORT_END_LT_1M",
      photo_url: "",
    };

  const confirmSlip = async (kind: "IN" | "OUT", doc: InventoryDocumentRecord) => {
    const endpoint = kind === "IN" ? `/api/inventory/inbound/${doc.id}/confirm` : `/api/inventory/outbound/${doc.id}/confirm`;
    const disposalHolds: DisposalHoldInput[] = [];
    if (kind === "OUT" && !doc.is_disposal && doc.outbound_reason !== "DISPOSAL") {
      for (const item of doc.items) {
        if (!isPwaItemHoldEligible(item)) continue;
        const draft = holdDrafts[item.id];
        if (!draft?.enabled) continue;
        const qtyNum = Number(draft.qty);
        if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
          showToast(`Nhập số mét đo thực tế (> 0) cho khúc dư ${item.sku_code}.`, "warning");
          return;
        }
        disposalHolds.push({
          product_id: item.product_id,
          qty: qtyNum,
          label_code: draft.label_code.trim() || undefined,
          reason: draft.reason,
          photo_url: draft.photo_url.trim() || null,
        });
      }
    }
    const res = await fetch(endpoint, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify(kind === "OUT" ? { disposal_holds: disposalHolds } : {}),
    });
    const json = await res.json();
    if (!res.ok) {
      showToast(json.error?.message ?? "Không thể xác nhận phiếu.", { errorCode: json.error?.code });
      return;
    }
    showToast(
      disposalHolds.length > 0
        ? `Đã xác nhận ${doc.document_no} & đưa ${disposalHolds.length} khúc dư vào khu chờ hủy.`
        : `Đã xác nhận phiếu ${doc.document_no}`,
      "success",
    );
    await loadData();
  };

  const createOutboundForOrder = async (order: OrderRecord) => {
    const firstItem = order.items[0];
    if (!firstItem) return;
    const res = await fetch("/api/inventory/outbound", {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify({
        outbound_reason: "SALE",
        ref_order_code: order.order_no,
        receiver_name: order.customer_name,
        items: [{ product_id: firstItem.product_id, qty: firstItem.qty, note: "Cắt hàng từ PWA" }],
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      showToast(json.error?.message ?? "Lỗi tạo phiếu xuất", { errorCode: json.error?.code });
      return;
    }
    showToast(`Đã tạo phiếu xuất ${json.data.document_no} cho ${order.order_no}`, "success");
    await loadData();
  };

  const renderSkuLookup = (title: string, showAvailableOnly = false) => (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="card" style={{ padding: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>{title}</div>
        <input
          className="input"
          value={skuSearch}
          onChange={(e) => setSkuSearch(e.target.value)}
          placeholder="Nhập mã SKU, tên vải hoặc màu..."
        />
      </div>
      {filteredProducts.map((p) => {
        const availableFloor =
          typeof p.sellable_qty === "number"
            ? p.sellable_qty
            : p.item_type === "FABRIC"
              ? Math.floor(Math.max(0, p.on_hand_qty - p.reserved_qty))
              : Math.max(0, +(p.on_hand_qty - p.reserved_qty).toFixed(2));
        const oddLot = p.odd_lot_qty ?? 0;
        return (
          <div key={p.id} className="card" style={{ padding: 12, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
              <div style={{ width: 38, height: 38, borderRadius: 10, background: p.color_hex, border: "1px solid #cbd5e1", flexShrink: 0 }} />
              <div style={{ minWidth: 0 }}>
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <span style={{ fontWeight: 800, color: "#1B498E", fontFamily: "monospace", fontSize: 12.5 }}>{p.sku_code}</span>
                  {p.width_cm && <span className="badge badge-sky">{p.width_cm}cm</span>}
                  {oddLot > 0 && <span className="badge badge-gold">Lẻ {oddLot}m</span>}
                </div>
                <div style={{ fontWeight: 600, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</div>
                <div style={{ fontSize: 11, color: "#4B5563" }}>{p.pack_spec} • Vị trí: {p.location_code ?? "DEFAULT"} • Tạm giữ: <strong className="tabular">{p.reserved_qty}</strong></div>
              </div>
            </div>
            <div style={{ textAlign: "right", flexShrink: 0 }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#4B5563", textTransform: "uppercase" }}>
                {showAvailableOnly ? "Khả dụng (FLOOR)" : "Tồn thực tế"}
              </div>
              <div className="tabular" style={{ fontSize: 20, fontWeight: 800, color: "#047857" }}>
                {showAvailableOnly ? availableFloor : p.on_hand_qty} <span style={{ fontSize: 12 }}>{p.unit}</span>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );

  const renderCompactXnt = () => (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="card" style={{ padding: 12 }}>
        <div style={{ fontWeight: 700 }}>XNT rút gọn</div>
        <div style={{ fontSize: 11.5, color: "#4B5563" }}>Mã SP • SL tồn thực tế • Tồn tạm giữ</div>
      </div>
      <div className="card-table">
        <table className="data-table">
          <thead>
            <tr>
              <th>Mã SP</th>
              <th className="num">Tồn thực</th>
              <th className="num" style={{ color: "#b45309" }}>Tạm giữ</th>
            </tr>
          </thead>
          <tbody>
            {products.map((p) => (
              <tr key={p.id}>
                <td>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span className="swatch" style={{ background: p.color_hex }} />
                    <span style={{ fontWeight: 700, fontFamily: "monospace", color: "#1B498E" }}>{p.sku_code}</span>
                  </div>
                </td>
                <td className="num" style={{ fontWeight: 700 }}>{p.on_hand_qty} {p.unit}</td>
                <td className="num" style={{ fontWeight: 800, color: "#b45309" }}>{p.reserved_qty} {p.unit}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );

  const renderSlips = (isOwner: boolean) => {
    const activeFilter = isOwner ? ownerSlipFilter : whSlipFilter;
    const list = allSlips.filter((s) => (activeFilter === "ALL" ? true : s.kind === activeFilter));
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", gap: 6, overflowX: "auto" }}>
          {isOwner && <button className={`chip ${activeFilter === "ALL" ? "active" : ""}`} onClick={() => setOwnerSlipFilter("ALL")}>Tất cả</button>}
          <button className={`chip ${activeFilter === "OUT" ? "active" : ""}`} onClick={() => (isOwner ? setOwnerSlipFilter("OUT") : setWhSlipFilter("OUT"))}>Phiếu xuất (Cắt hàng)</button>
          <button className={`chip ${activeFilter === "IN" ? "active" : ""}`} onClick={() => (isOwner ? setOwnerSlipFilter("IN") : setWhSlipFilter("IN"))}>Phiếu nhập</button>
        </div>
        {list.map(({ kind, doc }) => {
          const confirmed = doc.doc_status === "CONFIRMED";
          return (
            <div key={doc.id} className="card" style={{ padding: 12, borderColor: confirmed ? "#e2e8f0" : "#fcd34d" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <span className={`badge ${kind === "IN" ? "badge-emerald" : "badge-rose"}`}>{kind === "IN" ? "NHẬP" : "XUẤT"}</span>
                  <span style={{ fontWeight: 800, fontFamily: "monospace" }}>{doc.document_no}</span>
                </div>
                <span className={`badge ${confirmed ? "badge-emerald" : "badge-amber"}`}>{confirmed ? "Đã xác nhận" : "Chờ xác nhận"}</span>
              </div>
              <div style={{ fontSize: 12.5, fontWeight: 600, marginTop: 6 }}>
                {doc.items.map((i) => `${i.sku_code} • ${i.qty}${i.unit}`).join(", ")}
              </div>
              <div style={{ fontSize: 11.5, color: "#64748b", marginTop: 3 }}>
                {doc.ref_order_code ?? doc.supplier_code ?? "—"} • {doc.receiver_name ?? doc.supplier_name ?? "—"} • {doc.doc_date}
              </div>
              {!confirmed && kind === "OUT" && !doc.is_disposal && doc.outbound_reason !== "DISPOSAL" && (
                <>
                  {doc.items.filter(isPwaItemHoldEligible).map((item, idx) => {
                    const draft = getPwaHoldDraft(item.id, idx + 1);
                    return (
                      <div key={item.id} style={{ marginTop: 8, padding: 8, borderRadius: 8, background: draft.enabled ? "#FEFCE8" : "#F9FAFB", border: "1px solid #e5e7eb" }}>
                        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, color: "#7A1C24" }}>
                          <input
                            type="checkbox"
                            checked={draft.enabled}
                            onChange={(e) =>
                              setHoldDrafts((prev) => ({
                                ...prev,
                                [item.id]: { ...draft, enabled: e.target.checked },
                              }))
                            }
                          />
                          Có khúc dư đưa vào khu chờ hủy ({item.sku_code})
                        </label>
                        {draft.enabled && (
                          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, marginTop: 8 }}>
                            <input
                              type="number"
                              step="0.01"
                              min="0.01"
                              className="input"
                              placeholder="Số mét (> 0)"
                              value={draft.qty}
                              onChange={(e) =>
                                setHoldDrafts((prev) => ({
                                  ...prev,
                                  [item.id]: { ...draft, qty: e.target.value },
                                }))
                              }
                            />
                            <input
                              className="input"
                              placeholder="Mã tem HUY-..."
                              value={draft.label_code}
                              onChange={(e) =>
                                setHoldDrafts((prev) => ({
                                  ...prev,
                                  [item.id]: { ...draft, label_code: e.target.value },
                                }))
                              }
                            />
                            <select
                              className="select"
                              style={{ gridColumn: "1 / -1" }}
                              value={draft.reason}
                              onChange={(e) =>
                                setHoldDrafts((prev) => ({
                                  ...prev,
                                  [item.id]: { ...draft, reason: e.target.value as DisposalHoldReason },
                                }))
                              }
                            >
                              <option value="SHORT_END_LT_1M">Khúc đầu/cuối &lt; 1m (SHORT_END_LT_1M)</option>
                              <option value="ODD_CUT_1_3M">Khúc lẻ 1–3m (ODD_CUT_1_3M)</option>
                              <option value="DEFECT">Lỗi vải / bẩn / rách (DEFECT)</option>
                              <option value="OTHER">Lý do khác (OTHER)</option>
                            </select>
                            <input
                              className="input"
                              style={{ gridColumn: "1 / -1" }}
                              placeholder="Link ảnh (tùy chọn)"
                              value={draft.photo_url}
                              onChange={(e) =>
                                setHoldDrafts((prev) => ({
                                  ...prev,
                                  [item.id]: { ...draft, photo_url: e.target.value },
                                }))
                              }
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              )}
              {!confirmed && (
                <button className="btn btn-primary" style={{ width: "100%", marginTop: 8, minHeight: 44 }} onClick={() => confirmSlip(kind, doc)}>
                  {kind === "IN" ? "Xác nhận nhập kho" : "Xác nhận xuất kho / Cắt hàng"}
                </button>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const navItems: Array<{ id: TabId; icon: string; label: string }> =
    role === "OWNER"
      ? [
          { id: "home", icon: "🏠", label: "Tổng quan" },
          { id: "orders", icon: "📦", label: "Đơn hàng" },
          { id: "slips", icon: "📋", label: "Phiếu" },
          { id: "nxt", icon: "📊", label: "XNT" },
        ]
      : role === "WAREHOUSE_MANAGER"
        ? [
            { id: "home", icon: "🏠", label: "Cần làm" },
            { id: "orders", icon: "📦", label: "Đơn hàng" },
            { id: "nxt", icon: "📊", label: "XNT" },
            { id: "lookup", icon: "🔍", label: "Tra SKU" },
          ]
        : [
            { id: "home", icon: "🔍", label: "Tra cứu" },
            { id: "orders", icon: "📦", label: "Đơn hàng" },
          ];

  const subtitle =
    role === "OWNER"
      ? "Chủ doanh nghiệp — Giám sát & duyệt nhanh"
      : role === "WAREHOUSE_MANAGER"
        ? "Kho — Cắt hàng, xác nhận phiếu & tra SKU"
        : "Sale — Theo dõi đơn & tra tồn khả dụng";

  // Blocking gate for Gmail users awaiting Admin approval / rejected / suspended
  if (authChecked && authUser && authUser.status !== "ACTIVE") {
    return (
      <div className="pwa-outer">
        <div className="pwa-frame" style={{ justifyContent: "center", padding: 20 }}>
          <div className="card" style={{ padding: 20, textAlign: "center", display: "flex", flexDirection: "column", gap: 12 }}>
            <img src="/logo-binhan.png" alt="Kho Xưởng Bình An" style={{ width: 56, height: 56, objectFit: "contain", margin: "0 auto", display: "block" }} />
            <div style={{ fontSize: 12, fontWeight: 800, color: "#7A1C24" }}>KHO XƯỞNG BÌNH AN</div>
            <h2 style={{ margin: 0, fontSize: 18 }}>
              {authUser.status === "REJECTED"
                ? "Tài khoản bị từ chối"
                : authUser.status === "SUSPENDED"
                  ? "Tài khoản đang bị tạm khóa"
                  : "Tài khoản đang chờ Admin phê duyệt"}
            </h2>
            <p style={{ margin: 0, fontSize: 12.5, color: "#4B5563", lineHeight: 1.5 }}>
              Email <strong style={{ fontFamily: "monospace" }}>{authUser.email ?? authUser.account_identifier}</strong> hiện ở trạng thái{" "}
              <strong>{authUser.status}</strong> và chưa có quyền truy cập dữ liệu kho.
            </p>
            <button className="btn btn-primary" style={{ minHeight: 44 }} onClick={() => void loadAuthSession()}>
              Kiểm tra lại trạng thái
            </button>
            <button className="btn btn-danger-outline" style={{ minHeight: 42 }} onClick={() => void handleLogout()}>
              Đăng xuất Gmail
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="pwa-outer">
      <div className="pwa-frame">
        <header className="pwa-header">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <img
              src="/logo-binhan.png"
              alt="Kho Xưởng Bình An"
              style={{ width: 34, height: 34, objectFit: "contain", flexShrink: 0 }}
            />
            <div>
              <div style={{ fontWeight: 800, fontSize: 14 }}>Kho Xưởng Bình An</div>
              <div style={{ fontSize: 11, opacity: 0.9 }}>{authUser ? `${authUser.email ?? authUser.full_name} • ${authUser.role}` : subtitle}</div>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {authUser ? (
              <button
                onClick={() => void handleLogout()}
                style={{ background: "rgba(255,255,255,0.2)", color: "#fff", border: "1px solid rgba(255,255,255,0.3)", borderRadius: 8, padding: "4px 8px", fontSize: 11, fontWeight: 700, cursor: "pointer" }}
              >
                Thoát
              </button>
            ) : (
              <>
                <select
                  aria-label="Chọn vai trò PWA"
                  value={role}
                  onChange={(e) => {
                    setRole(e.target.value as PwaRole);
                    setTab("home");
                    setSkuSearch("");
                  }}
                  style={{ background: "rgba(255,255,255,0.18)", color: "#fff", border: "1px solid rgba(255,255,255,0.3)", borderRadius: 8, padding: "5px 8px", fontSize: 12, fontWeight: 700 }}
                >
                  <option value="OWNER" style={{ color: "#0f172a" }}>Chủ DN</option>
                  <option value="WAREHOUSE_MANAGER" style={{ color: "#0f172a" }}>Kho</option>
                  <option value="SALES" style={{ color: "#0f172a" }}>Sale</option>
                </select>
                <Link href="/login?next=/pwa" style={{ color: "#fff", fontSize: 11, textDecoration: "underline", fontWeight: 700 }}>Gmail</Link>
              </>
            )}
            <Link href="/" style={{ color: "#fff", fontSize: 11, textDecoration: "underline" }}>Web</Link>
          </div>
        </header>

        <main className="pwa-main">
          <PwaInstallPrompt variant="banner" />
          {/* OWNER */}
          {role === "OWNER" && tab === "home" && (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <button className="card" style={{ textAlign: "left", cursor: "pointer" }} onClick={() => { setOwnerOrderFilter("TODAY"); setTab("orders"); }}>
                  <div style={{ fontSize: 11.5, color: "#64748b" }}>Đơn hôm nay</div>
                  <div style={{ fontSize: 24, fontWeight: 800, color: "#1e3a8a" }}>{orders.filter((o) => o.order_date === today).length}</div>
                </button>
                <button className="card" style={{ textAlign: "left", cursor: "pointer" }} onClick={() => { setOwnerOrderFilter("NEW"); setTab("orders"); }}>
                  <div style={{ fontSize: 11.5, color: "#64748b" }}>Đơn mới</div>
                  <div style={{ fontSize: 24, fontWeight: 800, color: "#4338ca" }}>{orders.filter((o) => o.order_status === "NEW").length}</div>
                </button>
                <button className="card" style={{ textAlign: "left", cursor: "pointer" }} onClick={() => { setOwnerOrderFilter("UNDELIVERED"); setTab("orders"); }}>
                  <div style={{ fontSize: 11.5, color: "#64748b" }}>Chưa giao</div>
                  <div style={{ fontSize: 24, fontWeight: 800, color: "#b45309" }}>{orders.filter((o) => o.fulfillment_status !== "DELIVERED").length}</div>
                </button>
                <button className="card" style={{ textAlign: "left", cursor: "pointer" }} onClick={() => { setOwnerOrderFilter("UNPAID"); setTab("orders"); }}>
                  <div style={{ fontSize: 11.5, color: "#64748b" }}>Chưa thanh toán</div>
                  <div style={{ fontSize: 24, fontWeight: 800, color: "#be123c" }}>{orders.filter((o) => o.payment_status !== "PAID" && o.payment_status !== "REFUNDED").length}</div>
                </button>
              </div>

              <div className="card" style={{ background: "#fffbeb", borderColor: "#fde68a", padding: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
                  <strong style={{ fontSize: 12.5, color: "#92400e" }}>Phiếu chưa xác nhận ({allSlips.filter((s) => s.doc.doc_status !== "CONFIRMED").length})</strong>
                  <button className="code-link" style={{ fontSize: 11.5 }} onClick={() => setTab("slips")}>Xem tất cả</button>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {allSlips.filter((s) => s.doc.doc_status !== "CONFIRMED").slice(0, 3).map(({ kind, doc }) => (
                    <div key={doc.id} style={{ background: "#fff", padding: 10, borderRadius: 10, border: "1px solid #fde68a", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <div>
                        <span className={`badge ${kind === "IN" ? "badge-emerald" : "badge-rose"}`}>{kind === "IN" ? "NHẬP" : "XUẤT"}</span>{" "}
                        <strong style={{ fontFamily: "monospace", fontSize: 12 }}>{doc.document_no}</strong>
                        <div style={{ fontSize: 11.5, color: "#475569" }}>{doc.items.map((i) => `${i.sku_code} (${i.qty}${i.unit})`).join(", ")}</div>
                      </div>
                      <button className="btn btn-primary btn-sm" onClick={() => confirmSlip(kind, doc)}>Xác nhận</button>
                    </div>
                  ))}
                </div>
              </div>

              {renderSkuLookup("Tra cứu nhanh tồn kho & màu")}
            </>
          )}

          {role === "OWNER" && tab === "orders" && (
            <>
              <div style={{ display: "flex", gap: 6, overflowX: "auto" }}>
                {([
                  { k: "TODAY", l: "Hôm nay" },
                  { k: "NEW", l: "Đơn mới" },
                  { k: "UNDELIVERED", l: "Chưa giao" },
                  { k: "UNPAID", l: "Chưa TT" },
                ] as const).map((f) => (
                  <button key={f.k} className={`chip ${ownerOrderFilter === f.k ? "active" : ""}`} onClick={() => setOwnerOrderFilter(f.k)}>{f.l}</button>
                ))}
              </div>
              {orders
                .filter((o) => {
                  if (ownerOrderFilter === "TODAY") return o.order_date === today;
                  if (ownerOrderFilter === "NEW") return o.order_status === "NEW";
                  if (ownerOrderFilter === "UNDELIVERED") return o.fulfillment_status !== "DELIVERED";
                  return o.payment_status !== "PAID" && o.payment_status !== "REFUNDED";
                })
                .map((o) => (
                  <div key={o.id} className="card" style={{ padding: 12 }}>
                    <div style={{ display: "flex", justifyContent: "space-between" }}>
                      <strong style={{ color: "#1e3a8a", fontFamily: "monospace" }}>{o.order_no}</strong>
                      <strong>{fmtMoney(o.total_amount)}</strong>
                    </div>
                    <div style={{ fontWeight: 600, marginTop: 4 }}>{o.customer_name}</div>
                    <div style={{ fontSize: 12, color: "#64748b" }}>{o.customer_phone} • {o.order_date}</div>
                  </div>
                ))}
            </>
          )}

          {role === "OWNER" && tab === "slips" && renderSlips(true)}
          {role === "OWNER" && tab === "nxt" && renderCompactXnt()}

          {/* WAREHOUSE */}
          {role === "WAREHOUSE_MANAGER" && tab === "home" && (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <button className="card" style={{ textAlign: "left", background: "#fff1f2", borderColor: "#fecdd3", cursor: "pointer" }} onClick={() => { setWhOrderFilter("NO_SLIP"); setTab("orders"); }}>
                  <div style={{ fontSize: 11.5, color: "#be123c", fontWeight: 700 }}>Đơn mới chưa tạo phiếu</div>
                  <div style={{ fontSize: 24, fontWeight: 800, color: "#9f1239" }}>{orders.filter((o) => o.order_status === "NEW" && !o.has_outbound).length}</div>
                </button>
                <button className="card" style={{ textAlign: "left", background: "#fffbeb", borderColor: "#fde68a", cursor: "pointer" }} onClick={() => { setWhOrderFilter("NOT_DELIVERED"); setTab("orders"); }}>
                  <div style={{ fontSize: 11.5, color: "#b45309", fontWeight: 700 }}>Đã xuất chưa đi giao</div>
                  <div style={{ fontSize: 24, fontWeight: 800, color: "#92400e" }}>{orders.filter((o) => o.has_outbound && o.fulfillment_status !== "DELIVERED").length}</div>
                </button>
              </div>
              <div style={{ fontWeight: 700, fontSize: 12.5 }}>Cần xác nhận cắt hàng / nhập kho ngay</div>
              {renderSlips(false)}
            </>
          )}

          {role === "WAREHOUSE_MANAGER" && tab === "orders" && (
            <>
              <div style={{ display: "flex", gap: 6 }}>
                <button className={`chip ${whOrderFilter === "NO_SLIP" ? "active" : ""}`} onClick={() => setWhOrderFilter("NO_SLIP")}>Đơn mới chưa tạo phiếu</button>
                <button className={`chip ${whOrderFilter === "NOT_DELIVERED" ? "active" : ""}`} onClick={() => setWhOrderFilter("NOT_DELIVERED")}>Đã xuất chưa đi giao</button>
              </div>
              {orders
                .filter((o) => (whOrderFilter === "NO_SLIP" ? o.order_status === "NEW" && !o.has_outbound : o.has_outbound && o.fulfillment_status !== "DELIVERED"))
                .map((o) => (
                  <div key={o.id} className="card" style={{ padding: 12 }}>
                    <div style={{ display: "flex", justifyContent: "space-between" }}>
                      <strong style={{ color: "#1e3a8a", fontFamily: "monospace" }}>{o.order_no}</strong>
                      <span style={{ fontSize: 11.5, color: "#64748b" }}>{o.order_date}</span>
                    </div>
                    <div style={{ fontWeight: 600, marginTop: 4 }}>{o.customer_name}</div>
                    <div style={{ fontSize: 12, color: "#475569", marginTop: 2 }}>{o.items.map((i) => `${i.sku_code} (${i.qty}${i.unit})`).join(", ")}</div>
                    {!o.has_outbound ? (
                      <button className="btn btn-emerald" style={{ width: "100%", marginTop: 8, minHeight: 44 }} onClick={() => createOutboundForOrder(o)}>
                        + Tạo phiếu xuất kho
                      </button>
                    ) : (
                      <span className="badge badge-amber" style={{ marginTop: 8 }}>Đã xuất — Chưa đi giao</span>
                    )}
                  </div>
                ))}
            </>
          )}

          {role === "WAREHOUSE_MANAGER" && tab === "nxt" && renderCompactXnt()}
          {role === "WAREHOUSE_MANAGER" && tab === "lookup" && renderSkuLookup("Tra cứu theo mã SP / tên để kiểm tra tồn SKU")}

          {/* SALES */}
          {role === "SALES" && tab === "home" && (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
                <button className="card" style={{ padding: 10, textAlign: "center", cursor: "pointer" }} onClick={() => { setSaleOrderFilter("NO_SLIP"); setTab("orders"); }}>
                  <div style={{ fontSize: 10.5, color: "#64748b" }}>Chưa tạo PX</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: "#4338ca" }}>{orders.filter((o) => o.order_status === "NEW" && !o.has_outbound).length}</div>
                </button>
                <button className="card" style={{ padding: 10, textAlign: "center", cursor: "pointer" }} onClick={() => { setSaleOrderFilter("UNDELIVERED"); setTab("orders"); }}>
                  <div style={{ fontSize: 10.5, color: "#64748b" }}>Chưa giao</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: "#b45309" }}>{orders.filter((o) => o.fulfillment_status !== "DELIVERED").length}</div>
                </button>
                <button className="card" style={{ padding: 10, textAlign: "center", cursor: "pointer" }} onClick={() => { setSaleOrderFilter("UNPAID"); setTab("orders"); }}>
                  <div style={{ fontSize: 10.5, color: "#64748b" }}>Chưa TT</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: "#be123c" }}>{orders.filter((o) => o.payment_status !== "PAID" && o.payment_status !== "REFUNDED").length}</div>
                </button>
              </div>
              {renderSkuLookup("Tra cứu sản phẩm, màu & tồn khả dụng (Ẩn giá vốn)", true)}
            </>
          )}

          {role === "SALES" && tab === "orders" && (
            <>
              <div style={{ display: "flex", gap: 6, overflowX: "auto" }}>
                <button className={`chip ${saleOrderFilter === "NO_SLIP" ? "active" : ""}`} onClick={() => setSaleOrderFilter("NO_SLIP")}>Đơn mới chưa tạo PX</button>
                <button className={`chip ${saleOrderFilter === "UNDELIVERED" ? "active" : ""}`} onClick={() => setSaleOrderFilter("UNDELIVERED")}>Đơn chưa giao</button>
                <button className={`chip ${saleOrderFilter === "UNPAID" ? "active" : ""}`} onClick={() => setSaleOrderFilter("UNPAID")}>Đơn chưa thanh toán</button>
              </div>
              {orders
                .filter((o) => {
                  if (saleOrderFilter === "NO_SLIP") return o.order_status === "NEW" && !o.has_outbound;
                  if (saleOrderFilter === "UNDELIVERED") return o.fulfillment_status !== "DELIVERED";
                  return o.payment_status !== "PAID" && o.payment_status !== "REFUNDED";
                })
                .map((o) => (
                  <div key={o.id} className="card" style={{ padding: 12 }}>
                    <div style={{ display: "flex", justifyContent: "space-between" }}>
                      <strong style={{ color: "#1e3a8a", fontFamily: "monospace" }}>{o.order_no}</strong>
                      <strong>{fmtMoney(o.total_amount)}</strong>
                    </div>
                    <div style={{ fontWeight: 600, marginTop: 4 }}>{o.customer_name}</div>
                    <div style={{ fontSize: 12, color: "#64748b" }}>{o.customer_phone} • {o.items.map((i) => `${i.sku_code} (${i.qty}${i.unit})`).join(", ")}</div>
                  </div>
                ))}
            </>
          )}
        </main>

        <nav className="pwa-bottom-nav">
          {navItems.map((it) => (
            <button key={it.id} className={`pwa-tab ${tab === it.id ? "active" : ""}`} onClick={() => setTab(it.id)}>
              <span style={{ fontSize: 18 }}>{it.icon}</span>
              <span>{it.label}</span>
            </button>
          ))}
        </nav>
      </div>

      <ToastMessageBox items={toasts} onDismiss={dismissToast} />
    </div>
  );
}
