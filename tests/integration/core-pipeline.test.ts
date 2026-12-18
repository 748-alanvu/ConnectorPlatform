import { createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildConnectorServer } from "@connector-platform/api";
import { generateTenantApiKey } from "@connector-platform/auth";
import {
  AdapterRegistry,
  type BusinessProvider,
  type ConnectorAdapter,
  type DecryptedCredentials,
  type OutboundMessagePayload,
  type ParsedWebhookPayload,
  type ProviderCapabilityReport,
  type ProviderEventRecord,
  type ProviderSendResult,
} from "@connector-platform/connector-core";
import { verifyConsumerWebhookSignature } from "@connector-platform/contracts";
import { generateMasterKeyHex } from "@connector-platform/credentials";
import {
  createDatabasePool,
  migrateUp,
  type Pool,
} from "@connector-platform/database";
import { createQueueClient, type QueueClient } from "@connector-platform/queue";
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

/**
 * Deterministic test adapter used strictly in Phase 2 to verify Core Engine & Queue
 * before real Provider Simulator (Phase 3) and real Providers (Phases 4-6).
 */
class MockTestAdapter implements ConnectorAdapter {
  sendBehavior: "success" | "timeout" | "revoked" = "success";

  constructor(readonly provider: BusinessProvider) {}

  async verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string>,
    secret: string,
  ): Promise<boolean> {
    const provided = headers["x-test-signature"];
    if (!provided) return false;
    const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
    return provided === expected;
  }

  async parseWebhook(rawBody: Buffer): Promise<ParsedWebhookPayload> {
    const json = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
    return {
      providerEventId: typeof json.event_id === "string" ? json.event_id : undefined,
      eventType: String(json.event_type ?? "message"),
      accountIdentifier:
        typeof json.account_id === "string" ? json.account_id : undefined,
      payload: json,
    };
  }

  async normalizeEvent(rawEvent: ProviderEventRecord) {
    const payload = rawEvent.raw_payload;
    return {
      event_id: randomUUID(),
      event_type: "message.received" as const,
      schema_version: "2.0" as const,
      timestamp: String(payload.timestamp ?? new Date().toISOString()),
      correlation_id: `corr_${rawEvent.id.slice(0, 8)}`,
      source_type: "PROVIDER_WEBHOOK" as const,
      data: {
        connection_id: rawEvent.connection_id,
        provider: rawEvent.provider,
        provider_conversation_id: String(payload.sender_id ?? "u1"),
        channel_identity: {
          provider_user_id: String(payload.sender_id ?? "u1"),
          display_name: String(payload.display_name ?? "Nguyễn Văn A"),
        },
        message: {
          provider_message_id: String(payload.message_id ?? randomUUID()),
          direction: "inbound",
          sender_type: "contact",
          text: String(payload.text ?? ""),
          attachments: [],
        },
      },
    };
  }

  async sendMessage(
    _credentials: DecryptedCredentials,
    _recipientId: string,
    _message: OutboundMessagePayload,
  ): Promise<ProviderSendResult> {
    if (this.sendBehavior === "timeout") {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { rawResponse: { late: true } };
    }
    if (this.sendBehavior === "revoked") {
      const err = new Error("Access token revoked by user") as Error & {
        code?: string;
        statusCode?: number;
      };
      err.code = "TOKEN_REVOKED";
      err.statusCode = 401;
      throw err;
    }
    return {
      providerMessageId: `mock_msg_${randomUUID().slice(0, 8)}`,
      rawResponse: { error: 0, message: "Success" },
    };
  }

  getCapabilities(): ProviderCapabilityReport {
    return {
      provider: this.provider,
      implementationMode: "SIMULATED",
      capabilities: {
        outbound_cs_message: {
          capability: "outbound_cs_message",
          technicalState: "supported",
          implementationMode: "SIMULATED",
        },
        outbound_messenger: {
          capability: "outbound_messenger",
          technicalState: "supported",
          implementationMode: "SIMULATED",
        },
      },
    };
  }
}

