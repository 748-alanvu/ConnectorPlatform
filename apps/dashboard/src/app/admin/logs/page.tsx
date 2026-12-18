"use client";

import { useEffect, useState } from "react";

interface AuditLogItem {
  id: string;
  actor_type: string;
  actor_id: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  correlation_id: string | null;
  parent_correlation_id: string | null;
  changes: Record<string, unknown> | null;
  created_at: string;
}

export default function LogsScreen() {
  const [logs, setLogs] = useState<AuditLogItem[]>([]);
  const [correlationId, setCorrelationId] = useState("");

  async function load() {
    const params = new URLSearchParams();
    if (correlationId) params.set("correlation_id", correlationId);
    const res = await fetch(`/api/admin/proxy/v1/audit-logs?${params.toString()}`);
    if (res.ok) {
      const body = (await res.json()) as { data?: AuditLogItem[] };
      setLogs(body.data ?? []);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>7. Logs &amp; Audit Trail</h1>
      <div className="card" style={{ display: "flex", gap: 10 }}>
        <input
          className="input"
          placeholder="Filter by Correlation ID / Parent Correlation ID"
          value={correlationId}
          onChange={(e) => setCorrelationId(e.target.value)}
        />
        <button className="btn" type="button" onClick={load}>
          Filter
        </button>
      </div>
      <div className="card">
        <table className="table">
          <thead>
            <tr>
              <th>Time</th>
              <th>Action</th>
              <th>Resource</th>
              <th>Correlation / Parent</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {logs.map((row) => (
              <tr key={row.id}>
                <td>{new Date(row.created_at).toLocaleString()}</td>
                <td><code>{row.action}</code></td>
                <td>{row.resource_type}</td>
                <td>
                  <code>{row.correlation_id ?? "—"}</code>
                  {row.parent_correlation_id ? (
                    <div style={{ fontSize: 11, color: "var(--muted)" }}>
                      parent: {row.parent_correlation_id}
                    </div>
                  ) : null}
                </td>
                <td>
                  <code style={{ fontSize: 11 }}>{JSON.stringify(row.changes ?? {})}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
