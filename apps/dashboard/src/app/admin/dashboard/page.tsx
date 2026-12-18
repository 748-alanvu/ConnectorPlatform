"use client";

import { useEffect, useState } from "react";

interface MetricsPayload {
  connections: {
    total: number;
    active: number;
    degraded: number;
    reauthorization_required: number;
    disconnected: number;
  };
  events_24h: {
    provider_events: number;
    canonical_events: number;
  };
  queue_and_dlq: {
    pending_deliveries: number;
    retrying_deliveries: number;
    open_dlq_jobs: number;
  };
  runtime: {
    uptime_seconds: number;
    memory: { rss_mb: number; heap_used_mb: number; heap_total_mb: number };
  };
}

export default function DashboardScreen() {
  const [metrics, setMetrics] = useState<MetricsPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    setError(null);
    const res = await fetch("/api/admin/proxy/v1/metrics");
    if (!res.ok) {
      setError(`Failed to load /v1/metrics (HTTP ${res.status})`);
      return;
    }
    setMetrics((await res.json()) as MetricsPayload);
  }

  useEffect(() => {
    void refresh();
  }, []);

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h1 style={{ marginTop: 0 }}>1. Dashboard — System Health &amp; Telemetry</h1>
        <button className="btn btn-secondary" type="button" onClick={refresh}>
          Refresh
        </button>
      </div>
      {error ? <div className="card" style={{ color: "var(--err)" }}>{error}</div> : null}
      <div className="grid-4">
        <div className="card">
          <div style={{ color: "var(--muted)", fontSize: 12 }}>Active Connections</div>
          <div style={{ fontSize: 26, fontWeight: 700 }}>{metrics?.connections.active ?? "—"}</div>
          <div style={{ fontSize: 12, color: "var(--warn)" }}>
            Reauth/Degraded:{" "}
            {(metrics?.connections.reauthorization_required ?? 0) +
              (metrics?.connections.degraded ?? 0)}
          </div>
        </div>
        <div className="card">
          <div style={{ color: "var(--muted)", fontSize: 12 }}>Events (24h)</div>
          <div style={{ fontSize: 26, fontWeight: 700 }}>
            {metrics?.events_24h.canonical_events ?? "—"}
          </div>
          <div style={{ fontSize: 12, color: "var(--muted)" }}>
            Raw ingested: {metrics?.events_24h.provider_events ?? "—"}
          </div>
        </div>
        <div className="card">
          <div style={{ color: "var(--muted)", fontSize: 12 }}>Open DLQ Jobs</div>
          <div style={{ fontSize: 26, fontWeight: 700 }}>
            {metrics?.queue_and_dlq.open_dlq_jobs ?? "—"}
          </div>
          <div style={{ fontSize: 12, color: "var(--muted)" }}>
            Retrying deliveries: {metrics?.queue_and_dlq.retrying_deliveries ?? "—"}
          </div>
        </div>
        <div className="card">
          <div style={{ color: "var(--muted)", fontSize: 12 }}>Server RAM (VM Budget &lt; 600 MB)</div>
          <div style={{ fontSize: 26, fontWeight: 700 }}>
            {metrics ? `${metrics.runtime.memory.rss_mb} MB` : "—"}
          </div>
          <div style={{ fontSize: 12, color: "var(--muted)" }}>
            Heap used: {metrics ? `${metrics.runtime.memory.heap_used_mb} MB` : "—"}
          </div>
        </div>
      </div>
    </div>
  );
}
