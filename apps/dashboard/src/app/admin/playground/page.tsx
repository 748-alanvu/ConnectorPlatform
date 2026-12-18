"use client";

import { useState, type FormEvent } from "react";

export default function ApiPlaygroundScreen() {
  const [connectionId, setConnectionId] = useState("");
  const [recipientId, setRecipientId] = useState("zalo_uid_demo");
  const [text, setText] = useState("Xin chào từ API Playground!");
  const [idempotencyKey, setIdempotencyKey] = useState(() => `cmd_${Date.now()}`);
  const [responseText, setResponseText] = useState<string>("");

  async function sendOutbound(e: FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/admin/proxy/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        connection_id: connectionId,
        recipient_id: recipientId,
        message_type: "text",
        content: { text },
      }),
    });
    const body = await res.json().catch(() => ({}));
    setResponseText(`HTTP ${res.status}\n${JSON.stringify(body, null, 2)}`);
  }

  async function fetchContacts() {
    const res = await fetch("/api/admin/proxy/v1/contacts?limit=20");
    const body = await res.json().catch(() => ({}));
    setResponseText(`HTTP ${res.status}\n${JSON.stringify(body, null, 2)}`);
  }

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>5. API Playground</h1>
      <div className="grid-2">
        <div className="card">
          <h3 style={{ marginTop: 0 }}>POST /v1/messages (Outbound Command)</h3>
          <form onSubmit={sendOutbound} style={{ display: "grid", gap: 10 }}>
            <input
              className="input"
              placeholder="Connection UUID"
              value={connectionId}
              onChange={(e) => setConnectionId(e.target.value)}
              required
            />
            <input
              className="input"
              placeholder="Recipient Provider User ID"
              value={recipientId}
              onChange={(e) => setRecipientId(e.target.value)}
              required
            />
            <input
              className="input"
              placeholder="Idempotency-Key"
              value={idempotencyKey}
              onChange={(e) => setIdempotencyKey(e.target.value)}
              required
            />
            <textarea
              className="textarea"
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <div style={{ display: "flex", gap: 10 }}>
              <button className="btn" type="submit">
                Send Outbound Command
              </button>
              <button className="btn btn-secondary" type="button" onClick={fetchContacts}>
                GET /v1/contacts
              </button>
            </div>
          </form>
        </div>

        <div className="card">
          <h3 style={{ marginTop: 0 }}>Response</h3>
          <pre className="json">{responseText || "Execute a request to inspect output."}</pre>
        </div>
      </div>
    </div>
  );
}
