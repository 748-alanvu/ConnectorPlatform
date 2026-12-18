import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildConnectorServer } from "@connector-platform/api";
import { generateTenantApiKey } from "@connector-platform/auth";
import { AdapterRegistry } from "@connector-platform/connector-core";
import { TikTokAdapter } from "@connector-platform/connector-tiktok";
import { verifyConsumerWebhookSignature } from "@connector-platform/contracts";
import { generateMasterKeyHex } from "@connector-platform/credentials";
import {
  createDatabasePool,
  migrateUp,
  type Pool,
} from "@connector-platform/database";
import { InMemoryQueueClient } from "@connector-platform/queue";
import { generateSignedWebhookEvent } from "@connector-platform/simulator";
import {
  processNextQueueJob,
  runConnectionPollSync,
  type HttpPostResponse,
} from "@connector-platform/worker";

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
  "Integration: Phase 6 TikTok SCN-03 (Hybrid Webhook + Polling Cursor Dedup & Capability Guard on Supabase Dev)",
  () => {
    const TENANT_ID = randomUUID();
    const ADV_ID = `tiktok_adv_p6_${TENANT_ID.slice(0, 8)}`;
    const WEBHOOK_SECRET = "tiktok_p6_webhook_secret_999";
    const MASTER_KEY = generateMasterKeyHex();
    const apiKey = generateTenantApiKey();

    let pool: Pool;
    let queue: InMemoryQueueClient;
    let server: FastifyInstance;
    let tiktokAdapter: TikTokAdapter;
    let connectionId: string;
    let consumerSecret: string;

    const crmDeliveries: Array<{ headers: Record<string, string>; body: string }> = [];
    const mockCrmPost = async (
      _url: string,
      opts: { headers: Record<string, string>; body: string; timeoutMs: number },
    ): Promise<HttpPostResponse> => {
      crmDeliveries.push({ headers: opts.headers, body: opts.body });
      return { status: 200, headers: {}, bodyText: "ok" };
    };

    beforeAll(async () => {
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 3 });
      await migrateUp(pool, migrationsDir);
      queue = new InMemoryQueueClient();

      await pool.query("INSERT INTO tenants (id, name) VALUES ($1, 'Phase6 TikTok Tenant')", [
        TENANT_ID,
      ]);
      await pool.query(
        `INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, status)
         VALUES ($1, 'Phase6 TikTok Key', $2, $3, ARRAY['*'], 'active')`,
        [TENANT_ID, apiKey.keyPrefix, apiKey.keyHash],
      );

      tiktokAdapter = new TikTokAdapter({
        implementationMode: "SIMULATED",
        advertiserId: ADV_ID,
        simulatedPollPages: {
          __initial__: {
            nextCursor: "cursor_page_2",
            leads: [
              // Lead #1: EXACT SAME lead_id already ingested via Webhook -> MUST dedup cleanly!
              {
                event: "lead.created",
                advertiser_id: ADV_ID,
                lead_id: "tiktok_hybrid_shared_lead_01",
                form_id: "form_tet_khuyen_mai_2026",
                submitted_at: "2026-12-18T08:19:50Z",
                fields: [
                  { field_name: "full_name", field_value: "Trần Thị B" },
                  { field_name: "phone_number", field_value: "+84988776655" },
                  { field_name: "email", field_value: "tranthib@example.com" },
                ],
              },
              // Lead #2: Brand-new lead discovered via Polling
              {
                event: "lead.created",
                advertiser_id: ADV_ID,
                lead_id: "tiktok_poll_only_lead_02",
                form_id: "form_tet_khuyen_mai_2026",
                submitted_at: "2026-12-18T08:25:00Z",
                fields: [
                  { field_name: "full_name", field_value: "Hoàng Văn F" },
                  { field_name: "phone_number", field_value: "+84966554433" },
                  { field_name: "email", field_value: "hoangvanf@example.com" },
                  { field_name: "interested_product", field_value: "Managed SOC" },
                ],
              },
            ],
          },
          cursor_page_2: {
            nextCursor: "cursor_page_3",
            leads: [
              {
                event: "lead.created",
                advertiser_id: ADV_ID,
                lead_id: "tiktok_poll_only_lead_03",
                form_id: "form_tet_khuyen_mai_2026",
                submitted_at: "2026-12-18T08:30:00Z",
                fields: [
                  { field_name: "full_name", field_value: "Vũ Thị G" },
                  { field_name: "phone_number", field_value: "+84955443322" },
                  { field_name: "email", field_value: "vuthig@example.com" },
                ],
              },
            ],
          },
        },
      });

      const adapters = new AdapterRegistry();
      adapters.register(tiktokAdapter);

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
          provider: "tiktok",
          account_identifier: ADV_ID,
          metadata: { advertiser_name: "TikTok Business Demo" },
          credentials: {
            access_token: "sim_tiktok_advertiser_token",
            webhook_secret: WEBHOOK_SECRET,
          },
        },
      });
      connectionId = connRes.json().id;

      const subRes = await server.inject({
        method: "POST",
        url: "/v1/webhook-subscriptions",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          target_url: "https://demo-crm.internal/tiktok-leads",
          subscribed_events: ["lead.created"],
        },
      });
      consumerSecret = subRes.json().signing_secret;
    });

    afterAll(async () => {
      await server.close();
      await pool.query("DELETE FROM tenants WHERE id = $1", [TENANT_ID]);
      await pool.end();
    });

    const drainWorker = async (): Promise<void> => {
      const adapters = new AdapterRegistry();
      adapters.register(tiktokAdapter);
      for (let i = 0; i < 20; i++) {
        const worked = await processNextQueueJob(
          {
            pool,
            queue,
            adapters,
            masterEncryptionKey: MASTER_KEY,
            enforceAppRole: true,
            allowSimulated: true,
            httpPost: mockCrmPost,
          },
          { tenantId: TENANT_ID },
        );
        if (!worked) break;
      }
    };

    it("SCN-03: ingests TikTok Lead via Webhook, deduplicates overlapping Hybrid Polling via sync_cursors, and verifies Consumer HMAC", async () => {
      // 1. Tampered signature rejected with 401
      const tampered = generateSignedWebhookEvent({
        provider: "tiktok",
        accountIdentifier: ADV_ID,
        secret: WEBHOOK_SECRET,
        eventKind: "lead_generation",
        signatureMode: "tampered_body",
      });
      const badRes = await server.inject({
        method: "POST",
        url: "/webhooks/tiktok",
        headers: tampered.headers,
        payload: tampered.rawBody,
      });
      expect(badRes.statusCode).toBe(401);

      // 2. Valid Webhook Lead (#1)
      const webhookLead = generateSignedWebhookEvent({
        provider: "tiktok",
        accountIdentifier: ADV_ID,
        secret: WEBHOOK_SECRET,
        eventKind: "lead_generation",
        overrides: {
          eventId: "tiktok_hybrid_shared_lead_01",
          displayName: "Trần Thị B",
          phoneNumber: "+84988776655",
          email: "tranthib@example.com",
        },
      });
      const okRes = await server.inject({
        method: "POST",
        url: "/webhooks/tiktok",
        headers: webhookLead.headers,
        payload: webhookLead.rawBody,
      });
      expect(okRes.statusCode).toBe(200);
      await drainWorker();

      // 3. Hybrid Polling Cycle 1 (returns Lead #1 duplicate + Lead #2 new)
      const adapters = new AdapterRegistry();
      adapters.register(tiktokAdapter);
      const poll1 = await runConnectionPollSync(
        {
          pool,
          queue,
          adapters,
          masterEncryptionKey: MASTER_KEY,
          enforceAppRole: true,
        },
        { tenantId: TENANT_ID, connectionId, syncType: "leads" },
      );
      expect(poll1.status).toBe("synced");
      expect(poll1.fetchedCount).toBe(2);
      expect(poll1.duplicateCount).toBe(1); // Overlapping Webhook lead suppressed at Layer-1!
      expect(poll1.enqueuedCount).toBe(1);
      expect(poll1.nextCursor).toBe("cursor_page_2");

      // 4. Hybrid Polling Cycle 2 (advances cursor_page_2 -> cursor_page_3, fetches Lead #3)
      const poll2 = await runConnectionPollSync(
        {
          pool,
          queue,
          adapters,
          masterEncryptionKey: MASTER_KEY,
          enforceAppRole: true,
        },
        { tenantId: TENANT_ID, connectionId, syncType: "leads" },
      );
      expect(poll2.status).toBe("synced");
      expect(poll2.fetchedCount).toBe(1);
      expect(poll2.enqueuedCount).toBe(1);
      expect(poll2.nextCursor).toBe("cursor_page_3");

      await drainWorker();

      // Verify sync_cursors updated cleanly
      const cursorRow = await pool.query<{ cursor_value: string }>(
        "SELECT cursor_value FROM sync_cursors WHERE connection_id = $1 AND sync_type = 'leads'",
        [connectionId],
      );
      expect(cursorRow.rows[0]?.cursor_value).toBe("cursor_page_3");

      // Verify EXACTLY 3 unique leads stored (zero duplicates, zero missing fields)
      const leadsRes = await pool.query<{
        provider_lead_id: string;
        lead_data: Record<string, unknown>;
      }>(
        "SELECT provider_lead_id, lead_data FROM leads WHERE tenant_id = $1 ORDER BY provider_lead_id ASC",
        [TENANT_ID],
      );
      expect(leadsRes.rows.map((r) => r.provider_lead_id)).toEqual([
        "tiktok_hybrid_shared_lead_01",
        "tiktok_poll_only_lead_02",
        "tiktok_poll_only_lead_03",
      ]);
      expect(leadsRes.rows[0]?.lead_data.full_name).toBe("Trần Thị B");
      expect(leadsRes.rows[0]?.lead_data.phone_number).toBe("+84988776655");
      expect(leadsRes.rows[1]?.lead_data.interested_product).toBe("Managed SOC");

      // Verify 3 HMAC-verified deliveries sent to Demo CRM (zero duplicate deliveries!)
      expect(crmDeliveries).toHaveLength(3);
      for (const delivery of crmDeliveries) {
        expect(
          verifyConsumerWebhookSignature(
            delivery.headers["X-Connector-Timestamp"]!,
            delivery.body,
            consumerSecret,
            delivery.headers["X-Connector-Signature"]!,
          ),
        ).toBe(true);
      }
    });

    it("blocks outbound messaging on TikTok via CapabilityGuard (messaging = unsupported)", async () => {
      const cmdRes = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          "idempotency-key": "tiktok_blocked_msg_1",
        },
        payload: {
          connection_id: connectionId,
          recipient_id: "u1",
          message_type: "text",
          content: { text: "Should be blocked by CapabilityGuard" },
        },
      });
      expect(cmdRes.statusCode).toBe(202);
      await drainWorker();

      const statusRes = await server.inject({
        method: "GET",
        url: `/v1/outbound-commands/${cmdRes.json().command_id}`,
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json().status).toBe("failed");
      expect(statusRes.json().provider_response.error).toBe("CAPABILITY_BLOCKED");
    });
  },
);
