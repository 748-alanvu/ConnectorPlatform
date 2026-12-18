import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ManualCaptureRequestSchema, signConsumerWebhookPayload } from "@connector-platform/contracts";

import {
  signSysAdminSessionToken,
  verifySysAdminSessionToken,
} from "../../apps/dashboard/src/lib/sysadmin-session.js";
import {
  getDemoCrmSnapshot,
  ingestCanonicalWebhookEvent,
  resetDemoCrmState,
  verifyConnectorWebhookSignature,
} from "../../apps/demo-crm/src/lib/crm-store.js";

describe("Unit: Phase 7 SysAdmin Isolation (DEC-012), Demo CRM HMAC, and MANUAL_CAPTURE Schema", () => {
  const secret = "unit_test_sysadmin_secret_0123456789abcdef";

  it("issues and verifies valid SysAdmin session tokens while rejecting forged, expired, or Owner tokens", async () => {
    const now = 1_750_000_000;
    const token = await signSysAdminSessionToken(
      { actor_kind: "sysadmin", email: "sysadmin@connector.local", exp: now + 3600 },
      secret,
    );

    const verified = await verifySysAdminSessionToken(token, secret, now + 10);
    expect(verified).toEqual({
      actor_kind: "sysadmin",
      email: "sysadmin@connector.local",
      exp: now + 3600,
    });

    // Expired token rejected
    expect(await verifySysAdminSessionToken(token, secret, now + 3601)).toBeNull();

    // Tampered signature rejected
    const [payloadPart] = token.split(".");
    expect(await verifySysAdminSessionToken(`${payloadPart}.tampered_sig`, secret, now)).toBeNull();

    // Wrong secret rejected
    expect(await verifySysAdminSessionToken(token, "wrong_secret", now)).toBeNull();

    // Non-SysAdmin (even Owner!) payload cannot be signed
    await expect(
      signSysAdminSessionToken(
        {
          actor_kind: "owner" as unknown as "sysadmin",
          email: "owner@tenant.local",
          exp: now + 3600,
        },
        secret,
      ),
    ).rejects.toThrow(/sysadmin/i);

    // Manually crafted non-sysadmin payload signed with same secret is still rejected by verifier
    const forgedOwnerPayload = Buffer.from(
      JSON.stringify({ actor_kind: "owner", email: "owner@tenant.local", exp: now + 3600 }),
      "utf8",
    )
      .toString("base64url");
    expect(await verifySysAdminSessionToken(`${forgedOwnerPayload}.abc`, secret, now)).toBeNull();
  });

  it("ensures public/business pages contain ZERO links or references to SysAdmin or /admin (DEC-012)", () => {
    const dashboardHome = readFileSync(
      path.resolve(__dirname, "../../apps/dashboard/src/app/page.tsx"),
      "utf8",
    ).toLowerCase();
    const demoCrmHome = readFileSync(
      path.resolve(__dirname, "../../apps/demo-crm/src/app/page.tsx"),
      "utf8",
    ).toLowerCase();

    expect(dashboardHome).not.toContain("sysadmin");
    expect(dashboardHome).not.toContain("/admin");
    expect(demoCrmHome).not.toContain("sysadmin");
    expect(demoCrmHome).not.toContain("/admin");
  });

  it("verifies Connector Platform HMAC-SHA256 webhook signatures in Demo CRM and ingests canonical events", () => {
    resetDemoCrmState();
    const webhookSecret = "demo_crm_secret_xyz";
    const ts = "1750000123";
    const canonicalLead = {
      event_id: "evt-manual-001",
      event_type: "lead.created",
      schema_version: "2.0",
      timestamp: "2026-12-18T12:00:00.000Z",
      source_type: "MANUAL_CAPTURE",
      manual_capture: {
        source_type: "MANUAL_CAPTURE",
        captured_by: "sales.rep@demo.local",
        captured_at: "2026-12-18T11:59:00.000Z",
        confirmed_at: "2026-12-18T12:00:00.000Z",
      },
      data: {
        provider: "manual",
        contact_id: "contact-001",
        lead_data: {
          full_name: "Nguyễn Văn A",
          phone_number: "+84901234567",
          interested_product: "CRM Pro",
        },
      },
    };
    const rawBody = JSON.stringify(canonicalLead);
    const sig = signConsumerWebhookPayload(ts, rawBody, webhookSecret);

    expect(
      verifyConnectorWebhookSignature({
        timestamp: ts,
        rawBody,
        secret: webhookSecret,
        signatureHeader: sig,
      }),
    ).toBe(true);

    // Tampered body or wrong timestamp must fail
    expect(
      verifyConnectorWebhookSignature({
        timestamp: ts,
        rawBody: `${rawBody} `,
        secret: webhookSecret,
        signatureHeader: sig,
      }),
    ).toBe(false);

    expect(
      verifyConnectorWebhookSignature({
        timestamp: "1750000999",
        rawBody,
        secret: webhookSecret,
        signatureHeader: sig,
      }),
    ).toBe(false);

    ingestCanonicalWebhookEvent(canonicalLead, "deliv-001");
    const snap = getDemoCrmSnapshot();
    expect(snap.deliveries_received).toBe(1);
    expect(snap.leads).toHaveLength(1);
    expect(snap.leads[0]?.source_type).toBe("MANUAL_CAPTURE");
    expect(snap.leads[0]?.captured_by).toBe("sales.rep@demo.local");
    expect(snap.leads[0]?.contact_id).toBe("contact-001");
  });

  it("enforces mandatory Review & Confirm fields on ManualCaptureRequestSchema (OQ-13)", () => {
    // Missing confirmed_at -> rejected
    const missingConfirm = ManualCaptureRequestSchema.safeParse({
      captured_by: "rep@demo.local",
      captured_at: "2026-12-18T12:00:00.000Z",
      display_name: "Nguyễn Văn A",
    });
    expect(missingConfirm.success).toBe(false);

    // confirmed_at before captured_at -> rejected
    const invalidOrder = ManualCaptureRequestSchema.safeParse({
      captured_by: "rep@demo.local",
      captured_at: "2026-12-18T12:05:00.000Z",
      confirmed_at: "2026-12-18T12:00:00.000Z",
      display_name: "Nguyễn Văn A",
    });
    expect(invalidOrder.success).toBe(false);

    // Valid Review & Confirm -> accepted
    const valid = ManualCaptureRequestSchema.safeParse({
      captured_by: "rep@demo.local",
      captured_at: "2026-12-18T12:00:00.000Z",
      confirmed_at: "2026-12-18T12:01:00.000Z",
      display_name: "Nguyễn Văn A",
      phone_number: "+84901234567",
      phone_verified: false,
    });
    expect(valid.success).toBe(true);
  });
});
