"use client";

import { useEffect, useState } from "react";

interface DlqItem {
  id: string;
  queue_name: string;
  error_reason: string;
  stack_trace: string | null;
  retry_count: number;
  correlation_id: string | null;
  status: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export default function QueueDlqScreen() {
  const [jobs, setJobs] = useState<DlqItem[]>([]);
  const [feedback, setFeedback] = useState<string | null>(null);

  async function load() {
    const res = await fetch("/api/admin/proxy/v1/dlq");
    if (res.ok) {
      const body = (await res.json()) as { data?: DlqItem[] };
      setJobs(body.data ?? []);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function replay(id: string) {
    const res = await fetch(`/api/admin/proxy/v1/dlq/${id}/replay`, { method: "POST" });
    const body = (await res.json().catch(() => ({}))) as { correlation_id?: string };
    setFeedback(
      res.ok
        ? `Replayed job ${id} with new correlation_id=${body.correlation_id ?? ""}`
        : `Replay failed (HTTP ${res.status})`,
    );
    await load();
  }

  async function discard(id: string) {
    const res = await fetch(`/api/admin/proxy/v1/dlq/${id}/discard`, { method: "POST" });
    setFeedback(res.ok ? `Discarded job ${id}` : `Discard failed (HTTP ${res.status})`);
    await load();
  }

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>8. Queue &amp; Dead Letter Queue (DLQ)</h1>
      {feedback ? <div className="card">{feedback}</div> : null}
      <div className="card">
        <table className="table">
          <thead>
            <tr>
              <th>Status</th>
              <th>Error Reason</th>
              <th>Retries</th>
              <th>Correlation ID</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => (
              <tr key={job.id}>
                <td>
                  <span
                    className={`badge ${job.status === "open" ? "badge-err" : job.status === "replayed" ? "badge-ok" : "badge-warn"}`}
                  >
                    {job.status}
                  </span>
                </td>
                <td>
                  <div>{job.error_reason}</div>
                  {job.stack_trace ? (
                    <pre className="json" style={{ maxHeight: 120, marginTop: 6 }}>
                      {job.stack_trace}
                    </pre>
                  ) : null}
                </td>
                <td>{job.retry_count}</td>
                <td><code>{job.correlation_id ?? "—"}</code></td>
                <td style={{ display: "flex", gap: 8 }}>
                  <button
                    className="btn"
                    type="button"
                    disabled={job.status !== "open"}
                    onClick={() => void replay(job.id)}
                  >
                    Replay
                  </button>
                  <button
                    className="btn btn-danger"
                    type="button"
                    disabled={job.status !== "open"}
                    onClick={() => void discard(job.id)}
                  >
                    Discard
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
