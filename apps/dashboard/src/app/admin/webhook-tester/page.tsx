"use client";

import { useState, type FormEvent } from "react";

export default function WebhookTesterScreen() {
  const [connectionId, setConnectionId] = useState("");
  const [eventKind, setEventKind] = useState("user_send_text");
  const [signatureMode, setSignatureMode] = useState<"valid" | "bad_signature" | "tampered_body">(
    "valid",
  );
  const [count, setCount] = useState(1);
  const [resultText, setResultText] = useState("");

  async function onDispatch(e: FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/admin/proxy/v1/simulator/webhook-dispatch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        connection_id: connectionId,
        event_kind: eventKind,
        signature_mode: signatureMode,
        count,
      }),
    });
    const body = await res.json().catch(() => ({}));
    setResultText(`HTTP ${res.status}\n${JSON.stringify(body, null, 2)}`);
  }

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>6. Webhook Tester (Provider Simulator)</h1>
      <div className="grid-2">
        <div className="card">
          <form onSubmit={onDispatch} style={{ display: "grid", gap: 10 }}>
            <input
              className="input"
              placeholder="Connection UUID"
              value={connectionId}
              onChange={(e) => setConnectionId(e.target.value)}
              required
            />
            <select
              className="select"
              value={eventKind}
              onChange={(e) => setEventKind(e.target.value)}
            >
              <option value="user_send_text">Zalo: user_send_text</option>
              <option value="user_send_image">Zalo: user_send_image</option>
              <option value="follow">Zalo: follow</option>
              <option value="messenger_text">Facebook: messenger_text</option>
              <option value="leadgen">Facebook: leadgen</option>
              <option value="lead_generation">TikTok: lead_generation</option>
            </select>
            <select
              className="select"
              value={signatureMode}
              onChange={(e) =>
                setSignatureMode(e.target.value as "valid" | "bad_signature" | "tampered_body")
              }
            >
              <option value="valid">Valid Cryptographic Signature</option>
              <option value="bad_signature">Invalid Signature (Test SCN-06)</option>
              <option value="tampered_body">Tampered Raw Body (Test SCN-06)</option>
            </select>
            <input
              className="input"
              type="number"
              min={1}
              max={100}
              value={count}
              onChange={(e) => setCount(Number(e.target.value))}
            />
            <button className="btn" type="submit">
              Dispatch Simulated Webhook
            </button>
          </form>
        </div>

        <div className="card">
          <h3 style={{ marginTop: 0 }}>Ingestion Result</h3>
          <pre className="json">{resultText || "Dispatch a webhook to observe results."}</pre>
        </div>
      </div>
    </div>
  );
}
