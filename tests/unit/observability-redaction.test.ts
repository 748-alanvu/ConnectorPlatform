import { describe, expect, it } from "vitest";
import {
  REDACTED_VALUE,
  createLogger,
  generateCorrelationId,
} from "@connector-platform/observability";

describe("packages/observability — Structured Logging & Secret Redaction", () => {
  it("redacts all nested tokens, secrets, authorization headers, and API key values", () => {
    const lines: string[] = [];
    const logger = createLogger({
      service: "connector-server",
      writer: (line) => lines.push(line),
    });

    const correlationId = generateCorrelationId("corr");
    const parentCorrelationId = generateCorrelationId("corr");

    logger.info("Processing connection credentials", {
      correlation_id: correlationId,
      parent_correlation_id: parentCorrelationId,
      tenant_id: "11111111-1111-1111-1111-111111111111",
      access_token: "live_zalo_access_token_xyz",
      refresh_token: "live_zalo_refresh_token_abc",
      webhook_secret: "super_secret_hmac_key",
      headers: {
        Authorization: "Bearer cp_live_secret_token_value",
        "x-safe-header": "visible-value",
      },
      inlineKey: "cp_live_1234567890abcdef",
      inlineWebhookSecret: "whsec_abcdef1234567890",
    });

    expect(lines).toHaveLength(1);
    const rawLine = lines[0]!;

    // Zero plaintext secret leakage
    expect(rawLine).not.toContain("live_zalo_access_token_xyz");
    expect(rawLine).not.toContain("live_zalo_refresh_token_abc");
    expect(rawLine).not.toContain("super_secret_hmac_key");
    expect(rawLine).not.toContain("cp_live_secret_token_value");
    expect(rawLine).not.toContain("cp_live_1234567890abcdef");
    expect(rawLine).not.toContain("whsec_abcdef1234567890");

    const parsed = JSON.parse(rawLine) as Record<string, unknown>;
    expect(parsed.correlation_id).toBe(correlationId);
    expect(parsed.parent_correlation_id).toBe(parentCorrelationId);
    expect(parsed.tenant_id).toBe("11111111-1111-1111-1111-111111111111");

    const meta = parsed.meta as Record<string, unknown>;
    expect(meta.access_token).toBe(REDACTED_VALUE);
    expect(meta.refresh_token).toBe(REDACTED_VALUE);
    expect(meta.webhook_secret).toBe(REDACTED_VALUE);
    expect(meta.inlineKey).toBe(REDACTED_VALUE);
    expect(meta.inlineWebhookSecret).toBe(REDACTED_VALUE);
    expect((meta.headers as Record<string, unknown>)["x-safe-header"]).toBe("visible-value");
  });
});
