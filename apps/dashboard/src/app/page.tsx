/**
 * Public Service Overview Page (DEC-012 compliant — public tenant/API summary only).
 */
export default function PublicHomePage() {
  return (
    <main style={{ maxWidth: 760, margin: "64px auto", padding: "0 20px" }}>
      <div className="card">
        <h1 style={{ marginTop: 0 }}>Connector Platform V2.0</h1>
        <p style={{ color: "var(--muted)", lineHeight: 1.6 }}>
          Independent Integration Middleware normalizing Business Channel Webhooks (Zalo OA,
          Facebook Fanpage, TikTok for Business) into a Multi-Tenant Canonical Event API.
        </p>
        <ul style={{ color: "var(--muted)", lineHeight: 1.8 }}>
          <li>REST API Base: <code>/v1</code> (Bearer Tenant API Key)</li>
          <li>Liveness Probe: <code>GET /healthz</code></li>
          <li>Readiness Probe: <code>GET /readyz</code></li>
          <li>Event Schema Version: <code>2.0</code> (At-Least-Once + 2-Layer Idempotency)</li>
        </ul>
      </div>
    </main>
  );
}
