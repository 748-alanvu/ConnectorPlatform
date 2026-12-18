import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { BusinessProvider } from "@connector-platform/connector-core";

export type SignatureTamperMode = "valid" | "bad_signature" | "tampered_body";

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Zalo OA Webhook MAC (Spec Section 5 & 9.1):
 * sha256(appId + rawBody + timestamp + oaSecretKey) -> header `mac: mac=<hex>`
 */
export function signZaloWebhook(
  appId: string,
  rawBody: Buffer,
  timestamp: string,
  oaSecretKey: string,
): string {
  const digest = createHash("sha256")
    .update(appId, "utf8")
    .update(rawBody)
    .update(timestamp, "utf8")
    .update(oaSecretKey, "utf8")
    .digest("hex");
  return `mac=${digest}`;
}

export function verifyZaloWebhookSignature(
  appId: string,
  rawBody: Buffer,
  timestamp: string,
  oaSecretKey: string,
  headerValue: string,
): boolean {
  const expected = signZaloWebhook(appId, rawBody, timestamp, oaSecretKey);
  const normalized = headerValue.startsWith("mac=") ? headerValue : `mac=${headerValue}`;
  return safeEqualUtf8(expected, normalized);
}

/**
 * Facebook Fanpage Webhook Signature (Meta Graph API):
 * header `X-Hub-Signature-256: sha256=<hex(HMAC-SHA256(rawBody, appSecret))>`
 */
export function signFacebookWebhook(rawBody: Buffer, appSecret: string): string {
  const digest = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return `sha256=${digest}`;
}

export function verifyFacebookWebhookSignature(
  rawBody: Buffer,
  appSecret: string,
  headerValue: string,
): boolean {
  const expected = signFacebookWebhook(rawBody, appSecret);
  return safeEqualUtf8(expected, headerValue);
}

/**
 * TikTok Business Webhook Signature:
 * header `X-TikTok-Signature: t=<unix_sec>,s=<hex(HMAC-SHA256(t + "." + rawBody, secret))>`
 */
export function signTikTokWebhook(
  rawBody: Buffer,
  timestampUnixSeconds: string,
  webhookSecret: string,
): string {
  const digest = createHmac("sha256", webhookSecret)
    .update(`${timestampUnixSeconds}.`, "utf8")
    .update(rawBody)
    .digest("hex");
  return `t=${timestampUnixSeconds},s=${digest}`;
}

export function verifyTikTokWebhookSignature(
  rawBody: Buffer,
  webhookSecret: string,
  headerValue: string,
): boolean {
  const parts = Object.fromEntries(
    headerValue.split(",").map((segment) => {
      const idx = segment.indexOf("=");
      return idx > 0 ? [segment.slice(0, idx).trim(), segment.slice(idx + 1).trim()] : ["", ""];
    }),
  );
  const ts = parts.t;
  const sig = parts.s;
  if (!ts || !sig) {
    return false;
  }
  const expected = signTikTokWebhook(rawBody, ts, webhookSecret);
  return safeEqualUtf8(expected, `t=${ts},s=${sig}`);
}

export interface SignedWebhookBuildResult {
  rawBody: Buffer;
  headers: Record<string, string>;
  signatureValid: boolean;
}

function corruptHexTail(sig: string): string {
  const lastChar = sig.slice(-1);
  const flipped = lastChar === "0" ? "1" : "0";
  return `${sig.slice(0, -1)}${flipped}`;
}

function tamperJsonRawBody(rawBody: Buffer): Buffer {
  const text = rawBody.toString("utf8");
  const parsed = JSON.parse(text) as Record<string, unknown>;
  parsed.__tampered = true;
  return Buffer.from(JSON.stringify(parsed), "utf8");
}

export function buildSignedProviderWebhook(input: {
  provider: BusinessProvider;
  payload: Record<string, unknown>;
  secret: string;
  signatureMode: SignatureTamperMode;
  appId?: string;
}): SignedWebhookBuildResult {
  const originalRawBody = Buffer.from(JSON.stringify(input.payload), "utf8");
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };

  if (input.provider === "zalo") {
    const appId = input.appId ?? String(input.payload.app_id ?? "zalo_app_sim");
    const ts = String(input.payload.timestamp ?? Date.now());
    const validMac = signZaloWebhook(appId, originalRawBody, ts, input.secret);
    headers["mac"] =
      input.signatureMode === "bad_signature" ? corruptHexTail(validMac) : validMac;
  } else if (input.provider === "facebook") {
    const validSig = signFacebookWebhook(originalRawBody, input.secret);
    headers["x-hub-signature-256"] =
      input.signatureMode === "bad_signature" ? corruptHexTail(validSig) : validSig;
  } else if (input.provider === "tiktok") {
    const ts = String(
      input.payload.timestamp ?? Math.floor(Date.now() / 1000),
    );
    const validSig = signTikTokWebhook(originalRawBody, ts, input.secret);
    headers["x-tiktok-timestamp"] = ts;
    headers["x-tiktok-signature"] =
      input.signatureMode === "bad_signature" ? corruptHexTail(validSig) : validSig;
  }

  const finalRawBody =
    input.signatureMode === "tampered_body"
      ? tamperJsonRawBody(originalRawBody)
      : originalRawBody;

  return {
    rawBody: finalRawBody,
    headers,
    signatureValid: input.signatureMode === "valid",
  };
}
