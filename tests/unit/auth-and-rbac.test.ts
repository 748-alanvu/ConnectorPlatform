import { describe, expect, it } from "vitest";
import {
  AdminPortalAccessError,
  BUSINESS_ROLE_CODES,
  assertSysAdminPortalAccess,
  generateTenantApiKey,
  getVisibleBusinessRoleTemplates,
  hasRequiredScopes,
  resolveEffectivePermissions,
  verifyApiKeyHash,
} from "@connector-platform/auth";

describe("packages/auth — API Keys, 2-Layer RBAC & SysAdmin Isolation (DEC-012 / OQ-12)", () => {
  it("generates and verifies Tenant API keys via SHA-256 timing-safe comparison", () => {
    const generated = generateTenantApiKey();
    expect(generated.rawKey.startsWith("cp_live_")).toBe(true);
    expect(generated.keyHash).toHaveLength(64);
    expect(verifyApiKeyHash(generated.rawKey, generated.keyHash)).toBe(true);
    expect(verifyApiKeyHash(`${generated.rawKey}x`, generated.keyHash)).toBe(false);
  });

  it("enforces API key scope checks", () => {
    expect(hasRequiredScopes(["connections:read", "messages:write"], ["messages:write"])).toBe(
      true,
    );
    expect(hasRequiredScopes(["connections:read"], ["messages:write"])).toBe(false);
    expect(hasRequiredScopes(["*"], ["dlq:replay", "messages:write"])).toBe(true);
  });

  it("exposes exact 6 business role templates and NEVER includes SysAdmin", () => {
    const templates = getVisibleBusinessRoleTemplates();
    expect(templates.map((r) => r.code)).toEqual([
      "owner",
      "sales_manager",
      "sales_rep",
      "supervisor",
      "finance",
      "shareholder",
    ]);
    expect(BUSINESS_ROLE_CODES).toHaveLength(6);
    for (const template of templates) {
      expect(template.code.toLowerCase()).not.toContain("sysadmin");
      expect(template.displayName.toLowerCase()).not.toContain("sysadmin");
    }
  });

  it("resolves 2-layer RBAC: role template defaults + granular flag overrides", () => {
    const effective = resolveEffectivePermissions("sales_rep", [
      { permissionFlag: "can_view_events", isGranted: true },
      { permissionFlag: "can_send_outbound", isGranted: false },
    ]);
    expect(effective.has("can_manual_capture")).toBe(true);
    expect(effective.has("can_view_events")).toBe(true);
    expect(effective.has("can_send_outbound")).toBe(false);
  });

  it("strictly restricts /admin portal to SysAdmin and blocks Owner & all business roles", () => {
    expect(() =>
      assertSysAdminPortalAccess({
        kind: "sysadmin",
        sysadminId: "00000000-0000-0000-0000-000000000001",
        email: "sysadmin@internal.local",
      }),
    ).not.toThrow();

    expect(() =>
      assertSysAdminPortalAccess({
        kind: "tenant_user",
        tenantId: "11111111-1111-1111-1111-111111111111",
        userId: "22222222-2222-2222-2222-222222222222",
        roleCode: "owner",
        permissions: resolveEffectivePermissions("owner"),
      }),
    ).toThrow(AdminPortalAccessError);

    expect(() => assertSysAdminPortalAccess(null)).toThrow(AdminPortalAccessError);
  });
});
