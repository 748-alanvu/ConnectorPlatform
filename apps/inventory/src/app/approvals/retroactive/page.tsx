"use client";

import React, { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { RetroactiveApprovalRequest, StaffUser } from "@connector-platform/inventory";

function RetroactiveApprovalContent() {
  const searchParams = useSearchParams();
  const requestId = searchParams.get("request_id") ?? "";
  const token = searchParams.get("token") ?? "";

  const [authUser, setAuthUser] = useState<StaffUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [request, setRequest] = useState<RetroactiveApprovalRequest | null>(null);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const loadState = useCallback(async () => {
    try {
      const meRes = await fetch("/api/auth/me", { cache: "no-store" });
      const meJson = await meRes.json();
      const user: StaffUser | null = meJson.data?.authenticated ? meJson.data.user : null;
      setAuthUser(user);
      setAuthChecked(true);

      if (user?.status === "ACTIVE" && requestId) {
        const listRes = await fetch("/api/inventory/retroactive-requests", { cache: "no-store" });
        const listJson = await listRes.json();
        const items = (listJson.data ?? []) as RetroactiveApprovalRequest[];
        setRequest(items.find((r) => r.id === requestId) ?? null);
      }
    } catch {
      setAuthChecked(true);
    }
  }, [requestId]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const handleDecision = async (decision: "APPROVE" | "REJECT") => {
    if (!requestId) return;
    setSubmitting(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/inventory/retroactive-requests/${requestId}/review`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision,
          token: token || undefined,
          note: note.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setMessage({ kind: "err", text: json.error?.message ?? "Không thể xử lý yêu cầu phê duyệt." });
      } else {
        setMessage({
          kind: "ok",
          text:
            decision === "APPROVE"
              ? `Đã phê duyệt yêu cầu hồi tố! Đã lập bút toán bù trừ bất biến và đánh dấu is_dirty từ ${json.data?.dirty_from_date ?? "ngày chứng từ"} cho job cuối ngày 22:00–23:59 (UTC+7).`
              : "Đã từ chối yêu cầu sửa/hủy hồi tố và ghi audit log.",
        });
        await loadState();
      }
    } catch {
      setMessage({ kind: "err", text: "Lỗi kết nối máy chủ phê duyệt." });
    } finally {
      setSubmitting(false);
    }
  };

  const loginNext = `/approvals/retroactive?request_id=${encodeURIComponent(requestId)}&token=${encodeURIComponent(token)}`;

  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 20, background: "#F4F6F9" }}>
      <div className="card" style={{ maxWidth: 620, width: "100%", padding: 28, display: "flex", flexDirection: "column", gap: 16 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, borderBottom: "1px solid #e5e7eb", paddingBottom: 14 }}>
          <img src="/logo-binhan.png" alt="Kho Xưởng Bình An" style={{ width: 44, height: 44, objectFit: "contain" }} />
          <div>
            <div style={{ fontWeight: 800, fontSize: 16, color: "#7A1C24" }}>KHO XƯỞNG BÌNH AN</div>
            <div style={{ fontSize: 12.5, color: "#4B5563" }}>Phê duyệt sửa/hủy chứng từ quá khứ (&le; 1 tháng) qua liên kết 1 lần</div>
          </div>
        </div>

        {!authChecked ? (
          <div style={{ fontSize: 13.5, color: "#4B5563" }}>Đang kiểm tra phiên đăng nhập người duyệt...</div>
        ) : !authUser || authUser.status !== "ACTIVE" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ padding: 12, borderRadius: 10, background: "#FEFCE8", border: "1px solid #FDE047", fontSize: 13, color: "#854d0e" }}>
              <strong>Yêu cầu xác thực tài khoản người duyệt:</strong> Liên kết duyệt 1 lần chỉ dùng để mở đúng yêu cầu — bạn bắt buộc phải đăng nhập đúng tài khoản Chủ DN / người có quyền duyệt để xác nhận.
            </div>
            <Link href={`/login?next=${encodeURIComponent(loginNext)}`} className="btn btn-primary" style={{ textDecoration: "none", minHeight: 44 }}>
              Đăng nhập Gmail tài khoản người duyệt
            </Link>
          </div>
        ) : !request ? (
          <div style={{ fontSize: 13.5, color: "#4B5563" }}>
            Không tìm thấy yêu cầu <code>{requestId || "(thiếu mã)"}</code> hoặc tài khoản hiện tại không có quyền xem.
            <div style={{ marginTop: 12 }}>
              <Link href="/" className="btn btn-outline" style={{ textDecoration: "none" }}>← Về Web Admin</Link>
            </div>
          </div>
        ) : (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <div>
                <span className="badge badge-sky">{request.entity_type}</span>{" "}
                <strong style={{ fontFamily: "monospace", fontSize: 15, color: "#1B498E" }}>{request.entity_no}</strong>{" "}
                <span className="badge badge-gold">{request.action_type}</span>
              </div>
              <span className={`badge ${request.status === "APPROVED" ? "badge-emerald" : request.status === "REJECTED" ? "badge-rose" : "badge-amber"}`}>
                {request.status}
              </span>
            </div>

            <div style={{ fontSize: 13, color: "#111827", lineHeight: 1.6 }}>
              <div><strong>Người duyệt hiện tại:</strong> {authUser.full_name} ({authUser.email ?? authUser.account_identifier} — <code>{authUser.role}</code>)</div>
              <div><strong>Ngày chứng từ:</strong> <span className="tabular">{request.document_date}</span></div>
              <div><strong>Lý do yêu cầu:</strong> {request.reason}</div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div style={{ background: "#F9FAFB", border: "1px solid #e5e7eb", borderRadius: 10, padding: 10 }}>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: "#4B5563", marginBottom: 4 }}>Giá trị trước (old_values)</div>
                <pre style={{ margin: 0, fontSize: 11.5, overflowX: "auto", whiteSpace: "pre-wrap" }}>
                  {JSON.stringify(request.old_values, null, 2)}
                </pre>
              </div>
              <div style={{ background: "#FEFCE8", border: "1px solid #fde047", borderRadius: 10, padding: 10 }}>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: "#854d0e", marginBottom: 4 }}>Giá trị đề xuất (new_values)</div>
                <pre style={{ margin: 0, fontSize: 11.5, overflowX: "auto", whiteSpace: "pre-wrap" }}>
                  {JSON.stringify(request.new_values, null, 2)}
                </pre>
              </div>
            </div>

            {message && (
              <div
                style={{
                  padding: 12,
                  borderRadius: 10,
                  fontSize: 13,
                  background: message.kind === "ok" ? "#ecfdf5" : "#fdf2f3",
                  border: `1px solid ${message.kind === "ok" ? "#a7f3d0" : "#f5c2c7"}`,
                  color: message.kind === "ok" ? "#047857" : "#7A1C24",
                }}
              >
                {message.text}
              </div>
            )}

            {request.status === "PENDING_APPROVAL" && (
              <>
                <div>
                  <label style={{ fontSize: 12, color: "#4B5563" }}>Ghi chú phê duyệt / lý do từ chối</label>
                  <input
                    className="input"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="Tùy chọn..."
                  />
                </div>
                <div style={{ display: "flex", gap: 10 }}>
                  <button className="btn btn-primary" style={{ flex: 1, minHeight: 44 }} disabled={submitting} onClick={() => void handleDecision("APPROVE")}>
                    Phê duyệt &amp; Đánh dấu chạy lại giá vốn (22:00)
                  </button>
                  <button className="btn btn-danger-outline" style={{ minHeight: 44 }} disabled={submitting} onClick={() => void handleDecision("REJECT")}>
                    Từ chối
                  </button>
                </div>
              </>
            )}

            <div style={{ textAlign: "right" }}>
              <Link href="/" style={{ fontSize: 12.5, color: "#1B498E", fontWeight: 600 }}>← Quay về Web Admin</Link>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default function RetroactiveApprovalPage() {
  return (
    <Suspense fallback={<div style={{ padding: 32, textAlign: "center" }}>Đang tải yêu cầu phê duyệt...</div>}>
      <RetroactiveApprovalContent />
    </Suspense>
  );
}
