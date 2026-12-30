"use client";

import React, { useState } from "react";

export function SysAdminLoginForm({ sessionRevoked = false }: { sessionRevoked?: boolean }) {
  const [username, setUsername] = useState("sysadmin");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(
    sessionRevoked
      ? "Phiên SysAdmin đã hết hạn hoặc bị thu hồi (đổi mật khẩu). Vui lòng đăng nhập lại."
      : null,
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch("/api/sysadmin/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: username.trim(), password }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        data?: { authenticated: boolean };
        error?: { message?: string };
      };
      if (!res.ok || !json.data?.authenticated) {
        setError(json.error?.message || "Tên đăng nhập hoặc mật khẩu không chính xác.");
        setSubmitting(false);
        return;
      }
      window.location.replace("/sysadmin");
    } catch {
      setError("Không thể kết nối máy chủ xác thực SysAdmin.");
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "linear-gradient(160deg, #0f294d 0%, #1b498e 55%, #f4f6f9 55%)",
      }}
    >
      <div
        style={{
          width: "100%",
          maxWidth: 420,
          background: "#ffffff",
          borderRadius: 16,
          border: "1px solid var(--border)",
          boxShadow: "0 18px 40px rgba(15, 41, 77, 0.16)",
          padding: 28,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 18 }}>
          <img
            src="/logo-binh-an.png"
            alt="Kho Xưởng Bình An"
            width={44}
            height={44}
            style={{ objectFit: "contain", flexShrink: 0 }}
          />
          <div>
            <div style={{ fontWeight: 800, fontSize: 16, color: "var(--brand-red)" }}>
              Kho Xưởng Bình An
            </div>
            <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--navy)" }}>
              Đăng nhập Quản trị Hệ thống (/sysadmin)
            </div>
          </div>
        </div>

        <p style={{ margin: "0 0 18px", fontSize: 13, color: "var(--muted)", lineHeight: 1.5 }}>
          Cổng quản trị độc lập (tách biệt hoàn toàn với Google OAuth của nhân viên nghiệp vụ). Vui lòng nhập tài khoản quản trị nội bộ để tiếp tục.
        </p>

        {error && (
          <div
            role="alert"
            style={{
              marginBottom: 14,
              padding: "10px 12px",
              borderRadius: 10,
              fontSize: 13,
              fontWeight: 600,
              background: "#fef2f2",
              color: "#991b1b",
              border: "1px solid #fecaca",
            }}
          >
            {error}
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13, fontWeight: 600 }}>
            Tên đăng nhập
            <input
              type="text"
              name="username"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="sysadmin"
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid var(--border-strong)",
                fontSize: 14,
              }}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13, fontWeight: 600 }}>
            Mật khẩu
            <input
              type="password"
              name="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Nhập mật khẩu quản trị"
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid var(--border-strong)",
                fontSize: 14,
              }}
            />
          </label>

          <button
            type="submit"
            className="btn-primary"
            disabled={submitting}
            style={{ padding: "11px 16px", fontSize: 14, fontWeight: 700, marginTop: 4 }}
          >
            {submitting ? "Đang xác thực..." : "Đăng nhập /sysadmin"}
          </button>
        </form>

        <div
          style={{
            marginTop: 18,
            paddingTop: 14,
            borderTop: "1px solid var(--border)",
            fontSize: 12,
            color: "var(--muted)",
            lineHeight: 1.5,
          }}
        >
          Phiên quản trị được bảo vệ bằng cookie <code>HttpOnly</code> và kiểm tra <code>session_version</code> theo thời gian thực. Tài khoản <code>sysadmin</code> có <strong>toàn quyền vận hành kho &amp; cấu hình hệ thống</strong> và mọi thao tác đều được ghi đầy đủ vào <code>inventory_audit_logs</code> (kèm IP &amp; UTC+7).
        </div>
      </div>
    </div>
  );
}
