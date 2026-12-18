import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildConnectorServer } from "@connector-platform/api";
import { ConnectorWorkerRuntime } from "@connector-platform/worker";

describe("connector-server & connector-worker Phase 1 runtime guardrails", () => {
  let server: FastifyInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it("exposes /healthz, /v1/healthz, /readyz and mounts webhook-gateway in 1 process (OQ-04 & OQ-10)", async () => {
    server = buildConnectorServer();

    const healthz = await server.inject({ method: "GET", url: "/healthz" });
    expect(healthz.statusCode).toBe(200);
    const body = healthz.json();
    expect(body.status).toBe("ok");
    expect(body.service).toBe("connector-server");
    expect(body.version).toBe("2.0");
    expect(typeof body.memory.rss_mb).toBe("number");

    const v1Healthz = await server.inject({ method: "GET", url: "/v1/healthz" });
    expect(v1Healthz.statusCode).toBe(200);
    expect(v1Healthz.json().status).toBe("ok");

    const readyz = await server.inject({ method: "GET", url: "/readyz" });
    expect(readyz.statusCode).toBe(200);
    expect(readyz.json().checks.database).toBe("not_configured");

    const webhookHealth = await server.inject({ method: "GET", url: "/webhooks/health" });
    expect(webhookHealth.statusCode).toBe(200);
    expect(webhookHealth.json().module).toBe("webhook-gateway");
  });

  it("rejects inbound payloads exceeding 1 MB limit with Standard Error Envelope (413)", async () => {
    server = buildConnectorServer({ bodyLimitBytes: 1_048_576 });
    const oversizedPayload = JSON.stringify({ data: "x".repeat(1_100_000) });

    const res = await server.inject({
      method: "POST",
      url: "/webhooks/zalo",
      headers: { "content-type": "application/json" },
      payload: oversizedPayload,
    });

    expect(res.statusCode).toBe(413);
    const errBody = res.json();
    expect(errBody.error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(typeof errBody.error.correlation_id).toBe("string");
  });

  it("enforces worker concurrency = 1 guardrail for Oracle VM 1 GB RAM", () => {
    const worker = new ConnectorWorkerRuntime({ concurrency: 1 });
    expect(worker.concurrency).toBe(1);
    expect(() => new ConnectorWorkerRuntime({ concurrency: 2 })).toThrow();
  });
});
