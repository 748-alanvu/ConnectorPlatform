import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildConnectorServer } from "@connector-platform/api";
import { generateTenantApiKey } from "@connector-platform/auth";
import { AdapterRegistry } from "@connector-platform/connector-core";
import {
  ZALO_ERROR_CODES,
  ZaloOAAdapter,
  ZaloOAuthClient,
  rotateZaloRefreshTokenAtomic,
} from "@connector-platform/connector-zalo-oa";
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
  "Integration: Phase 4 Zalo OA Scenarios (SCN-01, SCN-02, SCN-05, SCN-06, SCN-11, SCN-12 & Atomic OAuth v4 Rotation)",
  () => {
    const TENANT_ID = randomUUID();
    const OA_ID = `oa_zalo_p4_${TENANT_ID.slice(0, 8)}`;
    const APP_ID = "zalo_app_p4_2026";
    const WEBHOOK_SECRET = "zalo_p4_secret_mac_key_987";
    const MASTER_KEY = generateMasterKeyHex();
    const apiKey = generateTenantApiKey();

    let pool: Pool;
    let queue: InMemoryQueueClient;
    let server: FastifyInstance;
    let zaloAdapter: ZaloOAAdapter;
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
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 4 });
      await migrateUp(pool, migrationsDir);
      queue = new InMemoryQueueClient();

      await pool.query("INSERT INTO tenants (id, name) VALUES ($1, 'Phase4 Zalo Tenant')", [
        TENANT_ID,
      ]);
      await pool.query(
        `INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, status)
         VALUES ($1, 'Phase4 Zalo Key', $2, $3, ARRAY['*'], 'active')`,
        [TENANT_ID, apiKey.keyPrefix, apiKey.keyHash],
      );

      zaloAdapter = new ZaloOAAdapter({ implementationMode: "SIMULATED" });
      const adapters = new AdapterRegistry();
      adapters.register(zaloAdapter);

      server = buildConnectorServer({
        pool,
        queue,
        adapters,
        masterEncryptionKey: MASTER_KEY,
        enforceAppRole: true,
      });

      const subRes = await server.inject({
        method: "POST",
        url: "/v1/webhook-subscriptions",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          target_url: "https://demo-crm.internal/zalo-events",
          subscribed_events: ["message.received", "contact.updated"],
        },
      });
      consumerSecret = subRes.json().signing_secret;
    });

    afterAll(async () => {
      await server.close();
      await pool.query("DELETE FROM tenants WHERE id = $1", [TENANT_ID]);
      await pool.end();
    });

    const drainWorker = async (adapterOverride?: ZaloOAAdapter, timeoutMs = 150): Promise<void> => {
      const adapters = new AdapterRegistry();
      adapters.register(adapterOverride ?? zaloAdapter);
      for (let i = 0; i < 15; i++) {
        const worked = await processNextQueueJob(
          {
            pool,
            queue,
            adapters,
            masterEncryptionKey: MASTER_KEY,
            outboundTimeoutMs: timeoutMs,
            enforceAppRole: true,
            allowSimulated: true,
            httpPost: mockCrmPost,
          },
          { tenantId: TENANT_ID },
        );
        if (!worked) break;
      }
    };

    it("SCN-01: exchanges Zalo OAuth v4 code & stores AES-256-GCM encrypted tokens + audit log", async () => {
      const res = await server.inject({
        method: "POST",
        url: "/v1/connections/zalo/oauth-callback",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          code: "zalo_oauth_auth_code_demo_01",
          oa_id: OA_ID,
          app_id: APP_ID,
          webhook_secret: WEBHOOK_SECRET,
          oa_name: "Zalo OA Test PoC",
        },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      connectionId = body.id;
      expect(body.provider).toBe("zalo");
      expect(body.status).toBe("active");
      expect(res.body).not.toContain("sim_zalo_at_");
      expect(res.body).not.toContain(WEBHOOK_SECRET);

      // Verify raw DB dump stores ONLY encrypted values
      const credRes = await pool.query<{
        encrypted_access_token: string;
        encrypted_refresh_token: string;
        encrypted_webhook_secret: string;
      }>(
        `SELECT encrypted_access_token, encrypted_refresh_token, encrypted_webhook_secret
         FROM connection_credentials WHERE connection_id = $1`,
        [connectionId],
      );
      expect(credRes.rows[0]?.encrypted_access_token.startsWith("v1:")).toBe(true);
      expect(credRes.rows[0]?.encrypted_refresh_token.startsWith("v1:")).toBe(true);
      expect(credRes.rows[0]?.encrypted_webhook_secret.startsWith("v1:")).toBe(true);
      expect(credRes.rows[0]?.encrypted_webhook_secret).not.toContain(WEBHOOK_SECRET);

      const auditRes = await pool.query<{ action: string }>(
        "SELECT action FROM audit_logs WHERE tenant_id = $1 AND action = 'connection.oauth_authorized'",
        [TENANT_ID],
      );
      expect(auditRes.rows).toHaveLength(1);
    });

    it("enforces Atomic Zalo OAuth v4 Single-Use Refresh Token Rotation under pg_advisory_xact_lock (3 concurrent callers -> 1 OAuth call)", async () => {
      // Force token expiration into the past so rotation is required
      await pool.query(
        "UPDATE connection_credentials SET token_expires_at = NOW() - INTERVAL '1 minute' WHERE connection_id = $1",
        [connectionId],
      );

      let oauthRefreshCalls = 0;
      const countingOAuthClient = new ZaloOAuthClient({
        implementationMode: "REAL_PROVIDER",
        httpPost: async () => {
          oauthRefreshCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 120));
          return {
            status: 200,
            json: {
              access_token: `rotated_at_${oauthRefreshCalls}`,
              refresh_token: `rotated_rt_${oauthRefreshCalls}`,
              expires_in: 90_000,
            },
          };
        },
      });

      const results = await Promise.all([
        rotateZaloRefreshTokenAtomic({
          pool,
          oauthClient: countingOAuthClient,
          tenantId: TENANT_ID,
          connectionId,
          appId: APP_ID,
          secretKey: "app_sec",
          masterEncryptionKey: MASTER_KEY,
          enforceAppRole: true,
        }),
        rotateZaloRefreshTokenAtomic({
          pool,
          oauthClient: countingOAuthClient,
          tenantId: TENANT_ID,
          connectionId,
          appId: APP_ID,
          secretKey: "app_sec",
          masterEncryptionKey: MASTER_KEY,
          enforceAppRole: true,
        }),
        rotateZaloRefreshTokenAtomic({
          pool,
          oauthClient: countingOAuthClient,
          tenantId: TENANT_ID,
          connectionId,
          appId: APP_ID,
          secretKey: "app_sec",
          masterEncryptionKey: MASTER_KEY,
          enforceAppRole: true,
        }),
      ]);

      // Advisory lock + double-check ensures single-use refresh token is exchanged EXACTLY ONCE
      expect(oauthRefreshCalls).toBe(1);
      expect(results.filter((r) => r.rotated)).toHaveLength(1);
      expect(results.filter((r) => !r.rotated)).toHaveLength(2);
      for (const r of results) {
        expect(r.accessToken).toBe("rotated_at_1");
      }
    });

    it("SCN-02 & SCN-05 & SCN-06: processes Zalo text, image, follow, suppresses 3x duplicate, and rejects tampered MAC", async () => {
      // SCN-06: Tampered body after signing -> 401, 0 DB writes
      const tampered = generateSignedWebhookEvent({
        provider: "zalo",
        accountIdentifier: OA_ID,
        secret: WEBHOOK_SECRET,
        appId: APP_ID,
        eventKind: "user_send_text",
        signatureMode: "tampered_body",
      });
      const tamperedRes = await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: tampered.headers,
        payload: tampered.rawBody,
      });
      expect(tamperedRes.statusCode).toBe(401);
      expect(tamperedRes.json().error.code).toBe("INVALID_SIGNATURE");

      // SCN-02 + SCN-05: Send identical valid text event 3 times
      const textEvent = generateSignedWebhookEvent({
        provider: "zalo",
        accountIdentifier: OA_ID,
        secret: WEBHOOK_SECRET,
        appId: APP_ID,
        eventKind: "user_send_text",
        overrides: {
          senderId: "zalo_user_scn02",
          displayName: "Khách Zalo SCN02",
          text: "Xin chào Zalo OA!",
        },
      });
      const t1 = await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: textEvent.headers,
        payload: textEvent.rawBody,
      });
      const t2 = await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: textEvent.headers,
        payload: textEvent.rawBody,
      });
      const t3 = await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: textEvent.headers,
        payload: textEvent.rawBody,
      });
      expect(t1.statusCode).toBe(200);
      expect(t1.json().duplicate).toBe(false);
      expect(t2.statusCode).toBe(200);
      expect(t2.json().duplicate).toBe(true);
      expect(t3.statusCode).toBe(200);
      expect(t3.json().duplicate).toBe(true);

      // Image & Follow events
      const imgEvent = generateSignedWebhookEvent({
        provider: "zalo",
        accountIdentifier: OA_ID,
        secret: WEBHOOK_SECRET,
        appId: APP_ID,
        eventKind: "user_send_image",
        overrides: {
          senderId: "zalo_user_scn02",
          imageUrl: "https://cdn.zalo.test/product_photo.jpg",
        },
      });
      const followEvent = generateSignedWebhookEvent({
        provider: "zalo",
        accountIdentifier: OA_ID,
        secret: WEBHOOK_SECRET,
        appId: APP_ID,
        eventKind: "follow",
        overrides: { senderId: "zalo_follower_99", displayName: "Follower Mới" },
      });
      expect(
        (
          await server.inject({
            method: "POST",
            url: "/webhooks/zalo",
            headers: imgEvent.headers,
            payload: imgEvent.rawBody,
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await server.inject({
            method: "POST",
            url: "/webhooks/zalo",
            headers: followEvent.headers,
            payload: followEvent.rawBody,
          })
        ).statusCode,
      ).toBe(200);

      await drainWorker();

      // Verify exact counts: 2 messages (1 text + 1 image), 1 attachment URL, 3 HMAC-verified CRM deliveries (text + image + follow)
      const msgCount = await pool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM messages WHERE tenant_id = $1",
        [TENANT_ID],
      );
      expect(Number(msgCount.rows[0]?.cnt)).toBe(2);

      const attRes = await pool.query<{ url: string }>(
        "SELECT url FROM attachments WHERE tenant_id = $1",
        [TENANT_ID],
      );
      expect(attRes.rows.map((r) => r.url)).toEqual(["https://cdn.zalo.test/product_photo.jpg"]);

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

    it("SCN-11 & SCN-12: handles Zalo Outbound CS simulated reply, ambiguous timeout, and -216 revoked token", async () => {
      // 1. Simulated CS reply succeeds transparently
      const okCmd = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          "idempotency-key": "zalo_cs_sim_ok_1",
        },
        payload: {
          connection_id: connectionId,
          recipient_id: "zalo_user_scn02",
          message_type: "text",
          content: { text: "Cảm ơn bạn đã liên hệ!" },
        },
      });
      expect(okCmd.statusCode).toBe(202);
      await drainWorker();
      const okStatus = await server.inject({
        method: "GET",
        url: `/v1/outbound-commands/${okCmd.json().command_id}`,
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(okStatus.json().status).toBe("succeeded");
      expect(okStatus.json().provider_response.simulated).toBe(true);

      // 2. SCN-11: Ambiguous timeout -> unknown_reconciliation_required
      const timeoutAdapter = new ZaloOAAdapter({
        implementationMode: "REAL_PROVIDER",
        httpPost: async () => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          return { status: 200, json: { error: 0, message: "late" } };
        },
      });
      const toCmd = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          "idempotency-key": "zalo_cs_timeout_1",
        },
        payload: {
          connection_id: connectionId,
          recipient_id: "zalo_user_scn02",
          message_type: "text",
          content: { text: "Timeout check" },
        },
      });
      expect(toCmd.statusCode).toBe(202);
      await drainWorker(timeoutAdapter, 60);
      const toStatus = await server.inject({
        method: "GET",
        url: `/v1/outbound-commands/${toCmd.json().command_id}`,
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(toStatus.json().status).toBe("unknown_reconciliation_required");

      // 3. SCN-12: Zalo -216 revoked token -> connection becomes reauthorization_required & blocks future outbound
      const revokedAdapter = new ZaloOAAdapter({
        implementationMode: "REAL_PROVIDER",
        httpPost: async () => ({
          status: 200,
          json: {
            error: ZALO_ERROR_CODES.EXPIRED_OR_INVALID_TOKEN,
            message: "Access token invalid/revoked",
          },
        }),
      });
      const revCmd = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          "idempotency-key": "zalo_cs_revoked_1",
        },
        payload: {
          connection_id: connectionId,
          recipient_id: "zalo_user_scn02",
          message_type: "text",
          content: { text: "Trigger revoke" },
        },
      });
      expect(revCmd.statusCode).toBe(202);
      await drainWorker(revokedAdapter);

      const blocked = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          "idempotency-key": "zalo_cs_after_revoke_1",
        },
        payload: {
          connection_id: connectionId,
          recipient_id: "zalo_user_scn02",
          message_type: "text",
          content: { text: "Blocked" },
        },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe("CONNECTION_NOT_ACTIVE");
    });
  },
);
