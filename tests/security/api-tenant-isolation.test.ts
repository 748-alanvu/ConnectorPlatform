import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildConnectorServer } from "@connector-platform/api";
import { generateTenantApiKey } from "@connector-platform/auth";
import { AdapterRegistry } from "@connector-platform/connector-core";
import { generateMasterKeyHex } from "@connector-platform/credentials";
import {
  createDatabasePool,
  migrateUp,
  type Pool,
} from "@connector-platform/database";
import { InMemoryQueueClient } from "@connector-platform/queue";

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

describe.skipIf(!DATABASE_URL)(
  "Security: REST API /v1 Multi-Tenant Isolation via NOBYPASSRLS & Migration 0006 (Supabase Dev)",
  () => {
    const TENANT_A = randomUUID();
    const TENANT_B = randomUUID();
    const keyA = generateTenantApiKey();
    const keyB = generateTenantApiKey();
    const MASTER_KEY = generateMasterKeyHex();

    let pool: Pool;
    let server: FastifyInstance;
    let connBId: string;
    let dlqBId: string;

    beforeAll(async () => {
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 2 });
      await migrateUp(pool, migrationsDir);

      await pool.query("INSERT INTO tenants (id, name) VALUES ($1, 'API Iso A'), ($2, 'API Iso B')", [
        TENANT_A,
        TENANT_B,
      ]);
      await pool.query(
        `INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, status)
         VALUES ($1, 'Key A', $2, $3, ARRAY['*'], 'active'),
                ($4, 'Key B', $5, $6, ARRAY['*'], 'active')`,
        [TENANT_A, keyA.keyPrefix, keyA.keyHash, TENANT_B, keyB.keyPrefix, keyB.keyHash],
      );

      const dlqRes = await pool.query<{ id: string }>(
        `INSERT INTO dead_letter_jobs (tenant_id, queue_name, payload, error_reason, retry_count, correlation_id)
         VALUES ($1, 'connector_events', '{"job_type":"ingest_provider_event","provider_event_id":"e1"}'::jsonb, 'Tenant B err', 5, 'corr_b')
         RETURNING id`,
        [TENANT_B],
      );
      dlqBId = dlqRes.rows[0]!.id;

      server = buildConnectorServer({
        pool,
        queue: new InMemoryQueueClient(),
        adapters: new AdapterRegistry(),
        masterEncryptionKey: MASTER_KEY,
        enforceAppRole: true,
      });

      const connBRes = await server.inject({
        method: "POST",
        url: "/v1/connections",
        headers: { authorization: `Bearer ${keyB.rawKey}` },
        payload: {
          provider: "zalo",
          account_identifier: `oa_b_${TENANT_B.slice(0, 8)}`,
          credentials: { access_token: "secret_token_b" },
        },
      });
      connBId = connBRes.json().id;
    });

    afterAll(async () => {
      await server.close();
      await pool.query("DELETE FROM tenants WHERE id IN ($1, $2)", [TENANT_A, TENANT_B]);
      await pool.end();
    });

    it("rejects missing or invalid Bearer API keys with 401 UNAUTHORIZED", async () => {
      const noAuth = await server.inject({ method: "GET", url: "/v1/connections" });
      expect(noAuth.statusCode).toBe(401);
      expect(noAuth.json().error.code).toBe("UNAUTHORIZED");

      const badAuth = await server.inject({
        method: "GET",
        url: "/v1/connections",
        headers: { authorization: "Bearer cp_live_nonexistent_key_123456" },
      });
      expect(badAuth.statusCode).toBe(401);
    });

    it("prevents Tenant A API Key from listing, reconnecting, messaging, or replaying Tenant B resources", async () => {
      const listConns = await server.inject({
        method: "GET",
        url: "/v1/connections",
        headers: { authorization: `Bearer ${keyA.rawKey}` },
      });
      expect(listConns.statusCode).toBe(200);
      expect(listConns.json().data).toHaveLength(0);

      const listDlq = await server.inject({
        method: "GET",
        url: "/v1/dlq",
        headers: { authorization: `Bearer ${keyA.rawKey}` },
      });
      expect(listDlq.statusCode).toBe(200);
      expect(listDlq.json().data).toHaveLength(0);

      // Cross-tenant reconnect attempt -> 404
      const reconnectB = await server.inject({
        method: "POST",
        url: `/v1/connections/${connBId}/reconnect`,
        headers: { authorization: `Bearer ${keyA.rawKey}` },
        payload: { credentials: { access_token: "hijack_token" } },
      });
      expect(reconnectB.statusCode).toBe(404);

      // Cross-tenant outbound message attempt -> 404
      const msgB = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${keyA.rawKey}`,
          "idempotency-key": "cross_tenant_attempt_1",
        },
        payload: {
          connection_id: connBId,
          recipient_id: "u1",
          message_type: "text",
          content: { text: "Hijack" },
        },
      });
      expect(msgB.statusCode).toBe(404);

      // Cross-tenant DLQ replay attempt -> 404
      const replayB = await server.inject({
        method: "POST",
        url: `/v1/dlq/${dlqBId}/replay`,
        headers: { authorization: `Bearer ${keyA.rawKey}` },
      });
      expect(replayB.statusCode).toBe(404);
    });
  },
);
