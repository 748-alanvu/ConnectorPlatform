import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildConnectorServer } from "@connector-platform/api";
import { generateTenantApiKey } from "@connector-platform/auth";
import {
  AdapterRegistry,
  type ConnectorAdapter,
  type ParsedWebhookPayload,
  type ProviderCapabilityReport,
} from "@connector-platform/connector-core";
import { generateMasterKeyHex } from "@connector-platform/credentials";
import {
  createDatabasePool,
  migrateUp,
  type Pool,
} from "@connector-platform/database";
import { InMemoryQueueClient } from "@connector-platform/queue";
import { verifyZaloWebhookSignature } from "@connector-platform/simulator";

function loadLocalEnv(): void {
  const envPath = path.resolve(__dirname, "../../.env");
  if (!existsSync(envPath)) return;
  for (const rawLine of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env) && val) process.env[key] = val;
  }
}

loadLocalEnv();
const rawDbUrl = process.env.DATABASE_URL;
const DATABASE_URL = rawDbUrl && !rawDbUrl.includes("<password>") ? rawDbUrl : undefined;
const migrationsDir = path.resolve(__dirname, "../../infrastructure/migrations");

/**
 * Lightweight Zalo signature-verifying adapter for Phase 3 Simulator Acceptance
 * (Full Zalo OA normalization & OAuth v4 rotation is delivered in Phase 4).
 */
class ZaloSignatureVerifierStub implements ConnectorAdapter {
  readonly provider = "zalo" as const;

  async verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string>,
    secret: string,
  ): Promise<boolean> {
    const mac = headers["mac"];
    if (!mac) return false;
    const parsed = JSON.parse(rawBody.toString("utf8")) as {
      app_id?: string;
      timestamp?: string;
    };
    return verifyZaloWebhookSignature(
      String(parsed.app_id ?? ""),
      rawBody,
      String(parsed.timestamp ?? ""),
      secret,
      mac,
    );
  }

  async parseWebhook(rawBody: Buffer): Promise<ParsedWebhookPayload> {
    const json = JSON.parse(rawBody.toString("utf8")) as {
      oa_id?: string;
      event_name?: string;
      num_retry?: number;
      message?: { msg_id?: string };
    };
    return {
      providerEventId: json.message?.msg_id,
      eventType: json.event_name ?? "user_send_text",
      accountIdentifier: json.oa_id,
      numRetry: json.num_retry,
      payload: json as Record<string, unknown>,
    };
  }

  async normalizeEvent(): Promise<never> {
    throw new Error("Normalization is Phase 4");
  }

  async sendMessage(): Promise<never> {
    throw new Error("Outbound is Phase 4");
  }

  getCapabilities(): ProviderCapabilityReport {
    return {
      provider: "zalo",
      implementationMode: "SIMULATED",
      capabilities: {},
    };
  }
}

describe.skipIf(!DATABASE_URL)(
  "Integration: Phase 3 Simulator 100-Event Batch Dispatch (Supabase Dev)",
  () => {
    const TENANT_ID = randomUUID();
    const MASTER_KEY = generateMasterKeyHex();
    const apiKey = generateTenantApiKey();
    const WEBHOOK_SECRET = "zalo_sim_secret_do_not_leak_999";

    let pool: Pool;
    let queue: InMemoryQueueClient;
    let server: FastifyInstance;
    let connectionId: string;

    beforeAll(async () => {
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 3 });
      await migrateUp(pool, migrationsDir);
      queue = new InMemoryQueueClient();

      await pool.query("INSERT INTO tenants (id, name) VALUES ($1, 'Phase3 Sim Tenant')", [
        TENANT_ID,
      ]);
      await pool.query(
        `INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, status)
         VALUES ($1, 'Phase3 Sim Key', $2, $3, ARRAY['*'], 'active')`,
        [TENANT_ID, apiKey.keyPrefix, apiKey.keyHash],
      );

      const adapters = new AdapterRegistry();
      adapters.register(new ZaloSignatureVerifierStub());

      server = buildConnectorServer({
        pool,
        queue,
        adapters,
        masterEncryptionKey: MASTER_KEY,
        enforceAppRole: true,
      });

      const connRes = await server.inject({
        method: "POST",
        url: "/v1/connections",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          provider: "zalo",
          account_identifier: `oa_sim100_${TENANT_ID.slice(0, 8)}`,
          metadata: { app_id: "zalo_app_sim_2026" },
          credentials: {
            access_token: "sim_access_token",
            webhook_secret: WEBHOOK_SECRET,
          },
        },
      });
      connectionId = connRes.json().id;
    });

    afterAll(async () => {
      await server.close();
      await pool.query("DELETE FROM tenants WHERE id = $1", [TENANT_ID]);
      await pool.end();
    });

    it(
      "dispatches 100 simulated events (80 valid + 20 invalid): accepts 80 into DB/Queue, rejects 20 with 401, never leaks secret",
      async () => {
        const res = await server.inject({
          method: "POST",
          url: "/v1/simulator/webhook-dispatch",
          headers: { authorization: `Bearer ${apiKey.rawKey}` },
          payload: {
            connection_id: connectionId,
            event_kind: "user_send_text",
            count: 100,
            invalid_ratio: 0.2,
          },
        });

        expect(res.statusCode).toBe(200);
        // Never leak plaintext webhook_secret in API response
        expect(res.body).not.toContain(WEBHOOK_SECRET);

        const body = res.json();
        expect(body.total).toBe(100);
        expect(body.accepted).toBe(80);
        expect(body.rejected).toBe(20);
        expect(body.duplicates).toBe(0);
        expect(body.errors).toBe(0);
        expect(typeof body.latency_ms_p95).toBe("number");

        // Exactly 80 rows persisted in provider_events (0 invalid rows stored!)
        const countRes = await pool.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM provider_events WHERE tenant_id = $1",
          [TENANT_ID],
        );
        expect(Number(countRes.rows[0]?.cnt)).toBe(80);

        // Exactly 80 jobs enqueued
        expect(queue.size()).toBe(80);

        // Audit log recorded
        const auditRes = await pool.query<{ action: string }>(
          "SELECT action FROM audit_logs WHERE tenant_id = $1 AND action = 'simulator.webhook_dispatched'",
          [TENANT_ID],
        );
        expect(auditRes.rows).toHaveLength(1);
      },
      120_000,
    );
  },
);
