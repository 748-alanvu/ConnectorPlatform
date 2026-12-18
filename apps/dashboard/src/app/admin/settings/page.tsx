"use client";

import { useEffect, useState, type FormEvent } from "react";

interface ApiKeyItem {
  id: string;
  name: string;
  masked_key: string;
  status: string;
  created_at: string;
}

interface SubItem {
  id: string;
  target_url: string;
  subscribed_events: string[];
  is_active: boolean;
}

export default function DeveloperSettingsScreen() {
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [subs, setSubs] = useState<SubItem[]>([]);
  const [keyName, setKeyName] = useState("");
  const [targetUrl, setTargetUrl] = useState("");
  const [oneTimeSecret, setOneTimeSecret] = useState<string | null>(null);

  async function load() {
    const [kRes, sRes] = await Promise.all([
      fetch("/api/admin/proxy/v1/api-keys"),
      fetch("/api/admin/proxy/v1/webhook-subscriptions"),
    ]);
    if (kRes.ok) setKeys(((await kRes.json()) as { data?: ApiKeyItem[] }).data ?? []);
    if (sRes.ok) setSubs(((await sRes.json()) as { data?: SubItem[] }).data ?? []);
  }

  useEffect(() => {
    void load();
  }, []);

  async function createKey(e: FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/admin/proxy/v1/api-keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: keyName, scopes: ["*"] }),
    });
    if (res.ok) {
      const body = (await res.json()) as { api_key?: string };
      setOneTimeSecret(`New API Key (copy once): ${body.api_key ?? ""}`);
      setKeyName("");
      await load();
    }
  }

  async function revokeKey(id: string) {
    await fetch(`/api/admin/proxy/v1/api-keys/${id}/revoke`, { method: "POST" });
    await load();
  }

  async function createSub(e: FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/admin/proxy/v1/webhook-subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        target_url: targetUrl,
        subscribed_events: ["message.received", "lead.created", "contact.updated"],
      }),
    });
    if (res.ok) {
      const body = (await res.json()) as { signing_secret?: string };
      setOneTimeSecret(`New Webhook Signing Secret (copy once): ${body.signing_secret ?? ""}`);
      setTargetUrl("");
      await load();
    }
  }

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>9. Developer Settings — API Keys &amp; Consumer Webhooks</h1>
      {oneTimeSecret ? (
        <div className="card" style={{ borderColor: "var(--warn)" }}>
          <strong>{oneTimeSecret}</strong>
        </div>
      ) : null}

      <div className="grid-2">
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Tenant API Keys (Masked)</h3>
          <form onSubmit={createKey} style={{ display: "flex", gap: 8, marginBottom: 12 }}>
            <input
              className="input"
              placeholder="Key name (e.g. Demo CRM Production)"
              value={keyName}
              onChange={(e) => setKeyName(e.target.value)}
              required
            />
            <button className="btn" type="submit">
              Create
            </button>
          </form>
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Key</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id}>
                  <td>{k.name}</td>
                  <td><code>{k.masked_key}</code></td>
                  <td><span className="badge">{k.status}</span></td>
                  <td>
                    <button
                      className="btn btn-danger"
                      type="button"
                      disabled={k.status !== "active"}
                      onClick={() => void revokeKey(k.id)}
                    >
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="card">
          <h3 style={{ marginTop: 0 }}>Consumer Webhook Subscriptions</h3>
          <form onSubmit={createSub} style={{ display: "flex", gap: 8, marginBottom: 12 }}>
            <input
              className="input"
              type="url"
              placeholder="https://demo-crm.vercel.app/api/connector-webhook"
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              required
            />
            <button className="btn" type="submit">
              Subscribe
            </button>
          </form>
          <table className="table">
            <thead>
              <tr>
                <th>Target URL</th>
                <th>Events</th>
                <th>Active</th>
              </tr>
            </thead>
            <tbody>
              {subs.map((s) => (
                <tr key={s.id}>
                  <td><code>{s.target_url}</code></td>
                  <td>{s.subscribed_events.join(", ")}</td>
                  <td><span className="badge badge-ok">{String(s.is_active)}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
