"use client";

import { useEffect, useState } from "react";

interface EventExplorerItem {
  provider_event_id: string;
  provider: string;
  signature_status: string;
  ingestion_status: string;
  correlation_id: string | null;
  event_type: string | null;
  raw_payload: Record<string, unknown>;
  canonical_payload: Record<string, unknown> | null;
  created_at: string;
}

export default function EventExplorerScreen() {
  const [events, setEvents] = useState<EventExplorerItem[]>([]);
  const [selected, setSelected] = useState<EventExplorerItem | null>(null);
  const [providerFilter, setProviderFilter] = useState("");
  const [correlationFilter, setCorrelationFilter] = useState("");

  async function load() {
    const params = new URLSearchParams();
    if (providerFilter) params.set("provider", providerFilter);
    if (correlationFilter) params.set("correlation_id", correlationFilter);
    const res = await fetch(`/api/admin/proxy/v1/events?${params.toString()}`);
    if (res.ok) {
      const body = (await res.json()) as { data?: EventExplorerItem[] };
      const list = body.data ?? [];
      setEvents(list);
      if (list[0] && !selected) setSelected(list[0]);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>4. Event Explorer — Raw vs Canonical</h1>
      <div className="card" style={{ display: "flex", gap: 10 }}>
        <select
          className="select"
          style={{ maxWidth: 180 }}
          value={providerFilter}
          onChange={(e) => setProviderFilter(e.target.value)}
        >
          <option value="">All Providers</option>
          <option value="zalo">Zalo OA</option>
          <option value="facebook">Facebook</option>
          <option value="tiktok">TikTok</option>
          <option value="manual">Manual Capture</option>
        </select>
        <input
          className="input"
          placeholder="Filter by Correlation ID"
          value={correlationFilter}
          onChange={(e) => setCorrelationFilter(e.target.value)}
        />
        <button className="btn" type="button" onClick={load}>
          Search
        </button>
      </div>

      <div className="card">
        <table className="table">
          <thead>
            <tr>
              <th>Provider</th>
              <th>Event Type</th>
              <th>Correlation ID</th>
              <th>Signature / Status</th>
              <th>Inspect</th>
            </tr>
          </thead>
          <tbody>
            {events.map((ev) => (
              <tr key={ev.provider_event_id}>
                <td>{ev.provider}</td>
                <td><code>{ev.event_type ?? "pending"}</code></td>
                <td><code>{ev.correlation_id ?? "—"}</code></td>
                <td>
                  <span className="badge">{ev.signature_status}</span>{" "}
                  <span className="badge badge-ok">{ev.ingestion_status}</span>
                </td>
                <td>
                  <button
                    className="btn btn-secondary"
                    type="button"
                    onClick={() => setSelected(ev)}
                  >
                    Compare
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selected ? (
        <div className="grid-2">
          <div className="card">
            <h3 style={{ marginTop: 0 }}>Raw Provider Event</h3>
            <pre className="json">{JSON.stringify(selected.raw_payload, null, 2)}</pre>
          </div>
          <div className="card">
            <h3 style={{ marginTop: 0 }}>Canonical Event (v2.0)</h3>
            <pre className="json">
              {JSON.stringify(selected.canonical_payload ?? { status: "not_normalized_yet" }, null, 2)}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}
