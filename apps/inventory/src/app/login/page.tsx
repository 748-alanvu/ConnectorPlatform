"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";

function sanitizeNextPath(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) {
    return "/";
  }
  return raw;
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { verifier, challenge };
}

function GoogleIcon() {
  return (
    <span className="google-icon-badge" aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
        <path
          fill="#EA4335"
          d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
        />
        <path
          fill="#4285F4"
          d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
        />
        <path
          fill="#FBBC05"
          d="M10.53 28.59a14.5 14.5 0 0 1 0-9.18l-7.98-6.19a24.01 24.01 0 0 0 0 21.56l7.98-6.19z"
        />
        <path
          fill="#34A853"
          d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
        />
      </svg>
    </span>
  );
}

function LoginFormContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = sanitizeNextPath(searchParams.get("next"));

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/auth/me", { cache: "no-store" })
      .then((r) => r.json())
      .then((res) => {
        if (res.data?.authenticated && res.data?.user) {
          if (res.data.user.status === "ACTIVE" && res.data.user.role) {
            router.replace(nextPath);
          } else {
            const pendingUrl =
              nextPath === "/"
                ? "/pending-approval"
                : `/pending-approval?next=${encodeURIComponent(nextPath)}`;
            router.replace(pendingUrl);
          }
        }
      })
      .catch(() => {});
  }, [nextPath, router]);

  const handleGoogleOAuth = async () => {
    setError(null);
    const rawSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
    if (!rawSupabaseUrl || rawSupabaseUrl.includes("<project-ref>")) {
      setError("Hệ thống đăng nhập Google OAuth chưa được cấu hình. Vui lòng liên hệ quản trị viên.");
      return;
    }

    let supabaseOrigin: string;
    try {
      const parsed = new URL(rawSupabaseUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Invalid protocol");
      }
      supabaseOrigin = parsed.origin;
    } catch {
      setError("Cấu hình NEXT_PUBLIC_SUPABASE_URL không hợp lệ. Vui lòng liên hệ quản trị viên.");
      return;
    }

    setLoading(true);
    try {
      const { verifier, challenge } = await createPkcePair();
      sessionStorage.setItem("binh_an_pkce_verifier", verifier);
      sessionStorage.setItem("binh_an_oauth_next", nextPath);
      const redirectTo = `${window.location.origin}/auth/callback`;
      const authUrl =
        `${supabaseOrigin}/auth/v1/authorize?provider=google` +
        `&redirect_to=${encodeURIComponent(redirectTo)}` +
        `&code_challenge=${encodeURIComponent(challenge)}` +
        `&code_challenge_method=S256` +
        `&prompt=select_account`;
      window.location.href = authUrl;
    } catch {
      setError("Không thể khởi tạo phiên đăng nhập Google OAuth.");
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px 16px",
        background: "linear-gradient(180deg, #F8FAFC 0%, #EEF2F6 100%)",
      }}
    >
      <div
        className="card"
        style={{
          maxWidth: 440,
          width: "100%",
          padding: "36px 28px 28px",
          borderRadius: 20,
          border: "1px solid #E5E7EB",
          boxShadow: "0 14px 36px rgba(15, 23, 42, 0.07), 0 2px 6px rgba(15, 23, 42, 0.03)",
          display: "flex",
          flexDirection: "column",
          gap: 24,
        }}
      >
        <div style={{ textAlign: "center" }}>
          <div className="auth-logo-box">
            <img
              src="/logo-binhan.png"
              alt="Azaria Binh An"
              style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }}
            />
          </div>

          <h1
            style={{
              margin: "0 0 8px",
              fontSize: 24,
              lineHeight: 1.25,
              letterSpacing: "-0.02em",
              color: "#7A1C24",
              fontWeight: 800,
            }}
          >
            Azaria Binh An
          </h1>

          <p
            style={{
              margin: "0 auto",
              maxWidth: 340,
              fontSize: 13.5,
              lineHeight: 1.55,
              color: "#4B5563",
            }}
          >
            Khu vực truy cập nội bộ — Vui lòng đăng nhập bằng tài khoản đã được cấp quyền.
          </p>
        </div>

        <button
          type="button"
          className="btn btn-primary google-signin-btn"
          disabled={loading}
          onClick={handleGoogleOAuth}
        >
          <GoogleIcon />
          <span className="google-signin-label">
            {loading ? "Đang chuyển hướng Google..." : "Đăng nhập bằng Google (Gmail )"}
          </span>
        </button>

        {error && (
          <div
            style={{
              padding: 10,
              borderRadius: 10,
              background: "#fff1f2",
              border: "1px solid #fecdd3",
              color: "#be123c",
              fontSize: 12.5,
              textAlign: "center",
            }}
          >
            {error}
          </div>
        )}

        <footer
          style={{
            borderTop: "1px solid #F1F5F9",
            paddingTop: 16,
            textAlign: "center",
            fontSize: 12,
            color: "#6B7280",
          }}
        >
          © 2026 Azaria Bình An. Tất cả quyền được bảo lưu.
        </footer>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div style={{ padding: 32, textAlign: "center" }}>Đang tải trang đăng nhập...</div>}>
      <LoginFormContent />
    </Suspense>
  );
}
