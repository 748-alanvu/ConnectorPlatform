"use client";

import React from "react";
import type {
  DailyInventorySnapshot,
  InventoryJobRun,
  PermissionCode,
  RetroactiveActionType,
  RetroactiveApprovalRequest,
  RetroactiveEntityType,
} from "@connector-platform/inventory";

export interface RetroFormState {
  entity_type: RetroactiveEntityType;
  entity_id: string;
  action_type: RetroactiveActionType;
  new_qty: string;
  new_unit_cost: string;
  reason: string;
  approver_email: string;
}

function fmtMoney(v: number | undefined | null, lang: "vi" | "en"): string {
  if (typeof v !== "number") return "";
  return v.toLocaleString(lang === "vi" ? "vi-VN" : "en-US") + (lang === "vi" ? " đ" : " VND");
}

export interface EodRetroactiveSectionProps {
  retroRequests: RetroactiveApprovalRequest[];
  dailySnapshots: DailyInventorySnapshot[];
  jobRuns: InventoryJobRun[];
  retroForm: RetroFormState;
  lastApprovalLink: string | null;
  canSeeCost: boolean;
  lang: "vi" | "en";
  perms: Set<PermissionCode>;
  onRunEodJob: () => void;
  onSubmitRetroRequest: () => void;
  onReviewRetroRequest: (id: string, decision: "APPROVE" | "REJECT") => void;
  onChangeRetroForm: React.Dispatch<React.SetStateAction<RetroFormState>>;
}

export default function EodRetroactiveSection({
  retroRequests,
  dailySnapshots,
  jobRuns,
  retroForm,
  lastApprovalLink,
  canSeeCost,
  lang,
  perms,
  onRunEodJob,
  onSubmitRetroRequest,
  onReviewRetroRequest,
  onChangeRetroForm,
}: EodRetroactiveSectionProps) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Duyệt hồi tố (&le; 1 tháng) &amp; Chốt sổ NXT 22:00–23:59 (UTC+7)</h2>
          <p style={{ margin: "4px 0 0", fontSize: 12, color: "#4B5563" }}>
            Chặn cứng sửa/hủy quá 1 tháng (<code>RETROACTIVE_PERIOD_EXCEEDED</code>). Yêu cầu hợp lệ tạo link duyệt 1 lần qua email; sau duyệt đánh dấu <code>is_dirty = TRUE</code> để job cuối ngày tính lại WAC và chốt <code>closing(D) == opening(D+1)</code>.
          </p>
        </div>
        {(perms.has("inbound.confirm") || perms.has("nxt.view_cost") || perms.has("users.manage")) && (
          <button className="btn btn-primary" onClick={onRunEodJob}>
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
              onChange={(e) => onChangeRetroForm((f) => ({ ...f, entity_type: e.target.value as RetroactiveEntityType }))}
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
              onChange={(e) => onChangeRetroForm((f) => ({ ...f, entity_id: e.target.value }))}
              placeholder="PN-2026-001 hoặc UUID"
            />
          </div>
          <div>
            <label style={{ fontSize: 11.5, color: "#4B5563" }}>Hành động</label>
            <select
              className="select"
              value={retroForm.action_type}
              onChange={(e) => onChangeRetroForm((f) => ({ ...f, action_type: e.target.value as RetroactiveActionType }))}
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
                  onChange={(e) => onChangeRetroForm((f) => ({ ...f, new_qty: e.target.value }))}
                  placeholder="VD: 95"
                />
              </div>
              <div>
                <label style={{ fontSize: 11.5, color: "#4B5563" }}>Đơn giá nhập mới (tùy chọn)</label>
                <input
                  type="number"
                  className="input"
                  value={retroForm.new_unit_cost}
                  onChange={(e) => onChangeRetroForm((f) => ({ ...f, new_unit_cost: e.target.value }))}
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
              onChange={(e) => onChangeRetroForm((f) => ({ ...f, approver_email: e.target.value }))}
              placeholder="owner@binhan.vn"
            />
          </div>
          <div style={{ gridColumn: "1 / -1" }}>
            <label style={{ fontSize: 11.5, color: "#4B5563" }}>Lý do sửa/hủy hồi tố (bắt buộc)</label>
            <input
              className="input"
              value={retroForm.reason}
              onChange={(e) => onChangeRetroForm((f) => ({ ...f, reason: e.target.value }))}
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
          <button className="btn btn-primary" onClick={onSubmitRetroRequest}>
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
                        <button className="btn btn-primary btn-sm" onClick={() => onReviewRetroRequest(r.id, "APPROVE")}>
                          Phê duyệt
                        </button>
                        <button className="btn btn-danger-outline btn-sm" onClick={() => onReviewRetroRequest(r.id, "REJECT")}>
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
  );
}
