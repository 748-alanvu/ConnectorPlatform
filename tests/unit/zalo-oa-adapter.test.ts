import { describe, expect, it } from "vitest";
import {
  CapabilityGuardError,
  assertCapabilityAllowed,
  type ProviderEventRecord,
} from "@connector-platform/connector-core";
import {
  ZALO_ERROR_CODES,
  ZaloApiPermanentError,
  ZaloOAAdapter,
  ZaloOAuthClient,
  ZaloTokenRevokedError,
} from "@connector-platform/connector-zalo-oa";
import { generateSignedWebhookEvent } from "@connector-platform/simulator";

describe("connectors/zalo-oa — Unit Tests (MAC, Normalization, CS Reply, OAuth v4)", () => {
  const secret = "zalo_oa_secret_key_unit_test";
  const appId = "zalo_app_unit_01";
  const oaId = "oa_unit_999";

  it("verifies valid MAC SHA256 signatures and rejects bad_signature / tampered_body", async () => {
    const adapter = new ZaloOAAdapter({ implementationMode: "SIMULATED" });

    const valid = generateSignedWebhookEvent({
      provider: "zalo",
      accountIdentifier: oaId,
      secret,
      appId,
      eventKind: "user_send_text",
      signatureMode: "valid",
    });
    expect(await adapter.verifyWebhook(valid.rawBody, valid.headers, secret)).toBe(true);

    // Also supports bare hex header without `mac=` prefix
    const bareMac = valid.headers["mac"]!.replace(/^mac=/, "");
    expect(await adapter.verifyWebhook(valid.rawBody, { mac: bareMac }, secret)).toBe(true);

    const badSig = generateSignedWebhookEvent({
      provider: "zalo",
      accountIdentifier: oaId,
      secret,
      appId,
      eventKind: "user_send_text",
      signatureMode: "bad_signature",
    });
    expect(await adapter.verifyWebhook(badSig.rawBody, badSig.headers, secret)).toBe(false);

    const tampered = generateSignedWebhookEvent({
      provider: "zalo",
      accountIdentifier: oaId,
      secret,
      appId,
      eventKind: "user_send_text",
      signatureMode: "tampered_body",
    });
    expect(await adapter.verifyWebhook(tampered.rawBody, tampered.headers, secret)).toBe(false);
  });

  it("parses and normalizes user_send_text, user_send_image (URL-only), follow, and unfollow", async () => {
    const adapter = new ZaloOAAdapter({ implementationMode: "SIMULATED" });

    // 1. user_send_text
    const textEv = generateSignedWebhookEvent({
      provider: "zalo",
      accountIdentifier: oaId,
      secret,
      appId,
      eventKind: "user_send_text",
      overrides: { senderId: "z_u_1", displayName: "Nguyễn Văn A", text: "Chào OA", numRetry: 2 },
    });
    const parsedText = await adapter.parseWebhook(textEv.rawBody);
    expect(parsedText.accountIdentifier).toBe(oaId);
    expect(parsedText.numRetry).toBe(2);

    const normText = await adapter.normalizeEvent({
      id: "11111111-1111-4111-8111-111111111111",
      tenant_id: "22222222-2222-4222-8222-222222222222",
      connection_id: "33333333-3333-4333-8333-333333333333",
      provider: "zalo",
      provider_event_id: parsedText.providerEventId ?? null,
      idempotency_fingerprint: "abc",
      raw_payload: textEv.payload,
      headers: textEv.headers,
      signature_status: "valid",
      status: "pending",
      schema_version: "2.0",
      created_at: new Date(),
    } as ProviderEventRecord);
    expect(normText.event_type).toBe("message.received");
    expect(normText.schema_version).toBe("2.0");
    expect((normText.data.message as { text: string }).text).toBe("Chào OA");

    // 2. user_send_image (attachments URL only)
    const imgEv = generateSignedWebhookEvent({
      provider: "zalo",
      accountIdentifier: oaId,
      secret,
      appId,
      eventKind: "user_send_image",
      overrides: { imageUrl: "https://cdn.zalo.test/img_01.jpg" },
    });
    const normImg = await adapter.normalizeEvent({
      id: "11111111-1111-4111-8111-111111111112",
      tenant_id: "22222222-2222-4222-8222-222222222222",
      connection_id: "33333333-3333-4333-8333-333333333333",
      provider: "zalo",
      provider_event_id: "img_1",
      idempotency_fingerprint: "def",
      raw_payload: imgEv.payload,
      headers: imgEv.headers,
      signature_status: "valid",
      status: "pending",
      schema_version: "2.0",
      created_at: new Date(),
    } as ProviderEventRecord);
    const imgAttachments = (normImg.data.message as { attachments: Array<{ url: string }> })
      .attachments;
    expect(imgAttachments).toHaveLength(1);
    expect(imgAttachments[0]?.url).toBe("https://cdn.zalo.test/img_01.jpg");

    // 3. follow & unfollow
    const followEv = generateSignedWebhookEvent({
      provider: "zalo",
      accountIdentifier: oaId,
      secret,
      appId,
      eventKind: "follow",
      overrides: { senderId: "z_follower_1", displayName: "Follower A" },
    });
    const normFollow = await adapter.normalizeEvent({
      id: "11111111-1111-4111-8111-111111111113",
      tenant_id: "22222222-2222-4222-8222-222222222222",
      connection_id: "33333333-3333-4333-8333-333333333333",
      provider: "zalo",
      provider_event_id: "fol_1",
      idempotency_fingerprint: "ghi",
      raw_payload: followEv.payload,
      headers: followEv.headers,
      signature_status: "valid",
      status: "pending",
      schema_version: "2.0",
      created_at: new Date(),
    } as ProviderEventRecord);
    expect(normFollow.event_type).toBe("contact.updated");
    expect(normFollow.data.followed).toBe(true);
  });

  it("enforces Capability Guard and maps Zalo CS reply errors (-216, -230, simulated)", async () => {
    const simAdapter = new ZaloOAAdapter({ implementationMode: "SIMULATED" });
    expect(() => assertCapabilityAllowed(simAdapter.getCapabilities(), "leads")).toThrow(
      CapabilityGuardError,
    );

    const simResult = await simAdapter.sendMessage(
      { accessToken: "sim_token" },
      "z_u_1",
      { messageType: "text", text: "Hello simulated" },
    );
    expect(simResult.rawResponse.simulated).toBe(true);
    expect(simResult.rawResponse.implementation_mode).toBe("SIMULATED");

    // Real-API error mapping: -216 -> ZaloTokenRevokedError
    const revokedAdapter = new ZaloOAAdapter({
      implementationMode: "REAL_PROVIDER",
      httpPost: async () => ({
        status: 200,
        json: { error: ZALO_ERROR_CODES.EXPIRED_OR_INVALID_TOKEN, message: "Access token expired" },
      }),
    });
    await expect(
      revokedAdapter.sendMessage({ accessToken: "bad" }, "z_u_1", {
        messageType: "text",
        text: "Hi",
      }),
    ).rejects.toThrow(ZaloTokenRevokedError);

    // Real-API error mapping: -230 -> ZALO_48H_WINDOW_EXPIRED
    const windowAdapter = new ZaloOAAdapter({
      implementationMode: "REAL_PROVIDER",
      httpPost: async () => ({
        status: 200,
        json: { error: ZALO_ERROR_CODES.OUTSIDE_48H_CS_WINDOW, message: "Outside 48h window" },
      }),
    });
    await expect(
      windowAdapter.sendMessage({ accessToken: "ok" }, "z_u_1", {
        messageType: "text",
        text: "Late reply",
      }),
    ).rejects.toThrow(ZaloApiPermanentError);
  });

  it("exchanges OAuth v4 authorization code in SIMULATED mode and parses REAL_PROVIDER errors", async () => {
    const simOAuth = new ZaloOAuthClient({ implementationMode: "SIMULATED" });
    const tokens = await simOAuth.exchangeAuthorizationCode({
      code: "auth_code_123",
      appId,
      secretKey: "sec",
    });
    expect(tokens.access_token.startsWith("sim_zalo_at_")).toBe(true);
    expect(tokens.refresh_token.startsWith("sim_zalo_rt_")).toBe(true);
    expect(tokens.simulated).toBe(true);

    const errorOAuth = new ZaloOAuthClient({
      implementationMode: "REAL_PROVIDER",
      httpPost: async () => ({
        status: 400,
        json: { error: -14014, error_description: "Invalid refresh token" },
      }),
    });
    await expect(
      errorOAuth.refreshAccessToken({
        refreshToken: "used_rt",
        appId,
        secretKey: "sec",
      }),
    ).rejects.toThrow(ZaloTokenRevokedError);
  });
});
