import { describe, expect, it } from "vitest";
import {
  generateFacebookChallengeQuery,
  generateSignedWebhookBatch,
  generateSignedWebhookEvent,
  verifyFacebookWebhookSignature,
  verifyTikTokWebhookSignature,
  verifyZaloWebhookSignature,
} from "@connector-platform/simulator";

describe("packages/simulator — Payloads & Cryptographic Signatures (Zalo, Facebook, TikTok)", () => {
  it("generates and verifies Zalo OA events (text, image, follow) and detects tampering", () => {
    const secret = "zalo_secret_mac_key_123";
    const appId = "zalo_app_999";

    const validText = generateSignedWebhookEvent({
      provider: "zalo",
      accountIdentifier: "oa_12345",
      secret,
      appId,
      eventKind: "user_send_text",
      signatureMode: "valid",
    });

    expect(validText.headers["mac"]?.startsWith("mac=")).toBe(true);
    expect(
      verifyZaloWebhookSignature(
        appId,
        validText.rawBody,
        String(validText.payload.timestamp),
        secret,
        validText.headers["mac"]!,
      ),
    ).toBe(true);

    const badSig = generateSignedWebhookEvent({
      provider: "zalo",
      accountIdentifier: "oa_12345",
      secret,
      appId,
      eventKind: "user_send_image",
      signatureMode: "bad_signature",
    });
    expect(
      verifyZaloWebhookSignature(
        appId,
        badSig.rawBody,
        String(badSig.payload.timestamp),
        secret,
        badSig.headers["mac"]!,
      ),
    ).toBe(false);

    const tamperedBody = generateSignedWebhookEvent({
      provider: "zalo",
      accountIdentifier: "oa_12345",
      secret,
      appId,
      eventKind: "follow",
      signatureMode: "tampered_body",
    });
    expect(
      verifyZaloWebhookSignature(
        appId,
        tamperedBody.rawBody,
        String(tamperedBody.payload.timestamp),
        secret,
        tamperedBody.headers["mac"]!,
      ),
    ).toBe(false);
  });

  it("generates and verifies Facebook Fanpage events (messenger, leadgen, GET challenge)", () => {
    const secret = "fb_app_secret_xyz";

    const validMsg = generateSignedWebhookEvent({
      provider: "facebook",
      accountIdentifier: "page_888",
      secret,
      eventKind: "messenger_text",
      signatureMode: "valid",
    });
    expect(validMsg.headers["x-hub-signature-256"]?.startsWith("sha256=")).toBe(true);
    expect(
      verifyFacebookWebhookSignature(
        validMsg.rawBody,
        secret,
        validMsg.headers["x-hub-signature-256"]!,
      ),
    ).toBe(true);

    const tamperedLead = generateSignedWebhookEvent({
      provider: "facebook",
      accountIdentifier: "page_888",
      secret,
      eventKind: "leadgen",
      signatureMode: "tampered_body",
    });
    expect(
      verifyFacebookWebhookSignature(
        tamperedLead.rawBody,
        secret,
        tamperedLead.headers["x-hub-signature-256"]!,
      ),
    ).toBe(false);

    const challenge = generateFacebookChallengeQuery("my_verify_token", "ch_123");
    expect(challenge).toEqual({
      "hub.mode": "subscribe",
      "hub.verify_token": "my_verify_token",
      "hub.challenge": "ch_123",
    });
  });

  it("generates and verifies TikTok Business Lead Generation events and detects tampering", () => {
    const secret = "tiktok_webhook_secret_456";

    const validLead = generateSignedWebhookEvent({
      provider: "tiktok",
      accountIdentifier: "adv_777",
      secret,
      eventKind: "lead_generation",
      signatureMode: "valid",
    });
    expect(validLead.headers["x-tiktok-signature"]).toMatch(/^t=\d+,s=[0-9a-f]{64}$/);
    expect(
      verifyTikTokWebhookSignature(
        validLead.rawBody,
        secret,
        validLead.headers["x-tiktok-signature"]!,
      ),
    ).toBe(true);

    const badSigLead = generateSignedWebhookEvent({
      provider: "tiktok",
      accountIdentifier: "adv_777",
      secret,
      eventKind: "lead_generation",
      signatureMode: "bad_signature",
    });
    expect(
      verifyTikTokWebhookSignature(
        badSigLead.rawBody,
        secret,
        badSigLead.headers["x-tiktok-signature"]!,
      ),
    ).toBe(false);
  });

  it("generates a 100-event batch with exact valid/invalid ratio (80 valid + 20 invalid)", () => {
    const batch = generateSignedWebhookBatch({
      provider: "zalo",
      accountIdentifier: "oa_batch_01",
      secret: "batch_secret",
      count: 100,
      invalidRatio: 0.2,
    });

    expect(batch).toHaveLength(100);
    const validEvents = batch.filter((e) => e.signatureValid);
    const invalidEvents = batch.filter((e) => !e.signatureValid);
    expect(validEvents).toHaveLength(80);
    expect(invalidEvents).toHaveLength(20);
    expect(invalidEvents.filter((e) => e.signatureMode === "bad_signature")).toHaveLength(10);
    expect(invalidEvents.filter((e) => e.signatureMode === "tampered_body")).toHaveLength(10);
  });
});
