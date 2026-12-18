import { describe, expect, it } from "vitest";
import {
  CapabilityGuardError,
  type ProviderEventRecord,
} from "@connector-platform/connector-core";
import {
  TIKTOK_ERROR_CODES,
  TIKTOK_OPEN_API_VERSION,
  TikTokAdapter,
  TikTokRateLimitError,
  TikTokTokenRevokedError,
} from "@connector-platform/connector-tiktok";
import { generateSignedWebhookEvent } from "@connector-platform/simulator";

describe("connectors/tiktok — Unit Tests (v1.3 Lead Generation, Hybrid Polling & Capability Guard)", () => {
  const secret = "tiktok_unit_secret_key_123";
  const advId = "adv_unit_777";

  it("verifies X-TikTok-Signature on raw bytes and rejects bad_signature / tampered_body", async () => {
    const adapter = new TikTokAdapter({ implementationMode: "SIMULATED", advertiserId: advId });

    const valid = generateSignedWebhookEvent({
      provider: "tiktok",
      accountIdentifier: advId,
      secret,
      eventKind: "lead_generation",
      signatureMode: "valid",
    });
    expect(await adapter.verifyWebhook(valid.rawBody, valid.headers, secret)).toBe(true);

    const badSig = generateSignedWebhookEvent({
      provider: "tiktok",
      accountIdentifier: advId,
      secret,
      eventKind: "lead_generation",
      signatureMode: "bad_signature",
    });
    expect(await adapter.verifyWebhook(badSig.rawBody, badSig.headers, secret)).toBe(false);

    const tampered = generateSignedWebhookEvent({
      provider: "tiktok",
      accountIdentifier: advId,
      secret,
      eventKind: "lead_generation",
      signatureMode: "tampered_body",
    });
    expect(await adapter.verifyWebhook(tampered.rawBody, tampered.headers, secret)).toBe(false);
  });

  it("parses and normalizes TikTok Lead fields[] into Canonical lead.created without data loss", async () => {
    const adapter = new TikTokAdapter({ implementationMode: "SIMULATED", advertiserId: advId });

    const ev = generateSignedWebhookEvent({
      provider: "tiktok",
      accountIdentifier: advId,
      secret,
      eventKind: "lead_generation",
      overrides: {
        eventId: "tiktok_lead_998877",
        displayName: "Trần Thị B",
        phoneNumber: "+84988776655",
        email: "tranthib@example.com",
      },
    });

    const parsed = await adapter.parseWebhook(ev.rawBody);
    expect(parsed.accountIdentifier).toBe(advId);
    expect(parsed.providerEventId).toBe("tiktok_lead_998877");

    const normalized = await adapter.normalizeEvent({
      id: "11111111-1111-4111-8111-111111111111",
      tenant_id: "22222222-2222-4222-8222-222222222222",
      connection_id: "33333333-3333-4333-8333-333333333333",
      provider: "tiktok",
      provider_event_id: parsed.providerEventId ?? null,
      idempotency_fingerprint: "fp_tt_1",
      raw_payload: ev.payload,
      headers: ev.headers,
      signature_status: "valid",
      status: "pending",
      schema_version: "2.0",
      created_at: new Date(),
    } as ProviderEventRecord);

    expect(normalized.event_type).toBe("lead.created");
    expect(normalized.schema_version).toBe("2.0");
    expect(normalized.data.open_api_version).toBe(TIKTOK_OPEN_API_VERSION);
    expect(normalized.data.lead_id).toBe("tiktok_lead_998877");

    const leadData = normalized.data.lead_data as Record<string, unknown>;
    expect(leadData.full_name).toBe("Trần Thị B");
    expect(leadData.phone_number).toBe("+84988776655");
    expect(leadData.email).toBe("tranthib@example.com");
    expect(leadData.interested_product).toBe("Cloud Backup Solution");
  });

  it("hard-blocks TikTok sendMessage via CapabilityGuard (messaging = unsupported)", async () => {
    const adapter = new TikTokAdapter({ implementationMode: "SIMULATED" });
    await expect(
      adapter.sendMessage({ accessToken: "t" }, "u1", { messageType: "text", text: "Blocked" }),
    ).rejects.toThrow(CapabilityGuardError);
  });

  it("executes SIMULATED pollSync cursor pagination and maps v1.3 rate-limit (40100/429) & revoked token (40105)", async () => {
    const simAdapter = new TikTokAdapter({
      implementationMode: "SIMULATED",
      advertiserId: advId,
    });
    const page1 = await simAdapter.pollSync({ accessToken: "sim" }, null);
    expect(page1.events).toHaveLength(1);
    expect(page1.nextCursor).toBe("sim_cursor_page_2");

    const page2 = await simAdapter.pollSync({ accessToken: "sim" }, page1.nextCursor);
    expect(page2.events).toHaveLength(1);
    expect(page2.nextCursor).toBe("sim_cursor_done");

    const page3 = await simAdapter.pollSync({ accessToken: "sim" }, page2.nextCursor);
    expect(page3.events).toHaveLength(0);

    // Rate limit 429 / 40100
    const rateLimited = new TikTokAdapter({
      implementationMode: "REAL_PROVIDER",
      advertiserId: advId,
      httpPost: async () => ({
        status: 429,
        headers: { "retry-after": "30" },
        json: { code: TIKTOK_ERROR_CODES.RATE_LIMITED, message: "Rate limit exceeded" },
      }),
    });
    await expect(rateLimited.pollSync({ accessToken: "ok" }, null)).rejects.toThrow(
      TikTokRateLimitError,
    );

    // Revoked token 40105
    const revoked = new TikTokAdapter({
      implementationMode: "REAL_PROVIDER",
      advertiserId: advId,
      httpPost: async () => ({
        status: 200,
        headers: {},
        json: { code: TIKTOK_ERROR_CODES.ACCESS_TOKEN_INVALID, message: "Invalid Access-Token" },
      }),
    });
    await expect(revoked.pollSync({ accessToken: "bad" }, null)).rejects.toThrow(
      TikTokTokenRevokedError,
    );
  });
});
