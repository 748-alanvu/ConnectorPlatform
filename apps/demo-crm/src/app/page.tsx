"use client";

import { useCallback, useEffect, useState } from "react";

import type { DemoCrmLeadItem, DemoCrmMessageItem, DemoCrmState } from "@/lib/crm-store";

type TabKey = "inbox" | "leads" | "capture";

export default function DemoCrmPage() {
  const [tab, setTab] = useState<TabKey>("inbox");
  const [snapshot, setSnapshot] = useState<DemoCrmState>({
    messages: [],
    leads: [],
    deliveries_received: 0,
    rejected_signatures: 0,
  });
  const [loading, setLoading] = useState(false);

  // Reply state
  const [selectedMsg, setSelectedMsg] = useState<DemoCrmMessageItem | null>(null);
  const [replyText, setReplyText] = useState("");
  const [replyResult, setReplyResult] = useState<string>("");

  // Quick Capture (MANUAL_CAPTURE, OQ-13) state
  const [capturedBy, setCapturedBy] = useState("sales.rep@demo-crm.local");
  const [sourceHint, setSourceHint] = useState("zalo_personal_manual");
  const [displayName, setDisplayName] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [phoneVerified, setPhoneVerified] = useState(false);
  const [email, setEmail] = useState("");
  const [emailVerified, setEmailVerified] = useState(false);
  const [interestedProduct, setInterestedProduct] = useState("");
  const [notes, setNotes] = useState("");
  const [capturedAt, setCapturedAt] = useState<string | null>(null);
  const [reviewConfirmed, setReviewConfirmed] = useState(false);
  const [captureResult, setCaptureResult] = useState<string>("");

  const refreshEvents = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/events", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as DemoCrmState;
        setSnapshot(data);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshEvents();
    const timer = setInterval(() => {
      void refreshEvents();
    }, 5000);
    return () => clearInterval(timer);
  }, [refreshEvents]);

  async function handleSendReply(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedMsg?.connection_id || !selectedMsg?.conversation_id || !replyText.trim()) {
      setReplyResult("Select a message with connection_id & conversation_id and enter reply text.");
      return;
    }
    setReplyResult("Sending outbound reply via /v1/messages...");
    const res = await fetch("/api/reply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        connection_id: selectedMsg.connection_id,
        conversation_id: selectedMsg.conversation_id,
        text: replyText.trim(),
      }),
    });
    const text = await res.text();
    setReplyResult(`HTTP ${res.status}\n${text}`);
    if (res.ok) {
      setReplyText("");
    }
  }

  function handlePrepareReview(e: React.FormEvent) {
    e.preventDefault();
    if (!displayName.trim() || !capturedBy.trim()) {
      setCaptureResult("captured_by and display_name are required.");
      return;
    }
    setCapturedAt(new Date().toISOString());
    setReviewConfirmed(false);
    setCaptureResult("");
  }

  async function handleConfirmAndSubmit() {
    if (!capturedAt || !reviewConfirmed) {
      setCaptureResult("Human Review & Confirm checkbox is mandatory before submitting MANUAL_CAPTURE.");
      return;
    }
    const confirmedAt = new Date().toISOString();
    setCaptureResult("Submitting confirmed MANUAL_CAPTURE event...");

    const payload: Record<string, unknown> = {
      captured_by: capturedBy.trim(),
      captured_at: capturedAt,
      confirmed_at: confirmedAt,
      source_channel_hint: sourceHint.trim() || undefined,
      display_name: displayName.trim(),
      phone_verified: phoneVerified,
      email_verified: emailVerified,
      interested_product: interestedProduct.trim() || undefined,
      notes: notes.trim() || undefined,
    };
    if (phoneNumber.trim()) {
      payload.phone_number = phoneNumber.trim();
    }
    if (email.trim()) {
      payload.email = email.trim();
    }

    const res = await fetch("/api/manual-capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    setCaptureResult(`HTTP ${res.status}\n${text}`);
    if (res.ok) {
      setCapturedAt(null);
      setReviewConfirmed(false);
      setDisplayName("");
      setPhoneNumber("");
      setEmail("");
      setInterestedProduct("");
      setNotes("");
      void refreshEvents();
    }
  }

  return (
    <main className="container">
      <header className="header">
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>Demo CRM Consumer</h1>
          <p style={{ margin: "4px 0 0", color: "var(--muted)", fontSize: 13 }}>
            Independent consumer app (Vercel) — receives Connector Platform HMAC-SHA256 webhooks &amp; replies via REST API
          </p>
        </div>
        <button className="btn btn-secondary" onClick={() => void refreshEvents()} disabled={loading}>
          {loading ? "Refreshing..." : "Refresh"}
        </button>
      </header>

      <section className="stats">
        <div className="card" style={{ marginBottom: 0 }}>
          <div className="label">Deliveries Verified (HMAC)</div>
          <div style={{ fontSize: 24, fontWeight: 700 }}>{snapshot.deliveries_received}</div>
        </div>
        <div className="card" style={{ marginBottom: 0 }}>
          <div className="label">Rejected Signatures</div>
          <div style={{ fontSize: 24, fontWeight: 700, color: "var(--err)" }}>
            {snapshot.rejected_signatures}
          </div>
        </div>
        <div className="card" style={{ marginBottom: 0 }}>
          <div className="label">Inbox Messages</div>
          <div style={{ fontSize: 24, fontWeight: 700 }}>{snapshot.messages.length}</div>
        </div>
        <div className="card" style={{ marginBottom: 0 }}>
          <div className="label">Captured Leads</div>
          <div style={{ fontSize: 24, fontWeight: 700 }}>{snapshot.leads.length}</div>
        </div>
      </section>

      <nav className="tabs">
        <button
          className={`tab ${tab === "inbox" ? "tab-active" : ""}`}
          onClick={() => setTab("inbox")}
        >
          Inbox Messages ({snapshot.messages.length})
        </button>
        <button
          className={`tab ${tab === "leads" ? "tab-active" : ""}`}
          onClick={() => setTab("leads")}
        >
          Leads ({snapshot.leads.length})
        </button>
        <button
          className={`tab ${tab === "capture" ? "tab-active" : ""}`}
          onClick={() => setTab("capture")}
        >
          Quick Capture (MANUAL_CAPTURE)
        </button>
      </nav>

      {tab === "inbox" && (
        <div className="grid-2">
          <section className="card">
            <h2 style={{ marginTop: 0, fontSize: 16 }}>Inbound Messages</h2>
            {snapshot.messages.length === 0 ? (
              <p style={{ color: "var(--muted)", fontSize: 13 }}>
                No canonical messages received yet. Point a Connector Platform webhook subscription to{" "}
                <code>/api/connector-webhook</code>.
              </p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th>Contact</th>
                    <th>Message</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.messages.map((m) => (
                    <tr key={m.event_id}>
                      <td>
                        <span className="badge badge-ok">{m.provider}</span>
                      </td>
                      <td>
                        <div>{m.sender_name ?? "Unknown"}</div>
                        <div style={{ fontSize: 11, color: "var(--muted)" }}>
                          contact_id: {m.contact_id ?? "—"}
                        </div>
                      </td>
                      <td>{m.text}</td>
                      <td>
                        <button
                          className="btn btn-secondary"
                          onClick={() => setSelectedMsg(m)}
                        >
                          Reply
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="card">
            <h2 style={{ marginTop: 0, fontSize: 16 }}>Outbound Reply (POST /v1/messages)</h2>
            {selectedMsg ? (
              <form onSubmit={(e) => void handleSendReply(e)}>
                <div className="field">
                  <div className="label">Selected Thread</div>
                  <div style={{ fontSize: 12, color: "var(--muted)" }}>
                    Provider: <strong>{selectedMsg.provider}</strong> | Connection:{" "}
                    <code>{selectedMsg.connection_id ?? "—"}</code> | Conversation:{" "}
                    <code>{selectedMsg.conversation_id ?? "—"}</code>
                  </div>
                </div>
                <div className="field">
                  <label className="label" htmlFor="reply-text">
                    Reply Text
                  </label>
                  <textarea
                    id="reply-text"
                    className="textarea"
                    rows={4}
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    placeholder="Type reply message..."
                  />
                </div>
                <button className="btn" type="submit">
                  Send Reply with Idempotency-Key
                </button>
              </form>
            ) : (
              <p style={{ color: "var(--muted)", fontSize: 13 }}>
                Select a message from the left list to reply via Connector Platform Outbound Command API.
              </p>
            )}
            {replyResult && (
              <pre className="json" style={{ marginTop: 12 }}>
                {replyResult}
              </pre>
            )}
          </section>
        </div>
      )}

      {tab === "leads" && (
        <section className="card">
          <h2 style={{ marginTop: 0, fontSize: 16 }}>Inbound &amp; Manually Captured Leads</h2>
          {snapshot.leads.length === 0 ? (
            <p style={{ color: "var(--muted)", fontSize: 13 }}>No leads received yet.</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Lead &amp; Contact ID</th>
                  <th>Phone / Email</th>
                  <th>Product</th>
                  <th>Audit Metadata</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.leads.map((lead: DemoCrmLeadItem) => (
                  <tr key={lead.event_id}>
                    <td>
                      <span
                        className={`badge ${
                          lead.source_type === "MANUAL_CAPTURE" ? "badge-manual" : "badge-ok"
                        }`}
                      >
                        {lead.provider} / {lead.source_type}
                      </span>
                    </td>
                    <td>
                      <div>
                        <strong>{lead.display_name}</strong>
                      </div>
                      <div style={{ fontSize: 11, color: "var(--muted)" }}>
                        contact_id: {lead.contact_id ?? "—"}
                      </div>
                    </td>
                    <td>
                      <div>{lead.phone_number ?? "—"}</div>
                      <div style={{ fontSize: 11, color: "var(--muted)" }}>
                        {lead.email ?? "—"}
                      </div>
                    </td>
                    <td>{lead.interested_product ?? "—"}</td>
                    <td style={{ fontSize: 11, color: "var(--muted)" }}>
                      {lead.captured_by ? (
                        <>
                          <div>captured_by: {lead.captured_by}</div>
                          <div>captured_at: {lead.captured_at}</div>
                          <div>confirmed_at: {lead.confirmed_at}</div>
                        </>
                      ) : (
                        <div>occurred_at: {lead.occurred_at}</div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {tab === "capture" && (
        <section className="card">
          <h2 style={{ marginTop: 0, fontSize: 16 }}>
            Quick Capture Form (Semi-Manual Ingestion — MANUAL_CAPTURE)
          </h2>
          <p style={{ color: "var(--muted)", fontSize: 13, marginTop: 0 }}>
            Compliant capture workflow for personal/offline channels: zero automation or scraping, mandatory
            human <strong>Review &amp; Confirm</strong> audit trail (<code>captured_by</code>,{" "}
            <code>captured_at</code>, <code>confirmed_at</code>), and strict Anti-False-Merge.
          </p>

          <form onSubmit={handlePrepareReview}>
            <div className="grid-2">
              <div className="field">
                <label className="label" htmlFor="mc-captured-by">
                  Captured By (Staff Email/ID) *
                </label>
                <input
                  id="mc-captured-by"
                  className="input"
                  value={capturedBy}
                  onChange={(e) => setCapturedBy(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="label" htmlFor="mc-source">
                  Source Channel Hint
                </label>
                <select
                  id="mc-source"
                  className="select"
                  value={sourceHint}
                  onChange={(e) => setSourceHint(e.target.value)}
                >
                  <option value="zalo_personal_manual">Zalo Personal (Manual)</option>
                  <option value="facebook_personal_manual">Facebook Personal (Manual)</option>
                  <option value="tiktok_dm_manual">TikTok DM (Manual)</option>
                  <option value="offline_walkin">Offline / Phone Call</option>
                </select>
              </div>
              <div className="field">
                <label className="label" htmlFor="mc-name">
                  Customer Display Name *
                </label>
                <input
                  id="mc-name"
                  className="input"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Nguyễn Văn A"
                  required
                />
              </div>
              <div className="field">
                <label className="label" htmlFor="mc-product">
                  Interested Product
                </label>
                <input
                  id="mc-product"
                  className="input"
                  value={interestedProduct}
                  onChange={(e) => setInterestedProduct(e.target.value)}
                  placeholder="Enterprise CRM Package"
                />
              </div>
              <div className="field">
                <label className="label" htmlFor="mc-phone">
                  Phone Number
                </label>
                <input
                  id="mc-phone"
                  className="input"
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                  placeholder="+84901234567"
                />
                <label style={{ fontSize: 12, display: "inline-flex", gap: 6, marginTop: 6 }}>
                  <input
                    type="checkbox"
                    checked={phoneVerified}
                    onChange={(e) => setPhoneVerified(e.target.checked)}
                  />
                  Phone explicitly verified by customer (enables safe contact merge)
                </label>
              </div>
              <div className="field">
                <label className="label" htmlFor="mc-email">
                  Email
                </label>
                <input
                  id="mc-email"
                  type="email"
                  className="input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="customer@example.com"
                />
                <label style={{ fontSize: 12, display: "inline-flex", gap: 6, marginTop: 6 }}>
                  <input
                    type="checkbox"
                    checked={emailVerified}
                    onChange={(e) => setEmailVerified(e.target.checked)}
                  />
                  Email explicitly verified by customer
                </label>
              </div>
            </div>
            <div className="field">
              <label className="label" htmlFor="mc-notes">
                Notes
              </label>
              <textarea
                id="mc-notes"
                className="textarea"
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>

            <button className="btn btn-secondary" type="submit">
              Step 1: Prepare Review
            </button>
          </form>

          {capturedAt && (
            <div
              className="card"
              style={{ marginTop: 16, background: "#fefce8", borderColor: "#fde047" }}
            >
              <h3 style={{ marginTop: 0, fontSize: 15 }}>Step 2: Mandatory Review &amp; Confirm</h3>
              <p style={{ fontSize: 13, margin: "4px 0 8px" }}>
                <strong>Display Name:</strong> {displayName} | <strong>Phone:</strong>{" "}
                {phoneNumber || "—"} ({phoneVerified ? "verified" : "unverified"}) |{" "}
                <strong>Captured By:</strong> {capturedBy} | <strong>Captured At:</strong>{" "}
                <code>{capturedAt}</code>
              </p>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, marginBottom: 12 }}>
                <input
                  type="checkbox"
                  checked={reviewConfirmed}
                  onChange={(e) => setReviewConfirmed(e.target.checked)}
                />
                I confirm I manually reviewed the customer details above and authorize creating a{" "}
                <code>MANUAL_CAPTURE</code> lead event.
              </label>
              <button
                className="btn"
                type="button"
                disabled={!reviewConfirmed}
                onClick={() => void handleConfirmAndSubmit()}
              >
                Confirm &amp; Submit to Connector Platform
              </button>
            </div>
          )}

          {captureResult && (
            <pre className="json" style={{ marginTop: 12 }}>
              {captureResult}
            </pre>
          )}
        </section>
      )}
    </main>
  );
}
