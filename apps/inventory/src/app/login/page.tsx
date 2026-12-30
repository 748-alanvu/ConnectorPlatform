"use client";

import React, { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";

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

function LoginFormContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = searchParams.get("next") || "/";

  const [supabaseEnabled, setSupabaseEnabled] = useState(false);
  const [devEmail, setDevEmail] = useState("");
  const [devName, setDevName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => r.json())
      .then((res) => {
        setSupabaseEnabled(Boolean(res.data?.supabase_oauth_enabled));
        if (res.data?.authenticated && res.data?.user) {
          if (res.data.user.status === "ACTIVE") {
            router.replace(nextPath);
          } else {
            router.replace(`/pending-approval?next=${encodeURIComponent(nextPath)}`);
          }
        }
      })
      .catch(() => {});
  }, [nextPath, router]);

  const handleGoogleOAuth = async () => {
    setError(null);
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "");
    if (!supabaseUrl || !supabaseEnabled) {
      setError(
        "Supabase Google OAuth chưa được cấu hình (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY). Bạn có thể dùng khung Đăng nhập thử nghiệm Gmail bên dưới cho môi trường Dev/QC.",
      );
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

  const handleDevGmailSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/auth/oauth-sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dev_email: devEmail, dev_full_name: devName }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error?.message ?? "Đăng nhập thất bại.");
        setLoading(false);
        return;
      }
      if (json.data?.user?.status === "ACTIVE") {
        router.replace(nextPath);
      } else {
        router.replace(`/pending-approval?next=${encodeURIComponent(nextPath)}`);
      }
    } catch {
      setError("Lỗi kết nối máy chủ đăng nhập.");
      setLoading(false);
    }
  };

  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 20, background: "#F4F6F9" }}>
      <div className="card" style={{ maxWidth: 440, width: "100%", padding: 28, display: "flex", flexDirection: "column", gap: 18 }}>
        <div style={{ textAlign: "center" }}>
          <img
            src="/logo-binhan.png"
            alt="Kho Xưởng Bình An"
            style={{ width: 68, height: 68, objectFit: "contain", margin: "0 auto 10px", display: "block" }}
          />
          <h1 style={{ margin: 0, fontSize: 21, color: "#7A1C24", fontWeight: 800 }}>Kho Xưởng Bình An</h1>
          <p style={{ margin: "6px 0 0", fontSize: 13, color: "#4B5563" }}>
            Đăng nhập bằng Gmail cá nhân (Google OAuth). Tài khoản mới sẽ ở trạng thái chờ Admin phê duyệt và cấp quyền.
          </p>
        </div>

        <button
          className="btn btn-primary"
          style={{ width: "100%", minHeight: 46, fontSize: 14 }}
          disabled={loading}
          onClick={handleGoogleOAuth}
        >
          <span>G</span>
          <span>{loading ? "Đang chuyển hướng Google..." : "Đăng nhập bằng Google (Gmail cá nhân)"}</span>
        </button>

        {error && (
          <div style={{ padding: 10, borderRadius: 10, background: "#fff1f2", border: "1px solid #fecdd3", color: "#be123c", fontSize: 12.5 }}>
            {error}
          </div>
        )}

        {!supabaseEnabled && (
          <form onSubmit={handleDevGmailSignIn} style={{ borderTop: "1px solid #e2e8f0", paddingTop: 16, display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#475569" }}>
              Mô phỏng đăng nhập Gmail (Dev / QC Local — chưa gắn Supabase OAuth key)
            </div>
            <div>
              <label style={{ fontSize: 11.5, color: "#64748b" }}>Gmail cá nhân</label>
              <input
                type="email"
                required
                className="input"
                value={devEmail}
                onChange={(e) => setDevEmail(e.target.value)}
                placeholder="vd: nhanvien.moi@gmail.com hoặc ketoan@binhan.vn"
              />
            </div>
            <div>
              <label style={{ fontSize: 11.5, color: "#64748b" }}>Họ và tên hiển thị</label>
              <input
                type="text"
                className="input"
                value={devName}
                onChange={(e) => setDevName(e.target.value)}
                placeholder="VD: Nguyễn Thị Lan"
              />
            </div>
            <button type="submit" className="btn btn-emerald" disabled={loading} style={{ minHeight: 42 }}>
              Tiếp tục với Gmail này
            </button>
          </form>
        )}

        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#4B5563", paddingTop: 4 }}>
          <Link href="/" style={{ color: "#1B498E", fontWeight: 600 }}>← Web Admin</Link>
          <Link href="/pwa" style={{ color: "#1B498E", fontWeight: 600 }}>Mở PWA Mobile →</Link>
        </div>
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
