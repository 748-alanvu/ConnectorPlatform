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
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#FFFFFF"
        d="M21.35 11.1h-9.18v2.92h5.27c-.23 1.48-1.71 4.35-5.27 4.35-3.17 0-5.76-2.62-5.76-5.87s2.59-5.87 5.76-5.87c1.81 0 3.02.77 3.71 1.43l2.53-2.44C16.79 4.1 14.69 3.2 12.17 3.2 7.1 3.2 3 7.3 3 12.5s4.1 9.3 9.17 9.3c5.29 0 8.8-3.72 8.8-8.96 0-.6-.06-1.06-.16-1.74z"
      />
    </svg>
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
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "");
    if (!supabaseUrl || supabaseUrl.includes("<project-ref>")) {
      setError("Hệ thống đăng nhập Google OAuth chưa được cấu hình. Vui lòng liên hệ quản trị viên.");
      return;
    }

    setLoading(true);
    try {
      const { verifier, challenge } = await createPkcePair();
      sessionStorage.setItem("binh_an_pkce_verifier", verifier);
      sessionStorage.setItem("binh_an_oauth_next", nextPath);
      const redirectTo = `${window.location.origin}/auth/callback`;
      const authUrl =
        `${supabaseUrl}/auth/v1/authorize?provider=google` +
        `&redirect_to=${encodeURIComponent(redirectTo)}` +
        `&code_challenge=${encodeURIComponent(challenge)}` +
        `&code_challenge_method=S256` +
        `&query_params=${encodeURIComponent("prompt=select_account")}`;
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
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "#F4F6F9",
      }}
    >
      <div
        className="card"
        style={{
          maxWidth: 420,
          width: "100%",
          padding: 32,
          display: "flex",
          flexDirection: "column",
          gap: 20,
        }}
      >
        <div style={{ textAlign: "center" }}>
          <img
            src="/logo-binhan.png"
            alt="Kho Xưởng Bình An"
            style={{ width: 72, height: 72, objectFit: "contain", margin: "0 auto 12px", display: "block" }}
          />
          <h1 style={{ margin: 0, fontSize: 22, color: "#7A1C24", fontWeight: 800 }}>
            Kho Xưởng Bình An
          </h1>
        </div>

        <button
          type="button"
          className="btn btn-primary"
          style={{
            width: "100%",
            minHeight: 48,
            fontSize: 14.5,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 10,
          }}
          disabled={loading}
          onClick={handleGoogleOAuth}
        >
          <GoogleIcon />
          <span>{loading ? "Đang chuyển hướng Google..." : "Đăng nhập bằng Google (Gmail )"}</span>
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
