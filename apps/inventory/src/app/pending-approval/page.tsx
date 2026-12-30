"use client";

import React, { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import type { StaffUser } from "@connector-platform/inventory";

function PendingApprovalContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = searchParams.get("next") || "/";

  const [user, setUser] = useState<StaffUser | null>(null);
  const [checking, setChecking] = useState(true);

  const checkStatus = useCallback(async () => {
    setChecking(true);
    try {
      const res = await fetch("/api/auth/me", { cache: "no-store" });
      const json = await res.json();
      const live: StaffUser | null = json.data?.user ?? null;
      if (!json.data?.authenticated || !live) {
        router.replace(`/login?next=${encodeURIComponent(nextPath)}`);
        return;
      }
      setUser(live);
      if (live.status === "ACTIVE" && live.role) {
        router.replace(nextPath);
      }
    } finally {
      setChecking(false);
    }
  }, [nextPath, router]);

  useEffect(() => {
    void checkStatus();
  }, [checkStatus]);

  const handleLogout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    router.replace(`/login?next=${encodeURIComponent(nextPath)}`);
  };

  const title =
    user?.status === "REJECTED"
      ? "Yêu cầu truy cập đã bị từ chối"
      : user?.status === "SUSPENDED"
        ? "Tài khoản đang bị tạm khóa"
        : "Tài khoản đang chờ Admin phê duyệt";

  const badgeClass =
    user?.status === "REJECTED" || user?.status === "SUSPENDED" ? "badge-rose" : "badge-amber";

  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 20, background: "#F4F6F9" }}>
      <div className="card" style={{ maxWidth: 480, width: "100%", padding: 28, display: "flex", flexDirection: "column", gap: 16 }}>
        <div style={{ textAlign: "center" }}>
          <img
            src="/logo-binhan.png"
            alt="Kho Xưởng Bình An"
            style={{ width: 64, height: 64, objectFit: "contain", margin: "0 auto 10px", display: "block" }}
          />
          <span className={`badge ${badgeClass}`} style={{ marginBottom: 10 }}>
            {user?.status ?? "PENDING_APPROVAL"}
          </span>
          <h1 style={{ margin: "6px 0", fontSize: 20, color: "#111827" }}>{title}</h1>
          <p style={{ margin: 0, fontSize: 13, color: "#4B5563", lineHeight: 1.55 }}>
            {user?.status === "REJECTED"
              ? `Lý do: ${user.rejection_reason || "Tài khoản không thuộc danh sách nhân sự được cấp quyền."}`
              : user?.status === "SUSPENDED"
                ? "Phiên làm việc của bạn đã bị thu hồi. Vui lòng liên hệ Chủ doanh nghiệp / Quản trị viên để mở khóa."
                : "Gmail của bạn đã được ghi nhận vào hệ thống Kho Xưởng Bình An. Vui lòng liên hệ Chủ doanh nghiệp / Quản trị viên để duyệt, gán vai trò và kho mặc định trước khi truy cập dữ liệu kho."}
          </p>
        </div>

        {user && (
          <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 12, padding: 14, fontSize: 13, lineHeight: 1.7 }}>
            <div><strong>Họ tên:</strong> {user.full_name}</div>
            <div><strong>Gmail:</strong> <span style={{ fontFamily: "monospace" }}>{user.email ?? user.account_identifier}</span></div>
            <div><strong>Trạng thái:</strong> {user.status}</div>
          </div>
        )}

        <div style={{ display: "flex", gap: 10 }}>
          <button
            className="btn btn-primary"
            style={{ flex: 1, minHeight: 44 }}
            disabled={checking}
            onClick={checkStatus}
          >
            {checking ? "Đang kiểm tra..." : "Kiểm tra lại trạng thái duyệt"}
          </button>
          <button className="btn btn-outline" style={{ minHeight: 44 }} onClick={handleLogout}>
            Đăng xuất
          </button>
        </div>
      </div>
    </div>
  );
}

export default function PendingApprovalPage() {
  return (
    <Suspense fallback={<div style={{ padding: 32, textAlign: "center" }}>Đang kiểm tra trạng thái tài khoản...</div>}>
      <PendingApprovalContent />
    </Suspense>
  );
}