describe.skipIf(!DATABASE_URL)(
  "Integration: Phase 2 Core Connector Engine, Queue, Dedup, Anti-False-Merge, DLQ & Outbound (Supabase Dev)",
  () => {
    const TENANT_ID = randomUUID();
    const TEST_QUEUE = `p2_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const MASTER_KEY = generateMasterKeyHex();
    const apiKey = generateTenantApiKey();

    let pool: Pool;
    let queue: QueueClient;
    let server: FastifyInstance;
    let zaloAdapter: MockTestAdapter;
    let fbAdapter: MockTestAdapter;
    let zaloConnId: string;
    let fbConnId: string;
    let consumerSigningSecret: string;

    const deliveredRequests: Array<{ headers: Record<string, string>; body: string }> = [];
    let mockConsumerResponse: HttpPostResponse = { status: 200, headers: {}, bodyText: "ok" };

    const mockHttpPost = async (
      _url: string,
      opts: { headers: Record<string, string>; body: string; timeoutMs: number },
    ): Promise<HttpPostResponse> => {
      deliveredRequests.push({ headers: opts.headers, body: opts.body });
      return mockConsumerResponse;
    };

    beforeAll(async () => {
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 3 });
      await migrateUp(pool, migrationsDir);
      queue = await createQueueClient(pool, { enforceAppRoleOnEnqueue: true });

      zaloAdapter = new MockTestAdapter("zalo");
      fbAdapter = new MockTestAdapter("facebook");
      const adapters = new AdapterRegistry();
      adapters.register(zaloAdapter);
      adapters.register(fbAdapter);

      // Seed test tenant & API key
      await pool.query("INSERT INTO tenants (id, name) VALUES ($1, 'Phase2 Integration Tenant')", [
        TENANT_ID,
      ]);
      await pool.query(
        `INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, status)
         VALUES ($1, 'Phase2 Test Key', $2, $3, ARRAY['*'], 'active')`,
        [TENANT_ID, apiKey.keyPrefix, apiKey.keyHash],
      );

      server = buildConnectorServer({
        pool,
        queue,
        adapters,
        masterEncryptionKey: MASTER_KEY,
        queueName: TEST_QUEUE,
        enforceAppRole: true,
      });
    });

    afterAll(async () => {
      await server.close();
      await pool.query("DELETE FROM tenants WHERE id = $1", [TENANT_ID]);
      if (queue.backend === "pgmq") {
        await pool.query("SELECT pgmq.drop_queue($1)", [TEST_QUEUE]).catch(() => undefined);
      }
      await pool.end();
    });

    const drainWorker = async (maxSteps = 10): Promise<number> => {
      let processed = 0;
      const adapters = new AdapterRegistry();
      adapters.register(zaloAdapter);
      adapters.register(fbAdapter);

      for (let i = 0; i < maxSteps; i++) {
        const didWork = await processNextQueueJob(
          {
            pool,
            queue,
            adapters,
            masterEncryptionKey: MASTER_KEY,
            queueName: TEST_QUEUE,
            outboundTimeoutMs: 80,
            enforceAppRole: true,
            allowSimulated: true,
            httpPost: mockHttpPost,
          },
          { tenantId: TENANT_ID },
        );
        if (!didWork) break;
        processed += 1;
      }
      return processed;
    };

    it("1. creates encrypted connections & consumer webhook subscription via REST API /v1", async () => {
      const zaloRes = await server.inject({
        method: "POST",
        url: "/v1/connections",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          provider: "zalo",
          account_identifier: `oa_p2_${TENANT_ID.slice(0, 8)}`,
          metadata: { oa_name: "Zalo Phase 2" },
          credentials: {
            access_token: "plain_zalo_access_token_should_never_be_in_db",
            refresh_token: "plain_zalo_refresh_token",
            webhook_secret: "zalo_webhook_secret_key",
          },
        },
      });
      expect(zaloRes.statusCode).toBe(201);
      zaloConnId = zaloRes.json().id;

      // Verify credentials stored encrypted (never plaintext)
      const credRow = await pool.query<{ encrypted_access_token: string }>(
        "SELECT encrypted_access_token FROM connection_credentials WHERE connection_id = $1",
        [zaloConnId],
      );
      expect(credRow.rows[0]?.encrypted_access_token.startsWith("v1:")).toBe(true);
      expect(credRow.rows[0]?.encrypted_access_token).not.toContain(
        "plain_zalo_access_token_should_never_be_in_db",
      );

      // Create second connection (Facebook) for Anti-False-Merge verification
      const fbRes = await server.inject({
        method: "POST",
        url: "/v1/connections",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          provider: "facebook",
          account_identifier: `fb_p2_${TENANT_ID.slice(0, 8)}`,
          metadata: { page_name: "FB Phase 2" },
          credentials: {
            access_token: "plain_fb_access_token",
            webhook_secret: "fb_webhook_secret_key",
          },
        },
      });
      expect(fbRes.statusCode).toBe(201);
      fbConnId = fbRes.json().id;

      // Subscribe Consumer Webhook
      const subRes = await server.inject({
        method: "POST",
        url: "/v1/webhook-subscriptions",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          target_url: "https://demo-crm.internal/api/webhook",
          subscribed_events: ["message.received"],
        },
      });
      expect(subRes.statusCode).toBe(201);
      consumerSigningSecret = subRes.json().signing_secret;
      expect(consumerSigningSecret.startsWith("whsec_")).toBe(true);
    });

    it("2. rejects tampered webhook signature with 401 and stores 0 provider_events (SCN-06)", async () => {
      const raw = JSON.stringify({
        event_id: "evt_tampered_1",
        account_id: `oa_p2_${TENANT_ID.slice(0, 8)}`,
        sender_id: "zalo_u_1",
        display_name: "Nguyễn Văn A",
        message_id: "msg_tampered_1",
        text: "Hello tampered",
      });

      const res = await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: {
          "content-type": "application/json",
          "x-test-signature": "deadbeef_invalid_signature",
        },
        payload: raw,
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("INVALID_SIGNATURE");

      const countRes = await pool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM provider_events WHERE tenant_id = $1",
        [TENANT_ID],
      );
      expect(Number(countRes.rows[0]?.cnt)).toBe(0);
    });

    it("3. ingests valid webhook, suppresses 3x duplicates (SCN-05), normalizes & delivers HMAC webhook", async () => {
      const raw = JSON.stringify({
        event_id: "evt_valid_1",
        account_id: `oa_p2_${TENANT_ID.slice(0, 8)}`,
        sender_id: "zalo_u_1",
        display_name: "Nguyễn Văn A",
        message_id: "msg_zalo_1",
        text: "Xin chào từ Zalo!",
        timestamp: "2026-12-18T08:00:00Z",
      });
      const validSig = createHmac("sha256", "zalo_webhook_secret_key").update(raw).digest("hex");

      // Send exact same webhook 3 times sequentially
      const r1 = await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: { "content-type": "application/json", "x-test-signature": validSig },
        payload: raw,
      });
      const r2 = await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: { "content-type": "application/json", "x-test-signature": validSig },
        payload: raw,
      });
      const r3 = await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: { "content-type": "application/json", "x-test-signature": validSig },
        payload: raw,
      });

      expect(r1.statusCode).toBe(200);
      expect(r1.json().duplicate).toBe(false);
      expect(r2.statusCode).toBe(200);
      expect(r2.json().duplicate).toBe(true);
      expect(r3.statusCode).toBe(200);
      expect(r3.json().duplicate).toBe(true);

      // Process ingest job + dispatch delivery job
      const steps = await drainWorker();
      expect(steps).toBeGreaterThanOrEqual(2);

      // Exactly 1 message stored & 1 HMAC-verified delivery sent to Consumer
      const msgCount = await pool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM messages WHERE tenant_id = $1",
        [TENANT_ID],
      );
      expect(Number(msgCount.rows[0]?.cnt)).toBe(1);

      expect(deliveredRequests).toHaveLength(1);
      const delivered = deliveredRequests[0]!;
      expect(
        verifyConsumerWebhookSignature(
          delivered.headers["X-Connector-Timestamp"]!,
          delivered.body,
          consumerSigningSecret,
          delivered.headers["X-Connector-Signature"]!,
        ),
      ).toBe(true);
    });

    it("4. enforces Anti-False-Merge: identical display_name on Facebook creates a separate Contact (SCN-04)", async () => {
      const fbRaw = JSON.stringify({
        event_id: "evt_fb_same_name",
        account_id: `fb_p2_${TENANT_ID.slice(0, 8)}`,
        sender_id: "fb_psid_999",
        display_name: "Nguyễn Văn A",
        message_id: "msg_fb_1",
        text: "Tôi cũng tên Nguyễn Văn A!",
        timestamp: "2026-12-18T08:05:00Z",
      });
      const fbSig = createHmac("sha256", "fb_webhook_secret_key").update(fbRaw).digest("hex");

      const res = await server.inject({
        method: "POST",
        url: "/webhooks/facebook",
        headers: { "content-type": "application/json", "x-test-signature": fbSig },
        payload: fbRaw,
      });
      expect(res.statusCode).toBe(200);

      await drainWorker();

      const contactsRes = await server.inject({
        method: "GET",
        url: "/v1/contacts",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(contactsRes.statusCode).toBe(200);
      const contacts = contactsRes.json().data as Array<{ id: string; display_name: string }>;
      const sameName = contacts.filter((c) => c.display_name === "Nguyễn Văn A");
      expect(sameName).toHaveLength(2);
      expect(sameName[0]?.id).not.toBe(sameName[1]?.id);
    });

    it("5. handles transient backoff (503), permanent DLQ routing (400), and safe Replay with parent_correlation_id (SCN-08/09/10)", async () => {
      // Transient 503 first
      mockConsumerResponse = { status: 503, headers: {}, bodyText: "Service Unavailable" };
      const raw503 = JSON.stringify({
        event_id: "evt_retry_503",
        account_id: `oa_p2_${TENANT_ID.slice(0, 8)}`,
        sender_id: "zalo_u_1",
        display_name: "Nguyễn Văn A",
        message_id: "msg_zalo_503",
        text: "Trigger 503 backoff",
        timestamp: "2026-12-18T08:10:00Z",
      });
      const sig503 = createHmac("sha256", "zalo_webhook_secret_key").update(raw503).digest("hex");
      await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: { "content-type": "application/json", "x-test-signature": sig503 },
        payload: raw503,
      });
      await drainWorker(3);

      const retryingRow = await pool.query<{
        status: string;
        attempt_count: number;
        next_retry_at: Date | null;
      }>(
        "SELECT status, attempt_count, next_retry_at FROM webhook_deliveries WHERE tenant_id = $1 AND status = 'retrying'",
        [TENANT_ID],
      );
      expect(retryingRow.rows).toHaveLength(1);
      expect(retryingRow.rows[0]?.attempt_count).toBe(1);
      expect(retryingRow.rows[0]?.next_retry_at).not.toBeNull();

      // Permanent 400 -> DLQ -> Replay -> 200 Delivered
      mockConsumerResponse = { status: 400, headers: {}, bodyText: "Bad Request" };
      const raw400 = JSON.stringify({
        event_id: "evt_dlq_400",
        account_id: `oa_p2_${TENANT_ID.slice(0, 8)}`,
        sender_id: "zalo_u_1",
        display_name: "Nguyễn Văn A",
        message_id: "msg_zalo_400",
        text: "Trigger DLQ 400",
        timestamp: "2026-12-18T08:12:00Z",
      });
      const sig400 = createHmac("sha256", "zalo_webhook_secret_key").update(raw400).digest("hex");
      await server.inject({
        method: "POST",
        url: "/webhooks/zalo",
        headers: { "content-type": "application/json", "x-test-signature": sig400 },
        payload: raw400,
      });
      await drainWorker(4);

      const dlqListRes = await server.inject({
        method: "GET",
        url: "/v1/dlq?status=open",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(dlqListRes.statusCode).toBe(200);
      const openDlq = dlqListRes.json().data as Array<{ id: string; correlation_id: string }>;
      expect(openDlq.length).toBeGreaterThanOrEqual(1);
      const targetDlq = openDlq[0]!;

      // Fix Consumer & Replay DLQ
      mockConsumerResponse = { status: 200, headers: {}, bodyText: "ok" };
      const replayRes = await server.inject({
        method: "POST",
        url: `/v1/dlq/${targetDlq.id}/replay`,
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(replayRes.statusCode).toBe(202);
      const replayBody = replayRes.json();
      expect(replayBody.status).toBe("replayed");
      expect(replayBody.parent_correlation_id).toBe(targetDlq.correlation_id);
      expect(replayBody.correlation_id).not.toBe(targetDlq.correlation_id);

      await drainWorker(4);

      const auditRes = await pool.query<{ action: string; parent_correlation_id: string }>(
        "SELECT action, parent_correlation_id FROM audit_logs WHERE tenant_id = $1 AND action = 'dlq.replayed'",
        [TENANT_ID],
      );
      expect(auditRes.rows).toHaveLength(1);
      expect(auditRes.rows[0]?.parent_correlation_id).toBe(targetDlq.correlation_id);
    });

    it("6. enforces Outbound Idempotency-Key, Ambiguous Timeout (SCN-11), and Revoked Connection (SCN-12)", async () => {
      // Missing Idempotency-Key -> 400
      const missingKeyRes = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
        payload: {
          connection_id: zaloConnId,
          recipient_id: "zalo_u_1",
          message_type: "text",
          content: { text: "No key" },
        },
      });
      expect(missingKeyRes.statusCode).toBe(400);
      expect(missingKeyRes.json().error.code).toBe("MISSING_IDEMPOTENCY_KEY");

      // Ambiguous timeout -> unknown_reconciliation_required (never blind auto-retry)
      zaloAdapter.sendBehavior = "timeout";
      const idemKey = `cmd_timeout_${randomUUID().slice(0, 8)}`;
      const send1 = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          "idempotency-key": idemKey,
        },
        payload: {
          connection_id: zaloConnId,
          recipient_id: "zalo_u_1",
          message_type: "text",
          content: { text: "Timeout test" },
        },
      });
      expect(send1.statusCode).toBe(202);

      // Duplicate Idempotency-Key returns SAME command_id
      const send1Dup = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          "idempotency-key": idemKey,
        },
        payload: {
          connection_id: zaloConnId,
          recipient_id: "zalo_u_1",
          message_type: "text",
          content: { text: "Timeout test" },
        },
      });
      expect(send1Dup.json().command_id).toBe(send1.json().command_id);

      await drainWorker(3);

      const cmdStatus = await server.inject({
        method: "GET",
        url: `/v1/outbound-commands/${send1.json().command_id}`,
        headers: { authorization: `Bearer ${apiKey.rawKey}` },
      });
      expect(cmdStatus.statusCode).toBe(200);
      expect(cmdStatus.json().status).toBe("unknown_reconciliation_required");

      // Revoked token -> transitions connection to reauthorization_required & blocks future outbound
      zaloAdapter.sendBehavior = "revoked";
      const sendRevoked = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          "idempotency-key": `cmd_revoked_${randomUUID().slice(0, 8)}`,
        },
        payload: {
          connection_id: zaloConnId,
          recipient_id: "zalo_u_1",
          message_type: "text",
          content: { text: "Trigger revoke" },
        },
      });
      expect(sendRevoked.statusCode).toBe(202);
      await drainWorker(3);

      const blockedAfterRevoke = await server.inject({
        method: "POST",
        url: "/v1/messages",
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          "idempotency-key": `cmd_blocked_${randomUUID().slice(0, 8)}`,
        },
        payload: {
          connection_id: zaloConnId,
          recipient_id: "zalo_u_1",
          message_type: "text",
          content: { text: "Should be rejected" },
        },
      });
      expect(blockedAfterRevoke.statusCode).toBe(409);
      expect(blockedAfterRevoke.json().error.code).toBe("CONNECTION_NOT_ACTIVE");
      expect(fbConnId).toBeTruthy();
    });
  },
);
