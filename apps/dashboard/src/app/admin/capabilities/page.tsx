"use client";

import { useEffect, useState } from "react";

interface ProviderCapRow {
  messaging: string;
  leads: string;
  implementation_mode: string;
}

export default function CapabilitiesScreen() {
  const [providers, setProviders] = useState<Record<string, ProviderCapRow>>({});

  useEffect(() => {
    void fetch("/api/admin/proxy/v1/providers/capabilities")
      .then((r) => (r.ok ? r.json() : { providers: {} }))
      .then((b: { providers?: Record<string, ProviderCapRow> }) => setProviders(b.providers ?? {}));
  }, []);

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>3. Provider Capabilities Matrix</h1>
      <div className="card">
        <table className="table">
          <thead>
            <tr>
              <th>Provider</th>
              <th>Messaging Capability</th>
              <th>Leads Capability</th>
              <th>PoC Implementation Mode</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(providers).map(([name, cap]) => (
              <tr key={name}>
                <td style={{ fontWeight: 600, textTransform: "capitalize" }}>{name}</td>
                <td><span className="badge">{cap.messaging}</span></td>
                <td><span className="badge">{cap.leads}</span></td>
                <td><span className="badge badge-warn">{cap.implementation_mode}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
