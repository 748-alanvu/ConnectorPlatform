"use client";

import { useEffect, useState, type FormEvent } from "react";

interface ConnectionItem {
  id: string;
  provider: string;
  account_identifier: string;
  status: string;
  created_at: string;
}

export default function ConnectionsScreen() {
  const [items, setItems] = useState<ConnectionItem[]>([]);
  const [provider, setProvider] = useState<"zalo" | "facebook" | "tiktok">("zalo");
  const [accountId, setAccountId] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  async function load() {
    const res = await fetch("/api/admin/proxy/v1/connections");
    if (res.ok) {
      const body = (await res.json()) as { data?: ConnectionItem[] };
      setItems(body.data ?? []);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    setMessage(null);
    const res = await fetch("/api/admin/proxy/v1/connections", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider,
        account_identifier: accountId,
        credentials: {
          access_token: accessToken,
          ...(webhookSecret ? { webhook_secret: webhookSecret } : {}),
        },
      }),
    });
    if (res.ok) {
      setAccountId("");
      setAccessToken("");
      setWebhookSecret("");
      setMessage("Connection created & credentials encrypted (AES-256-GCM).");
      await load();
    } else {
      setMessage(`Create failed (HTTP ${res.status})`);
    }
  }

  async function onReconnect(id: string) {
    const newToken = window.prompt("Enter refreshed access_token:");
    if (!newToken) return;
    const res = await fetch(`/api/admin/proxy/v1/connections/${id}/reconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentials: { access_token: newToken } }),
    });
    setMessage(res.ok ? `Connection ${id} reconnected.` : `Reconnect failed (${res.status})`);
    await load();
  }

  async function onDisconnect(id: string) {
    const res = await fetch(`/api/admin/proxy/v1/connections/${id}/disconnect`, {
      method: "POST",
    });
    setMessage(res.ok ? `Connection ${id} disconnected.` : `Disconnect failed (${res.status})`);
    await load();
  }

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>2. Connections Management</h1>
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Register Provider Connection</h3>
        <form onSubmit={onCreate} className="grid-4">
          <select
            className="select"
            value={provider}
            onChange={(e) => setProvider(e.target.value as "zalo" | "facebook" | "tiktok")}
          >
            <option value="zalo">Zalo OA</option>
            <option value="facebook">Facebook Fanpage</option>
            <option value="tiktok">TikTok Business</option>
          </select>
          <input
            className="input"
            placeholder="OA / Page / Advertiser ID"
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            required
          />
          <input
            className="input"
            type="password"
            placeholder="Access Token (encrypted at rest)"
            value={accessToken}
            onChange={(e) => setAccessToken(e.target.value)}
            required
          />
          <input
            className="input"
            type="password"
            placeholder="Webhook Secret (optional)"
            value={webhookSecret}
            onChange={(e) => setWebhookSecret(e.target.value)}
          />
          <button className="btn" type="submit">
            Create Connection
          </button>
        </form>
        {message ? <div style={{ marginTop: 10, fontSize: 13 }}>{message}</div> : null}
      </div>

      <div className="card">
        <table className="table">
          <thead>
            <tr>
              <th>Provider</th>
              <th>Account Identifier</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {items.map((conn) => (
              <tr key={conn.id}>
                <td>{conn.provider}</td>
                <td><code>{conn.account_identifier}</code></td>
                <td>
                  <span
                    className={`badge ${conn.status === "active" ? "badge-ok" : conn.status === "disconnected" ? "badge-err" : "badge-warn"}`}
                  >
                    {conn.status}
                  </span>
                </td>
                <td style={{ display: "flex", gap: 8 }}>
                  <button
                    className="btn btn-secondary"
                    type="button"
                    onClick={() => void onReconnect(conn.id)}
                  >
                    Reconnect
                  </button>
                  <button
                    className="btn btn-danger"
                    type="button"
                    onClick={() => void onDisconnect(conn.id)}
                  >
                    Disconnect
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
