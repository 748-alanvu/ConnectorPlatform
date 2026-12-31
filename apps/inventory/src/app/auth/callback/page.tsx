"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

export default function AuthCallbackPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function finalizeOAuth() {
      try {
        const rawNext = sessionStorage.getItem("binh_an_oauth_next") || "/";
        const nextPath = rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : "/";
        const search = new URLSearchParams(window.location.search);
        const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));

        const code = search.get("code");
        const accessToken = hash.get("access_token") || search.get("access_token");
        const errDesc = search.get("error_description") || hash.get("error_description");
        if (errDesc) {
          setError(errDesc);
          return;
        }

        const verifier = sessionStorage.getItem("binh_an_pkce_verifier") || "";
        const res = await fetch("/api/auth/oauth-sync", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            accessToken ? { access_token: accessToken } : { code, code_verifier: verifier },
          ),
        });

        const json = await res.json();
        if (!res.ok) {
          setError(json.error?.message || "Không thể xác thực tài khoản Google.");
          return;
        }

        sessionStorage.removeItem("binh_an_pkce_verifier");
        sessionStorage.removeItem("binh_an_oauth_next");

        if (json.data?.user?.status === "ACTIVE" && json.data?.user?.role) {
          router.replace(nextPath);
        } else {
          const pendingUrl =
            nextPath === "/"
              ? "/pending-approval"
              : `/pending-approval?next=${encodeURIComponent(nextPath)}`;
          router.replace(pendingUrl);
        }
      } catch {
        setError("Lỗi mạng khi hoàn tất đăng nhập Google OAuth.");
      }
    }
    void finalizeOAuth();
  }, [router]);

  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 20, background: "#f1f5f9" }}>
      <div className="card" style={{ maxWidth: 420, width: "100%", textAlign: "center", padding: 28 }}>
        {error ? (
          <>
            <h2 style={{ margin: "0 0 8px", color: "#be123c" }}>Đăng nhập không thành công</h2>
            <p style={{ fontSize: 13, color: "#475569" }}>{error}</p>
            <Link href="/login" className="btn btn-primary" style={{ textDecoration: "none", marginTop: 12 }}>
              Thử đăng nhập lại
            </Link>
          </>
        ) : (
          <>
            <h2 style={{ margin: "0 0 8px" }}>Đang xác thực Gmail...</h2>
            <p style={{ fontSize: 13, color: "#64748b" }}>
              Hệ thống đang đồng bộ tài khoản Google và kiểm tra trạng thái phê duyệt quyền.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
