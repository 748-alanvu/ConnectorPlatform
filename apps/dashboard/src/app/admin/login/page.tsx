"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

export default function SysAdminLoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("sysadmin@connector.internal");
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, passphrase }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        setError(body.error?.message ?? "Authentication failed.");
        return;
      }
      router.push("/admin/dashboard");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main style={{ maxWidth: 420, margin: "80px auto", padding: "0 16px" }}>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Connector Console — /admin</h2>
        <p style={{ color: "var(--muted)", fontSize: 13 }}>
          Restricted Developer &amp; Operations Portal (SysAdmin session required).
        </p>
        <form onSubmit={onSubmit} style={{ display: "grid", gap: 12 }}>
          <label>
            <div style={{ fontSize: 12, marginBottom: 4 }}>Email</div>
            <input
              className="input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </label>
          <label>
            <div style={{ fontSize: 12, marginBottom: 4 }}>Passphrase</div>
            <input
              className="input"
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              required
            />
          </label>
          {error ? <div style={{ color: "var(--err)", fontSize: 13 }}>{error}</div> : null}
          <button className="btn" type="submit" disabled={loading}>
            {loading ? "Signing in..." : "Sign In"}
          </button>
        </form>
      </div>
    </main>
  );
}
