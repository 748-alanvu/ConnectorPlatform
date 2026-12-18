import { describe, expect, it } from "vitest";
import {
  CapabilityGuardError,
  assertCapabilityAllowed,
  classifyHttpStatus,
  computeRetryDelayMs,
} from "@connector-platform/connector-core";
import { CanonicalEventEnvelopeSchema } from "@connector-platform/canonical-events";
import { getFacebookCapabilities } from "@connector-platform/connector-facebook";
import { getTikTokCapabilities } from "@connector-platform/connector-tiktok";
import { getZaloCapabilities } from "@connector-platform/connector-zalo-oa";

describe("packages/connector-core & canonical-events", () => {
  it("blocks unsupported and PENDING_PERMISSION capabilities via Capability Guard", () => {
    const zaloReport = getZaloCapabilities("REAL_PROVIDER");
    expect(assertCapabilityAllowed(zaloReport, "inbound_message").technicalState).toBe(
      "supported",
    );
    expect(() => assertCapabilityAllowed(zaloReport, "leads")).toThrow(CapabilityGuardError);

    const fbSimReport = getFacebookCapabilities("SIMULATED");
    expect(() => assertCapabilityAllowed(fbSimReport, "inbound_messenger")).toThrow(
      CapabilityGuardError,
    );
    expect(
      assertCapabilityAllowed(fbSimReport, "inbound_messenger", { allowSimulated: true })
        .implementationMode,
    ).toBe("SIMULATED");

    const tiktokReport = getTikTokCapabilities("SIMULATED");
    expect(() =>
      assertCapabilityAllowed(tiktokReport, "lead_generation_webhook", { allowSimulated: true }),
    ).toThrow(CapabilityGuardError);
  });

  it("computes standard Spec V2.0 backoff schedule (5s, 15s, 45s, 2m, 10m + jitter)", () => {
    expect(computeRetryDelayMs(1, 250)).toBe(5_250);
    expect(computeRetryDelayMs(2, 100)).toBe(15_100);
    expect(computeRetryDelayMs(3, 0)).toBe(45_000);
    expect(computeRetryDelayMs(4, 500)).toBe(120_500);
    expect(computeRetryDelayMs(5, 999)).toBe(600_999);
  });

  it("classifies transient vs permanent HTTP errors accurately", () => {
    expect(classifyHttpStatus(408)).toBe("transient");
    expect(classifyHttpStatus(429)).toBe("transient");
    expect(classifyHttpStatus(503)).toBe("transient");
    expect(classifyHttpStatus(400)).toBe("permanent");
    expect(classifyHttpStatus(401)).toBe("permanent");
    expect(classifyHttpStatus(403)).toBe("permanent");
  });

  it("validates CanonicalEventEnvelope schema_version 2.0 including MANUAL_CAPTURE provenance (OQ-13)", () => {
    const parsed = CanonicalEventEnvelopeSchema.parse({
      event_id: "7a3b4c12-3456-4890-abcd-ef1234567890",
      event_type: "lead.created",
      schema_version: "2.0",
      timestamp: "2026-12-17T08:00:00Z",
      correlation_id: "corr_manual_01",
      source_type: "MANUAL_CAPTURE",
      manual_capture: {
        source_type: "MANUAL_CAPTURE",
        captured_by: "sales_rep_001",
        captured_at: "2026-12-17T07:59:00Z",
        confirmed_at: "2026-12-17T08:00:00Z",
      },
      data: { lead_id: "manual_lead_01" },
    });

    expect(parsed.schema_version).toBe("2.0");
    expect(parsed.source_type).toBe("MANUAL_CAPTURE");
    expect(parsed.manual_capture?.captured_by).toBe("sales_rep_001");
  });
});
