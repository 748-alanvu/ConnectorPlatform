"use client";

import React, { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import type { StaffUser } from "@connector-platform/inventory";

function sanitizeNextPath(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) {
    return "/";
  }
  return raw;
}

function PendingApprovalContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = sanitizeNextPath(searchParams.get("next"));

  const [user, setUser] = useState<StaffUser | null>(null);
  const [checking, setChecking] = useState(true);
  const [loggingOut, setLoggingOut] = useState(false);

  const checkStatus = useCallback(async () => {
    setChecking(true);
    try {
      const res = await fetch("/api/auth/me", { cache: "no-store" });
      const json = await res.json();
      const live: StaffUser | null = json.data?.user ?? null;
      if (!json.data?.authenticated || !live) {
        const loginUrl =
          nextPath === "/" ? "/login" : `/login?next=${encodeURIComponent(nextPath)}`;
        router.replace(loginUrl);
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
    setLoggingOut(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      const loginUrl =
        nextPath === "/" ? "/login" : `/login?next=${encodeURIComponent(nextPath)}`;
      window.location.assign(loginUrl);
    }
  };

  const statusLabel =
    user?.status === "REJECTED"
      ? "Đã bị từ chối"
      : user?.status === "SUSPENDED"
        ? "Đang bị tạm khóa"
        : "Chờ Admin phê duyệt";

  const title =
    user?.status === "REJECTED"
      ? "Yêu cầu truy cập đã bị từ chối"
      : user?.status === "SUSPENDED"
        ? "Tài khoản đang bị tạm khóa"
        : "Tài khoản đang chờ Admin phê duyệt";

  const description =
    user?.status === "REJECTED"
      ? `Lý do: ${user.rejection_reason || "Tài khoản không thuộc danh sách nhân sự được cấp quyền."}`
      : user?.status === "SUSPENDED"
        ? "Phiên làm việc của bạn đã bị thu hồi. Vui lòng liên hệ Quản trị viên để mở khóa tài khoản."
        : "Tài khoản của bạn đang chờ Admin phê duyệt để truy cập hệ thống Kho Xưởng Bình An.";

  const badgeClass =
    user?.status === "REJECTED" || user?.status === "SUSPENDED" ? "badge-rose" : "badge-amber";

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "#F4F6F9",
      }}
    >
      <div
        className="card"
        style={{
          maxWidth: 460,
          width: "100%",
          padding: 32,
          display: "flex",
          flexDirection: "column",
          gap: 18,
        }}
      >
        <div style={{ textAlign: "center" }}>
          <img
            src="/logo-binhan.png"
            alt="Kho Xưởng Bình An"
            style={{ width: 68, height: 68, objectFit: "contain", margin: "0 auto 12px", display: "block" }}
          />
          <span className={`badge ${badgeClass}`} style={{ marginBottom: 10 }}>
            {statusLabel}
          </span>
          <h1 style={{ margin: "6px 0 8px", fontSize: 20, color: "#111827", fontWeight: 700 }}>
            {title}
          </h1>
          <p style={{ margin: 0, fontSize: 13.5, color: "#4B5563", lineHeight: 1.6 }}>
            {description}
          </p>
        </div>

        {user && (
          <div
            style={{
              background: "#F8FAFC",
              border: "1px solid #E5E7EB",
              borderRadius: 12,
              padding: 14,
              fontSize: 13,
              lineHeight: 1.75,
              color: "#1F2937",
            }}
          >
            <div>
              <strong>Họ tên:</strong> {user.full_name}
            </div>
            <div>
              <strong>Gmail:</strong>{" "}
              <span style={{ fontFamily: "monospace" }}>{user.email ?? user.account_identifier}</span>
            </div>
            <div>
              <strong>Trạng thái:</strong> {statusLabel}
            </div>
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <button
            type="button"
            className="btn btn-primary"
            style={{ width: "100%", minHeight: 44 }}
            disabled={checking || loggingOut}
            onClick={checkStatus}
          >
            {checking ? "Đang kiểm tra..." : "Kiểm tra lại trạng thái"}
          </button>
          <button
            type="button"
            className="btn btn-outline"
            style={{ width: "100%", minHeight: 44 }}
            disabled={loggingOut}
            onClick={handleLogout}
          >
            {loggingOut ? "Đang đăng xuất..." : "Đăng xuất"}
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
