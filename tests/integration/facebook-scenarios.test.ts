import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildConnectorServer } from "@connector-platform/api";
import { generateTenantApiKey } from "@connector-platform/auth";
import { AdapterRegistry } from "@connector-platform/connector-core";
import { FacebookAdapter } from "@connector-platform/connector-facebook";
import { ZaloOAAdapter } from "@connector-platform/connector-zalo-oa";
import { verifyConsumerWebhookSignature } from "@connector-platform/contracts";
import { generateMasterKeyHex } from "@connector-platform/credentials";
import {
  createDatabasePool,
  migrateUp,
  type Pool,
} from "@connector-platform/database";
import { InMemoryQueueClient } from "@connector-platform/queue";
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
  "Integration: Phase 5 Facebook Scenarios (GET Challenge, Messenger, Lead Ads & Cross-Provider SCN-04 Anti-False-Merge)",
  () => {
    const TENANT_ID = randomUUID();
    const PAGE_ID = `fb_page_p5_${TENANT_ID.slice(0, 8)}`;
    const ZALO_OA_ID = `zalo_oa_p5_${TENANT_ID.slice(0, 8)}`;
    const ZALO_APP_ID = "zalo_app_p5_2026";
    const FB_APP_SECRET = "fb_p5_app_secret_999";
    const ZALO_SECRET = "zalo_p5_secret_999";
    const VERIFY_TOKEN = "meta_verify_token_p5_secret";
    const MASTER_KEY = generateMasterKeyHex();
    const apiKey = generateTenantApiKey();

    let pool: Pool;
    let queue: InMemoryQueueClient;
    let server: FastifyInstance;
    let fbConnId: string;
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
      process.env.WEBHOOK_VERIFY_TOKEN = VERIFY_TOKEN;
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 3 });
      await migrateUp(pool, migrationsDir);
      queue = new InMemoryQueueClient();

      await pool.query("INSERT INTO tenants (id, name) VALUES ($1, 'Phase5 Facebook Tenant')", [
        TENANT_ID,
      ]);
      await pool.query(
        `INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, status)
         VALUES ($1, 'Phase5 FB Key', $2, $3, ARRAY['*'], 'active')`,
        [TENANT_ID, apiKey.keyPrefix, apiKey.keyHash],
      );

      const adapters = new AdapterRegistry();
      adapters.register(new FacebookAdapter({ implementationMode: "SIMULATED" }));
      adapters.register(new ZaloOAAdapter({ implementationMode: "SIMULATED" }));

      server = buildConnectorServer({
        pool,
        queue,
        adapters,
        masterEncryptionKey: MASTER_KEY,
        enforceAppRole: true,
      });

      // Create Facebook connection
      const fbConnRes = await server.inject({
        method: "POST",
        url: "/v1/connections",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          provider: "facebook",
          account_identifier: PAGE_ID,
          metadata: { page_name: "Fanpage Demo Phase 5" },
          credentials: {
            access_token: "sim_fb_page_access_token",
            webhook_secret: FB_APP_SECRET,
          },
        },
      });
      fbConnId = fbConnRes.json().id;

      // Create Zalo connection for cross-provider SCN-04 test
      await server.inject({
        method: "POST",
        url: "/v1/connections",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          provider: "zalo",
          account_identifier: ZALO_OA_ID,
          metadata: { app_id: ZALO_APP_ID },
          credentials: {
            access_token: "sim_zalo_access_token",
            webhook_secret: ZALO_SECRET,
          },
        },
      });

      // Subscribe Consumer Webhook
      const subRes = await server.inject({
        method: "POST",
        url: "/v1/webhook-subscriptions",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          target_url: "https://demo-crm.internal/fb-events",
          subscribed_events: ["message.received", "lead.created"],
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
      adapters.register(new FacebookAdapter({ implementationMode: "SIMULATED" }));
      adapters.register(new ZaloOAAdapter({ implementationMode: "SIMULATED" }));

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

    it("1. verifies Facebook GET Challenge Verification (200 plain text on match, 403 on mismatch)", async () => {
      const okRes = await server.inject({
        method: "GET",
        url: `/webhooks/facebook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=meta_ch_778899`,
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.body).toBe("meta_ch_778899");

      const badRes = await server.inject({
        method: "GET",
        url: `/webhooks/facebook?hub.mode=subscribe&hub.verify_token=wrong_tok&hub.challenge=meta_ch_778899`,
      });
      expect(badRes.statusCode).toBe(403);
      expect(badRes.json().error.code).toBe("INVALID_CHALLENGE");
    });

    it("2. rejects tampered X-Hub-Signature-256 (401), ingests Messenger + Lead Ads, and delivers HMAC webhooks", async () => {
      // Tampered payload rejected with 401
      const tampered = generateSignedWebhookEvent({
        provider: "facebook",
        accountIdentifier: PAGE_ID,
        secret: FB_APP_SECRET,
        eventKind: "messenger_text",
        signatureMode: "tampered_body",
      });
      const badRes = await server.inject({
        method: "POST",
        url: "/webhooks/facebook",
        headers: tampered.headers,
        payload: tampered.rawBody,
      });
      expect(badRes.statusCode).toBe(401);
      expect(badRes.json().error.code).toBe("INVALID_SIGNATURE");

      // Valid Lead Ads event
      const leadEv = generateSignedWebhookEvent({
        provider: "facebook",
        accountIdentifier: PAGE_ID,
        secret: FB_APP_SECRET,
        eventKind: "leadgen",
        overrides: {
          displayName: "Phạm Minh D",
          phoneNumber: "+84909887766",
          email: "minhd@example.com",
        },
      });
      const leadRes = await server.inject({
        method: "POST",
        url: "/webhooks/facebook",
        headers: leadEv.headers,
        payload: leadEv.rawBody,
      });
      expect(leadRes.statusCode).toBe(200);

      await drainWorker();

      const leadsRow = await pool.query<{ lead_data: Record<string, unknown> }>(
        "SELECT lead_data FROM leads WHERE tenant_id = $1",
        [TENANT_ID],
      );
      expect(leadsRow.rows).toHaveLength(1);
      expect(leadsRow.rows[0]?.lead_data.full_name).toBe("Phạm Minh D");
      expect(leadsRow.rows[0]?.lead_data.phone_number).toBe("+84909887766");

      expect(crmDeliveries).toHaveLength(1);
      expect(
        verifyConsumerWebhookSignature(
          crmDeliveries[0]!.headers["X-Connector-Timestamp"]!,
          crmDeliveries[0]!.body,
          consumerSecret,
          crmDeliveries[0]!.headers["X-Connector-Signature"]!,
        ),
      ).toBe(true);
    });

    it("3. SCN-04 Cross-Provider Anti-False-Merge: Zalo OA + Facebook both named 'Nguyễn Văn A' keep 2 distinct contact_ids", async () => {
      const zaloEv = generateSignedWebhookEvent({
        provider: "zalo",
        accountIdentifier: ZALO_OA_ID,
        secret: ZALO_SECRET,
        appId: ZALO_APP_ID,
        eventKind: "user_send_text",
        overrides: {
          senderId: "zalo_scn04_uid",
          displayName: "Nguyễn Văn A",
          text: "Chào từ Zalo OA",
        },
      });
      const fbEv = generateSignedWebhookEvent({
        provider: "facebook",
        accountIdentifier: PAGE_ID,
        secret: FB_APP_SECRET,
        eventKind: "messenger_text",
        overrides: {
          senderId: "fb_scn04_psid",
          displayName: "Nguyễn Văn A",
          text: "Chào từ Facebook Messenger",
        },
      });

      expect(
        (
          await server.inject({
            method: "POST",
            url: "/webhooks/zalo",
            headers: zaloEv.headers,
            payload: zaloEv.rawBody,
          })
        ).statusCode,
      ).toBe(200);

      expect(
        (
          await server.inject({
            method: "POST",
            url: "/webhooks/facebook",
            headers: fbEv.headers,
            payload: fbEv.rawBody,
          })
        ).statusCode,
      ).toBe(200);

      await drainWorker();

      const contactsRes = await server.inject({
        method: "GET",
        url: "/v1/contacts",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(contactsRes.statusCode).toBe(200);

      const contacts = contactsRes.json().data as Array<{
        id: string;
        display_name: string | null;
        identities: Array<{ provider: string; provider_user_id: string }>;
      }>;
      const matchingName = contacts.filter((c) => c.display_name === "Nguyễn Văn A");
      expect(matchingName).toHaveLength(2);
      expect(matchingName[0]?.id).not.toBe(matchingName[1]?.id);

      const providers = matchingName.flatMap((c) => c.identities.map((id) => id.provider)).sort();
      expect(providers).toEqual(["facebook", "zalo"]);
    });

    it("4. executes Facebook Outbound Messenger reply in SIMULATED mode transparently", async () => {
      const cmdRes = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          "idempotency-key": "fb_outbound_sim_1",
        },
        payload: {
          connection_id: fbConnId,
          recipient_id: "fb_scn04_psid",
          message_type: "text",
          content: { text: "Cảm ơn bạn đã nhắn tin cho Fanpage!" },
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
      expect(statusRes.json().status).toBe("succeeded");
      expect(statusRes.json().provider_response.simulated).toBe(true);
      expect(statusRes.json().provider_response.graph_api_version).toBe("v19.0");
    });
  },
);
