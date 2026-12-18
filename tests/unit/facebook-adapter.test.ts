import { describe, expect, it } from "vitest";
import {
  CapabilityGuardError,
  type ProviderEventRecord,
} from "@connector-platform/connector-core";
import {
  FACEBOOK_ERROR_CODES,
  FACEBOOK_GRAPH_API_VERSION,
  FacebookAdapter,
  FacebookApiPermanentError,
  FacebookTokenRevokedError,
} from "@connector-platform/connector-facebook";
import {
  generateFacebookChallengeQuery,
  generateSignedWebhookEvent,
} from "@connector-platform/simulator";

describe("connectors/facebook — Unit Tests (v19.0, GET Challenge, X-Hub-Signature-256, Lead Ads, Guard)", () => {
  const appSecret = "fb_app_secret_unit_123";
  const pageId = "page_unit_888";

  it("handles Meta GET Challenge Verification cleanly", () => {
    const adapter = new FacebookAdapter({ implementationMode: "SIMULATED" });
    const query = generateFacebookChallengeQuery("my_verify_token", "challenge_xyz");

    expect(adapter.verifyChallenge(query, "my_verify_token")).toEqual({
      ok: true,
      challenge: "challenge_xyz",
    });
    expect(adapter.verifyChallenge(query, "wrong_token")).toEqual({ ok: false });
    expect(
      adapter.verifyChallenge({ ...query, "hub.mode": "unsubscribe" }, "my_verify_token"),
    ).toEqual({ ok: false });
  });

  it("verifies X-Hub-Signature-256 on raw bytes and rejects bad_signature / tampered_body", async () => {
    const adapter = new FacebookAdapter({ implementationMode: "SIMULATED" });

    const valid = generateSignedWebhookEvent({
      provider: "facebook",
      accountIdentifier: pageId,
      secret: appSecret,
      eventKind: "messenger_text",
      signatureMode: "valid",
    });
    expect(await adapter.verifyWebhook(valid.rawBody, valid.headers, appSecret)).toBe(true);

    const badSig = generateSignedWebhookEvent({
      provider: "facebook",
      accountIdentifier: pageId,
      secret: appSecret,
      eventKind: "messenger_text",
      signatureMode: "bad_signature",
    });
    expect(await adapter.verifyWebhook(badSig.rawBody, badSig.headers, appSecret)).toBe(false);

    const tampered = generateSignedWebhookEvent({
      provider: "facebook",
      accountIdentifier: pageId,
      secret: appSecret,
      eventKind: "leadgen",
      signatureMode: "tampered_body",
    });
    expect(await adapter.verifyWebhook(tampered.rawBody, tampered.headers, appSecret)).toBe(false);
  });

  it("normalizes Messenger messages and Lead Ads (including Graph v19.0 GET /{leadgen_id} fetch)", async () => {
    const adapter = new FacebookAdapter({ implementationMode: "SIMULATED" });

    // 1. Messenger text
    const msgEv = generateSignedWebhookEvent({
      provider: "facebook",
      accountIdentifier: pageId,
      secret: appSecret,
      eventKind: "messenger_text",
      overrides: { senderId: "psid_1", displayName: "Nguyễn Văn A", text: "Tư vấn sản phẩm" },
    });
    const parsedMsg = await adapter.parseWebhook(msgEv.rawBody);
    expect(parsedMsg.accountIdentifier).toBe(pageId);
    expect(parsedMsg.eventType).toBe("messages");

    const normMsg = await adapter.normalizeEvent({
      id: "11111111-1111-4111-8111-111111111111",
      tenant_id: "22222222-2222-4222-8222-222222222222",
      connection_id: "33333333-3333-4333-8333-333333333333",
      provider: "facebook",
      provider_event_id: parsedMsg.providerEventId ?? null,
      idempotency_fingerprint: "fp1",
      raw_payload: msgEv.payload,
      headers: msgEv.headers,
      signature_status: "valid",
      status: "pending",
      schema_version: "2.0",
      created_at: new Date(),
    } as ProviderEventRecord);
    expect(normMsg.event_type).toBe("message.received");
    expect(normMsg.data.graph_api_version).toBe(FACEBOOK_GRAPH_API_VERSION);
    expect((normMsg.data.message as { text: string }).text).toBe("Tư vấn sản phẩm");

    // 2. Lead Ads with Graph API v19.0 fetch (90-day retention endpoint)
    let calledUrl = "";
    const graphLeadAdapter = new FacebookAdapter({
      implementationMode: "SIMULATED",
      pageAccessToken: "mock_page_token",
      httpGet: async (url) => {
        calledUrl = url;
        return {
          status: 200,
          json: {
            id: "fb_lead_90d_1",
            form_id: "form_enterprise",
            created_time: "2026-12-18T08:00:00Z",
            field_data: [
              { name: "full_name", values: ["Lê Thị C"] },
              { name: "phone_number", values: ["+84912345678"] },
              { name: "email", values: ["lethic@example.com"] },
            ],
          },
        };
      },
    });

    const leadEv = generateSignedWebhookEvent({
      provider: "facebook",
      accountIdentifier: pageId,
      secret: appSecret,
      eventKind: "leadgen",
      overrides: { eventId: "fb_lead_90d_1" },
    });
    const normLead = await graphLeadAdapter.normalizeEvent({
      id: "11111111-1111-4111-8111-111111111112",
      tenant_id: "22222222-2222-4222-8222-222222222222",
      connection_id: "33333333-3333-4333-8333-333333333333",
      provider: "facebook",
      provider_event_id: "fb_lead_90d_1",
      idempotency_fingerprint: "fp2",
      raw_payload: leadEv.payload,
      headers: leadEv.headers,
      signature_status: "valid",
      status: "pending",
      schema_version: "2.0",
      created_at: new Date(),
    } as ProviderEventRecord);

    expect(calledUrl).toContain("https://graph.facebook.com/v19.0/fb_lead_90d_1");
    expect(normLead.event_type).toBe("lead.created");
    expect((normLead.data.lead_data as Record<string, unknown>).full_name).toBe("Lê Thị C");
    expect((normLead.data.lead_data as Record<string, unknown>).phone_number).toBe("+84912345678");
  });

  it("blocks PENDING_PERMISSION via CapabilityGuard and maps Graph v19.0 errors (190, 2018278, 90d expired)", async () => {
    const lockedAdapter = new FacebookAdapter({ implementationMode: "PENDING_PERMISSION" });
    await expect(
      lockedAdapter.sendMessage({ accessToken: "t" }, "psid_1", {
        messageType: "text",
        text: "Blocked",
      }),
    ).rejects.toThrow(CapabilityGuardError);

    // SIMULATED mode succeeds transparently
    const simAdapter = new FacebookAdapter({ implementationMode: "SIMULATED" });
    const simRes = await simAdapter.sendMessage({ accessToken: "t" }, "psid_1", {
      messageType: "text",
      text: "Hello sim",
    });
    expect(simRes.rawResponse.simulated).toBe(true);
    expect(simRes.rawResponse.graph_api_version).toBe("v19.0");

    // Token revoked (code 190)
    const revokedAdapter = new FacebookAdapter({
      implementationMode: "SIMULATED",
      httpPost: async () => ({
        status: 400,
        json: {
          error: {
            code: FACEBOOK_ERROR_CODES.OAUTH_TOKEN_INVALID_OR_EXPIRED,
            message: "Error validating access token",
          },
        },
      }),
    });
    await expect(
      revokedAdapter.sendMessage({ accessToken: "expired" }, "psid_1", {
        messageType: "text",
        text: "Hi",
      }),
    ).rejects.toThrow(FacebookTokenRevokedError);

    // Outside 24h window (subcode 2018278)
    const windowAdapter = new FacebookAdapter({
      implementationMode: "SIMULATED",
      httpPost: async () => ({
        status: 400,
        json: {
          error: {
            code: 10,
            error_subcode: FACEBOOK_ERROR_CODES.MESSENGER_OUTSIDE_24H_SUBCODE,
            message: "This message is sent outside of allowed window.",
          },
        },
      }),
    });
    await expect(
      windowAdapter.sendMessage({ accessToken: "ok" }, "psid_1", {
        messageType: "text",
        text: "Late reply",
      }),
    ).rejects.toThrow(FacebookApiPermanentError);

    // Lead Ads 90-day retention expired (404 / code 100)
    const expiredLeadAdapter = new FacebookAdapter({
      implementationMode: "SIMULATED",
      httpGet: async () => ({
        status: 404,
        json: {
          error: { code: FACEBOOK_ERROR_CODES.OBJECT_NOT_FOUND_OR_EXPIRED, message: "Not found" },
        },
      }),
    });
    await expect(expiredLeadAdapter.fetchLeadDetails("old_lead_91d", "tok")).rejects.toThrow(
      FacebookApiPermanentError,
    );
  });
});
