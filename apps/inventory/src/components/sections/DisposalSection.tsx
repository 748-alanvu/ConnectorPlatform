"use client";

import React from "react";
import type {
  DisposalHoldReport,
  MenuVisibilityMap,
  OddLotDisposalOverview,
  PermissionCode,
} from "@connector-platform/inventory";

export interface HoldFilterState {
  preset: "ALL" | "TODAY" | "WEEK" | "CUSTOM";
  from: string;
  to: string;
  status: string;
}

function fmtMoney(v: number | undefined | null, lang: "vi" | "en"): string {
  if (typeof v !== "number") return "";
  return v.toLocaleString(lang === "vi" ? "vi-VN" : "en-US") + (lang === "vi" ? " đ" : " VND");
}

export interface DisposalSectionProps {
  headerDescription: string;
  oddLotOverview: OddLotDisposalOverview | null;
  disposalHoldReport: DisposalHoldReport | null;
  holdFilter: HoldFilterState;
  selectedHoldIds: string[];
  canSeeCost: boolean;
  lang: "vi" | "en";
  perms: Set<PermissionCode>;
  menuVisibility: MenuVisibilityMap;
  onOpenOutboundDisposal: () => void;
  onCreateOddLotDisposal: (productId: string, skuCode: string, oddLotQty: number) => void;
  onCreateBatchDisposalFromHolds: () => void;
  onApplyHoldDatePreset: (preset: "ALL" | "TODAY" | "WEEK") => void;
  onChangeHoldFilter: React.Dispatch<React.SetStateAction<HoldFilterState>>;
  onChangeSelectedHoldIds: React.Dispatch<React.SetStateAction<string[]>>;
}

export default function DisposalSection({
  headerDescription,
  oddLotOverview,
  disposalHoldReport,
  holdFilter,
  selectedHoldIds,
  canSeeCost,
  lang,
  perms,
  menuVisibility,
  onOpenOutboundDisposal,
  onCreateOddLotDisposal,
  onCreateBatchDisposalFromHolds,
  onApplyHoldDatePreset,
  onChangeHoldFilter,
  onChangeSelectedHoldIds,
}: DisposalSectionProps) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Khu chờ hủy &amp; Báo cáo xuất hủy</h2>
          <p style={{ margin: "4px 0 0", fontSize: 12, color: "#4B5563" }}>
            {headerDescription}
          </p>
        </div>
        {perms.has("outbound.view") && menuVisibility.outbound && (
          <button
            type="button"
            className="btn btn-outline"
            onClick={onOpenOutboundDisposal}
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
                Phát hiện tự động phần vải lẻ (&lt; 1m). Bước 1: Tạo phiếu xuất hủy → Bước 2: Mở chi tiết phiếu tại mục Phiếu xuất kho để xác nhận hủy.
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
                            onClick={() => onCreateOddLotDisposal(s.product_id, s.sku_code, s.odd_lot_qty)}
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
                onClick={onCreateBatchDisposalFromHolds}
              >
                Gộp tạo phiếu xuất hủy ({selectedHoldIds.length} khúc)
              </button>
            )}
          </div>

          {/* Date / Week Filters */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <button className={`chip ${holdFilter.preset === "ALL" ? "active" : ""}`} onClick={() => onApplyHoldDatePreset("ALL")}>Tất cả</button>
            <button className={`chip ${holdFilter.preset === "TODAY" ? "active" : ""}`} onClick={() => onApplyHoldDatePreset("TODAY")}>Hôm nay</button>
            <button className={`chip ${holdFilter.preset === "WEEK" ? "active" : ""}`} onClick={() => onApplyHoldDatePreset("WEEK")}>Tuần này (7 ngày)</button>
            <input
              type="date"
              className="input"
              style={{ width: 150 }}
              value={holdFilter.from}
              onChange={(e) => onChangeHoldFilter((f) => ({ ...f, preset: "CUSTOM", from: e.target.value }))}
            />
            <span style={{ color: "#4B5563", fontSize: 12 }}>đến</span>
            <input
              type="date"
              className="input"
              style={{ width: 150 }}
              value={holdFilter.to}
              onChange={(e) => onChangeHoldFilter((f) => ({ ...f, preset: "CUSTOM", to: e.target.value }))}
            />
            <select
              className="select"
              style={{ width: 190 }}
              value={holdFilter.status}
              onChange={(e) => onChangeHoldFilter((f) => ({ ...f, status: e.target.value }))}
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
                            onChangeSelectedHoldIds(
                              disposalHoldReport.items
                                .filter((h) => h.status === "PENDING_DISPOSAL")
                                .map((h) => h.id),
                            );
                          } else {
                            onChangeSelectedHoldIds([]);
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
                              onChangeSelectedHoldIds((prev) =>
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
  );
}
