import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildConnectorServer } from "@connector-platform/api";
import { generateTenantApiKey } from "@connector-platform/auth";
import { AdapterRegistry } from "@connector-platform/connector-core";
import { ZaloOAAdapter } from "@connector-platform/connector-zalo-oa";
import { verifyConsumerWebhookSignature } from "@connector-platform/contracts";
import { generateMasterKeyHex } from "@connector-platform/credentials";
import {
  createDatabasePool,
  migrateUp,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import { DEFAULT_QUEUE_NAME, TransactionalQueueClient } from "@connector-platform/queue";
import { generateSignedWebhookEvent } from "@connector-platform/simulator";
import { processNextQueueJob, type HttpPostResponse } from "@connector-platform/worker";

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
  "Integration: Phase 8 SCN-07 Worker Crash Recovery & At-Least-Once Idempotency (Supabase Dev)",
  () => {
    const TENANT_ID = randomUUID();
    const OA_ID = `zalo_oa_scn07_${TENANT_ID.slice(0, 8)}`;
    const OA_SECRET = "zalo_scn07_secret_key_999";
    const MASTER_KEY = generateMasterKeyHex();
    const apiKey = generateTenantApiKey();

    let pool: Pool;
    let queue: TransactionalQueueClient;
    let server: FastifyInstance;
    let adapters: AdapterRegistry;
    let consumerSecret: string;

    const crmDeliveries: Array<{ headers: Record<string, string>; body: string }> = [];

    beforeAll(async () => {
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 4 });
      await migrateUp(pool, migrationsDir);

      // Seed isolated Tenant & API Key
      const setup = await pool.connect();
      try {
        await setup.query("BEGIN");
        await setup.query(`INSERT INTO tenants (id, name, status) VALUES ($1, $2, 'active')`, [
          TENANT_ID,
          `Phase8 SCN-07 Tenant ${TENANT_ID.slice(0, 8)}`,
        ]);
        await setup.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [TENANT_ID]);
        await setup.query(
          `INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, status)
           VALUES ($1, 'SCN-07 Key', $2, $3, ARRAY['*'], 'active')`,
          [TENANT_ID, apiKey.keyPrefix, apiKey.keyHash],
        );
        await setup.query("COMMIT");
      } catch (err) {
        await setup.query("ROLLBACK");
        throw err;
      } finally {
        setup.release();
      }

      adapters = new AdapterRegistry();
      adapters.register(new ZaloOAAdapter({ implementationMode: "SIMULATED" }));

      // Use real PostgreSQL TransactionalQueueClient (queue_jobs + FOR UPDATE SKIP LOCKED + visible_at)
      queue = new TransactionalQueueClient(pool, { enforceAppRoleOnEnqueue: true });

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
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          provider: "zalo",
          account_identifier: OA_ID,
          credentials: {
            access_token: "sim_zalo_access_token",
            refresh_token: "sim_zalo_refresh_token",
            webhook_secret: OA_SECRET,
          },
        },
      });
      expect(connRes.statusCode).toBe(201);

      const subRes = await server.inject({
        method: "POST",
        url: "/v1/webhook-subscriptions",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          target_url: "https://demo-crm.vercel.app/api/connector-webhook",
          subscribed_events: ["message.received"],
        },
      });
      expect(subRes.statusCode).toBe(201);
      consumerSecret = (subRes.json() as { signing_secret: string }).signing_secret;
    }, 30_000);

    afterAll(async () => {
      if (server) await server.close();
      if (pool) {
        await pool.query("DELETE FROM tenants WHERE id = $1", [TENANT_ID]).catch(() => {});
        await pool.end();
      }
    });

    it("recovers 100% of jobs after abrupt Worker crash (visibility timeout redelivery) with zero duplicate canonical records", async () => {
      // 1. Ingest a signed Zalo OA inbound message via Webhook Gateway
      const signed = generateSignedWebhookEvent({
        provider: "zalo",
        accountIdentifier: OA_ID,
        secret: OA_SECRET,
        eventKind: "message",
        sequence: 1,
        overrides: {
          senderName: "Khách Hàng Crash Test",
          messageText: "Kiểm thử phục hồi sau crash SCN-07",
        },
      });

      const ingressRes = await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: {
          "content-type": "application/json",
          ...signed.headers,
        },
        payload: signed.rawBody,
      });
      expect(ingressRes.statusCode).toBe(200);

      // 2. Simulate Worker #1 dequeuing the job with 1-second visibility timeout and CRASHING before ack()
      const leased = await queue.dequeue(DEFAULT_QUEUE_NAME, {
        visibilityTimeoutSeconds: 1,
        batchSize: 1,
        tenantId: TENANT_ID,
      });
      expect(leased).toHaveLength(1);
      expect(leased[0]?.payload.job_type).toBe("ingest_provider_event");
      expect(leased[0]?.readCount).toBe(1);

      // Immediately while leased, no other worker can steal this job
      const whileLocked = await queue.dequeue(DEFAULT_QUEUE_NAME, {
        visibilityTimeoutSeconds: 1,
        batchSize: 1,
        tenantId: TENANT_ID,
      });
      expect(whileLocked).toHaveLength(0);

      // Simulate abrupt kill (SIGKILL) -> Worker #1 never calls ack() or nack().
      // Wait for PostgreSQL visibility timeout (1s) to expire.
      await new Promise((r) => setTimeout(r, 1300));

      // 3. Worker #2 boots up, reclaims the expired job, processes it, and delivers to Demo CRM
      const mockHttpPost = async (
        _url: string,
        opts: { headers: Record<string, string>; body: string },
      ): Promise<HttpPostResponse> => {
        crmDeliveries.push({ headers: opts.headers, body: opts.body });
        return { status: 200, headers: {}, bodyText: '{"received":true}' };
      };

      let jobsProcessed = 0;
      for (let i = 0; i < 10; i++) {
        const worked = await processNextQueueJob(
          {
            pool,
            queue,
            adapters,
            masterEncryptionKey: MASTER_KEY,
            enforceAppRole: true,
            allowSimulated: true,
            httpPost: mockHttpPost,
          },
          { tenantId: TENANT_ID, visibilityTimeoutSeconds: 5 },
        );
        if (!worked) break;
        jobsProcessed += 1;
      }

      expect(jobsProcessed).toBeGreaterThanOrEqual(2); // ingest_provider_event + dispatch_delivery
      expect(crmDeliveries).toHaveLength(1);
      expect(
        verifyConsumerWebhookSignature(
          crmDeliveries[0]!.headers["X-Connector-Timestamp"]!,
          crmDeliveries[0]!.body,
          consumerSecret,
          crmDeliveries[0]!.headers["X-Connector-Signature"]!,
        ),
      ).toBe(true);

      // 4. Simulate Post-Commit / Pre-Ack Crash: redeliver the EXACT SAME ingest_provider_event job again
      const redeliveredPayload = leased[0]!.payload;
      await queue.enqueue(DEFAULT_QUEUE_NAME, TENANT_ID, redeliveredPayload);

      const workedRedelivery = await processNextQueueJob(
        {
          pool,
          queue,
          adapters,
          masterEncryptionKey: MASTER_KEY,
          enforceAppRole: true,
          allowSimulated: true,
          httpPost: mockHttpPost,
        },
        { tenantId: TENANT_ID, visibilityTimeoutSeconds: 5 },
      );
      expect(workedRedelivery).toBe(true);

      // 5. Verify DB state under connector_app (NOBYPASSRLS): EXACTLY 1 canonical_event, 1 message, 1 delivery!
      const counts = await withTenantTransaction(
        pool,
        TENANT_ID,
        async (client) => {
          const pe = await client.query<{ c: string }>("SELECT COUNT(*)::text AS c FROM provider_events");
          const ce = await client.query<{ c: string }>("SELECT COUNT(*)::text AS c FROM canonical_events");
          const msg = await client.query<{ c: string }>("SELECT COUNT(*)::text AS c FROM messages");
          const del = await client.query<{ c: string }>("SELECT COUNT(*)::text AS c FROM webhook_deliveries");
          return {
            providerEvents: Number(pe.rows[0]?.c ?? 0),
            canonicalEvents: Number(ce.rows[0]?.c ?? 0),
            messages: Number(msg.rows[0]?.c ?? 0),
            deliveries: Number(del.rows[0]?.c ?? 0),
          };
        },
        { enforceAppRole: true },
      );

      expect(counts.providerEvents).toBe(1);
      expect(counts.canonicalEvents).toBe(1);
      expect(counts.messages).toBe(1);
      expect(counts.deliveries).toBe(1);
      expect(crmDeliveries).toHaveLength(1); // Zero duplicate consumer deliveries!
    }, 30_000);
  },
);
