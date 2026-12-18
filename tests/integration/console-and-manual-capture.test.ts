import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildConnectorServer } from "@connector-platform/api";
import { generateTenantApiKey } from "@connector-platform/auth";
import { AdapterRegistry } from "@connector-platform/connector-core";
import { FacebookAdapter } from "@connector-platform/connector-facebook";
import { TikTokAdapter } from "@connector-platform/connector-tiktok";
import { ZaloOAAdapter } from "@connector-platform/connector-zalo-oa";
import { verifyConsumerWebhookSignature } from "@connector-platform/contracts";
import { generateMasterKeyHex } from "@connector-platform/credentials";
import {
  createDatabasePool,
  insertDeadLetterJob,
  migrateUp,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import { InMemoryQueueClient } from "@connector-platform/queue";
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
  "Integration: Phase 7 Console Backend APIs, MANUAL_CAPTURE & Anti-False-Merge (Supabase Dev)",
  () => {
    const TENANT_ID = randomUUID();
    const MASTER_KEY = generateMasterKeyHex();
    const apiKey = generateTenantApiKey();

    let pool: Pool;
    let queue: InMemoryQueueClient;
    let server: FastifyInstance;
    let consumerSecret: string;

    const crmDeliveries: Array<{ headers: Record<string, string>; body: string }> = [];

    beforeAll(async () => {
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 4 });
      await migrateUp(pool, migrationsDir);

      // Seed Tenant & initial API Key
      const setup = await pool.connect();
      try {
        await setup.query("BEGIN");
        await setup.query(`INSERT INTO tenants (id, name, status) VALUES ($1, $2, 'active')`, [
          TENANT_ID,
          `Phase7 Console Tenant ${TENANT_ID.slice(0, 8)}`,
        ]);
        await setup.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [TENANT_ID]);
        await setup.query(
          `INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, status)
           VALUES ($1, 'Phase 7 Master Key', $2, $3, ARRAY['*'], 'active')`,
          [TENANT_ID, apiKey.keyPrefix, apiKey.keyHash],
        );
        await setup.query("COMMIT");
      } catch (err) {
        await setup.query("ROLLBACK");
        throw err;
      } finally {
        setup.release();
      }

      const registry = new AdapterRegistry();
      registry.register(new ZaloOAAdapter({ implementationMode: "SIMULATED" }));
      registry.register(new FacebookAdapter({ implementationMode: "SIMULATED" }));
      registry.register(new TikTokAdapter({ implementationMode: "SIMULATED" }));

      queue = new InMemoryQueueClient();
      server = await buildConnectorServer({
        pool,
        queue,
        registry,
        masterEncryptionKey: MASTER_KEY,
        enforceAppRole: true,
      });

      // Subscribe Demo CRM consumer to lead.created
      const subRes = await server.inject({
        method: "POST",
        url: "/v1/webhook-subscriptions",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          target_url: "https://demo-crm.vercel.app/api/connector-webhook",
          subscribed_events: ["lead.created", "message.received"],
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

    it("enforces MANUAL_CAPTURE Review & Confirm, Anti-False-Merge, verified-phone merge, and HMAC Consumer delivery", async () => {
      // 1. Missing confirmed_at -> 400 VALIDATION_ERROR
      const badRes = await server.inject({
        method: "POST",
        url: "/v1/events/manual-capture",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          captured_by: "sales.rep@demo.local",
          captured_at: "2026-12-18T10:00:00.000Z",
          display_name: "Nguyễn Văn A",
        },
      });
      expect(badRes.statusCode).toBe(400);

      // 2. First MANUAL_CAPTURE (unverified phone, same name "Nguyễn Văn A")
      const mc1 = await server.inject({
        method: "POST",
        url: "/v1/events/manual-capture",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          captured_by: "sales.rep@demo.local",
          captured_at: "2026-12-18T10:00:00.000Z",
          confirmed_at: "2026-12-18T10:01:00.000Z",
          source_channel_hint: "zalo_personal_manual",
          display_name: "Nguyễn Văn A",
          phone_number: "+84901112222",
          phone_verified: false,
          interested_product: "CRM Basic",
        },
      });
      expect(mc1.statusCode).toBe(201);
      const body1 = mc1.json() as {
        source_type: string;
        provider_event_id: string;
        canonical_event_id: string;
        contact_id: string;
        merged_contact: boolean;
      };
      expect(body1.source_type).toBe("MANUAL_CAPTURE");
      expect(body1.merged_contact).toBe(false);

      // 3. Second MANUAL_CAPTURE with SAME display_name & unverified phone -> MUST NOT MERGE (Anti-False-Merge!)
      const mc2 = await server.inject({
        method: "POST",
        url: "/v1/events/manual-capture",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          captured_by: "sales.rep@demo.local",
          captured_at: "2026-12-18T10:02:00.000Z",
          confirmed_at: "2026-12-18T10:03:00.000Z",
          display_name: "Nguyễn Văn A",
          phone_number: "+84901112222",
          phone_verified: false,
          interested_product: "CRM Enterprise",
        },
      });
      expect(mc2.statusCode).toBe(201);
      const body2 = mc2.json() as { contact_id: string; merged_contact: boolean };
      expect(body2.merged_contact).toBe(false);
      expect(body2.contact_id).not.toBe(body1.contact_id);

      // 4. Third MANUAL_CAPTURE with VERIFIED phone -> creates verified contact; 4th with same VERIFIED phone -> safely merges!
      const mc3 = await server.inject({
        method: "POST",
        url: "/v1/events/manual-capture",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          captured_by: "sales.rep@demo.local",
          captured_at: "2026-12-18T10:04:00.000Z",
          confirmed_at: "2026-12-18T10:05:00.000Z",
          display_name: "Trần Thị B",
          phone_number: "+84909998888",
          phone_verified: true,
        },
      });
      expect(mc3.statusCode).toBe(201);
      const body3 = mc3.json() as { contact_id: string; merged_contact: boolean };
      expect(body3.merged_contact).toBe(false);

      const mc4 = await server.inject({
        method: "POST",
        url: "/v1/events/manual-capture",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          captured_by: "sales.manager@demo.local",
          captured_at: "2026-12-18T10:06:00.000Z",
          confirmed_at: "2026-12-18T10:07:00.000Z",
          display_name: "Trần Thị B (Verified Follow-up)",
          phone_number: "+84909998888",
          phone_verified: true,
        },
      });
      expect(mc4.statusCode).toBe(201);
      const body4 = mc4.json() as { contact_id: string; merged_contact: boolean };
      expect(body4.merged_contact).toBe(true);
      expect(body4.contact_id).toBe(body3.contact_id);

      // 5. Drain consumer webhook deliveries via Worker and verify HMAC-SHA256 signature
      const mockHttpPost = async (
        _url: string,
        opts: { headers: Record<string, string>; body: string },
      ): Promise<HttpPostResponse> => {
        crmDeliveries.push({ headers: opts.headers, body: opts.body });
        return { status: 200, headers: {}, bodyText: '{"received":true}' };
      };

      let processed = 0;
      while (processed < 10) {
        const worked = await processNextQueueJob(
          {
            pool,
            queue,
            adapters: new AdapterRegistry(),
            masterEncryptionKey: MASTER_KEY,
            enforceAppRole: true,
            httpPost: mockHttpPost,
          },
          { tenantId: TENANT_ID },
        );
        if (!worked) break;
        processed += 1;
      }

      expect(crmDeliveries.length).toBeGreaterThanOrEqual(4);
      const firstDelivery = crmDeliveries[0]!;
      expect(
        verifyConsumerWebhookSignature(
          firstDelivery.headers["X-Connector-Timestamp"]!,
          firstDelivery.body,
          consumerSecret,
          firstDelivery.headers["X-Connector-Signature"]!,
        ),
      ).toBe(true);

      // 6. Screen 4: Event Explorer list + raw-vs-canonical pair inspection
      const listEventsRes = await server.inject({
        method: "GET",
        url: "/v1/events?provider=manual&limit=10",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(listEventsRes.statusCode).toBe(200);
      const eventRows = (listEventsRes.json() as { data: Array<{ canonical_event_id: string }> }).data;
      expect(eventRows.length).toBeGreaterThanOrEqual(4);

      const pairRes = await server.inject({
        method: "GET",
        url: `/v1/events/${body1.canonical_event_id}`,
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(pairRes.statusCode).toBe(200);
      const pair = pairRes.json() as {
        provider: string;
        signature_status: string;
        raw_payload: { source_type: string };
        canonical_payload: { source_type: string };
      };
      expect(pair.provider).toBe("manual");
      expect(pair.signature_status).toBe("skipped");
      expect(pair.raw_payload.source_type).toBe("MANUAL_CAPTURE");
      expect(pair.canonical_payload.source_type).toBe("MANUAL_CAPTURE");
    }, 30_000);

    it("supports Console Metrics, Audit Logs, DLQ Discard, and Tenant API Key create/list/revoke", async () => {
      // Screen 1: Metrics
      const metricsRes = await server.inject({
        method: "GET",
        url: "/v1/metrics",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(metricsRes.statusCode).toBe(200);
      const metrics = metricsRes.json() as {
        events_24h: { provider_events: number; canonical_events: number };
        runtime: { memory: { rss_mb: number } };
      };
      expect(metrics.events_24h.provider_events).toBeGreaterThanOrEqual(4);
      expect(metrics.events_24h.canonical_events).toBeGreaterThanOrEqual(4);
      expect(metrics.runtime.memory.rss_mb).toBeGreaterThan(0);

      // Screen 8: Seed a DLQ job and discard it via POST /v1/dlq/:id/discard
      const dlqJob = await withTenantTransaction(
        pool,
        TENANT_ID,
        (client) =>
          insertDeadLetterJob(client, {
            tenantId: TENANT_ID,
            queueName: "connector_events",
            payload: { job_type: "dispatch_delivery", test: true },
            errorReason: "PERMANENT_400: Simulated bad request",
            retryCount: 1,
            correlationId: "corr_p7_dlq_test",
          }),
        { enforceAppRole: true },
      );

      const discardRes = await server.inject({
        method: "POST",
        url: `/v1/dlq/${dlqJob.id}/discard`,
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(discardRes.statusCode).toBe(200);
      expect((discardRes.json() as { status: string }).status).toBe("discarded");

      // Screen 9: Create, list (masked), and revoke Tenant API key
      const createKeyRes = await server.inject({
        method: "POST",
        url: "/v1/api-keys",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
        payload: { name: "Demo CRM Key", scopes: ["events:read", "messages:write"] },
      });
      expect(createKeyRes.statusCode).toBe(201);
      const createdKey = createKeyRes.json() as { id: string; api_key: string; masked_key: string };
      expect(createdKey.api_key).toMatch(/^cp_live_/);
      expect(createdKey.masked_key).toContain("••••");

      const listKeysRes = await server.inject({
        method: "GET",
        url: "/v1/api-keys",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(listKeysRes.statusCode).toBe(200);
      const keys = (listKeysRes.json() as { data: Array<{ id: string; api_key?: string }> }).data;
      // Plaintext key must NEVER be exposed on GET list
      expect(keys.some((k) => k.id === createdKey.id && !k.api_key)).toBe(true);

      const revokeRes = await server.inject({
        method: "POST",
        url: `/v1/api-keys/${createdKey.id}/revoke`,
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(revokeRes.statusCode).toBe(200);
      expect((revokeRes.json() as { status: string }).status).toBe("revoked");

      // Screen 7: Audit Logs should include manual_captured, dlq.discarded, api_key.created, api_key.revoked
      const auditRes = await server.inject({
        method: "GET",
        url: "/v1/audit-logs?limit=20",
        headers: { Authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(auditRes.statusCode).toBe(200);
      const actions = (auditRes.json() as { data: Array<{ action: string }> }).data.map(
        (r) => r.action,
      );
      expect(actions).toContain("event.manual_captured");
      expect(actions).toContain("dlq.discarded");
      expect(actions).toContain("api_key.created");
      expect(actions).toContain("api_key.revoked");
    }, 30_000);
  },
);
