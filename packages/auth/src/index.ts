import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// =============================================================================
// 1. TENANT API KEY AUTHENTICATION & SCOPE GUARDS
// =============================================================================

export const API_KEY_PREFIX = "cp_live_";

export interface GeneratedApiKey {
  rawKey: string;
  keyPrefix: string;
  keyHash: string;
}

export function hashApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function generateTenantApiKey(prefix = API_KEY_PREFIX): GeneratedApiKey {
  const tokenPart = randomBytes(24).toString("hex");
  const rawKey = `${prefix}${tokenPart}`;
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, 14),
    keyHash: hashApiKey(rawKey),
  };
}

export function verifyApiKeyHash(rawKey: string, storedHashHex: string): boolean {
  const computed = Buffer.from(hashApiKey(rawKey), "hex");
  const expected = Buffer.from(storedHashHex, "hex");
  if (computed.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(computed, expected);
}

export function hasRequiredScopes(
  grantedScopes: readonly string[],
  requiredScopes: readonly string[],
): boolean {
  if (grantedScopes.includes("*")) {
    return true;
  }
  const grantedSet = new Set(grantedScopes);
  return requiredScopes.every((scope) => grantedSet.has(scope));
}

// =============================================================================
// 2. 2-LAYER RBAC & PHYSICAL SYSADMIN ISOLATION (DEC-012, OQ-12, Section 10.2)
// =============================================================================

/**
 * Layer 1 — Granular Permission Flags
 */
export const GRANULAR_PERMISSION_FLAGS = [
  "can_view_raw_payloads",
  "can_replay_dlq",
  "can_rotate_tokens",
  "can_manual_capture",
  "can_manage_connections",
  "can_view_events",
  "can_send_outbound",
  "can_manage_webhooks",
  "can_manage_team",
  "can_view_team_activity",
  "can_view_reports",
] as const;

export type PermissionFlag = (typeof GRANULAR_PERMISSION_FLAGS)[number];

/**
 * Layer 2 — Exact 6 Business Role Templates (NEVER includes SysAdmin)
 */
export const BUSINESS_ROLE_CODES = [
  "owner",
  "sales_manager",
  "sales_rep",
  "supervisor",
  "finance",
  "shareholder",
] as const;

export type BusinessRoleCode = (typeof BUSINESS_ROLE_CODES)[number];

export interface RoleTemplateDefinition {
  code: BusinessRoleCode;
  displayName: string;
  defaultPermissions: readonly PermissionFlag[];
}

export const BUSINESS_ROLE_TEMPLATES: readonly RoleTemplateDefinition[] = [
  {
    code: "owner",
    displayName: "Owner",
    defaultPermissions: [
      "can_manage_connections",
      "can_view_events",
      "can_send_outbound",
      "can_manual_capture",
      "can_manage_webhooks",
      "can_manage_team",
    ],
  },
  {
    code: "sales_manager",
    displayName: "Sales Manager",
    defaultPermissions: [
      "can_view_events",
      "can_send_outbound",
      "can_manual_capture",
      "can_view_team_activity",
    ],
  },
  {
    code: "sales_rep",
    displayName: "Sales Rep",
    defaultPermissions: ["can_send_outbound", "can_manual_capture"],
  },
  {
    code: "supervisor",
    displayName: "Supervisor",
    defaultPermissions: ["can_view_events", "can_view_team_activity"],
  },
  {
    code: "finance",
    displayName: "Finance",
    defaultPermissions: ["can_view_reports"],
  },
  {
    code: "shareholder",
    displayName: "Shareholder",
    defaultPermissions: ["can_view_reports"],
  },
] as const;

export interface PermissionFlagOverride {
  permissionFlag: PermissionFlag;
  isGranted: boolean;
}

export function resolveEffectivePermissions(
  roleCode: BusinessRoleCode,
  overrides: readonly PermissionFlagOverride[] = [],
): Set<PermissionFlag> {
  const template = BUSINESS_ROLE_TEMPLATES.find((role) => role.code === roleCode);
  const effective = new Set<PermissionFlag>(template?.defaultPermissions ?? []);

  for (const override of overrides) {
    if (override.isGranted) {
      effective.add(override.permissionFlag);
    } else {
      effective.delete(override.permissionFlag);
    }
  }

  return effective;
}

/**
 * Actor Identity Union:
 * SysAdmin is modeled as a distinct actor kind, NEVER a BusinessRoleCode.
 */
export type AuthenticatedActor =
  | {
      kind: "sysadmin";
      sysadminId: string;
      email: string;
    }
  | {
      kind: "tenant_user";
      tenantId: string;
      userId: string;
      roleCode: BusinessRoleCode;
      permissions: ReadonlySet<PermissionFlag>;
    }
  | {
      kind: "api_key";
      tenantId: string;
      apiKeyId: string;
      scopes: readonly string[];
    };

export class AdminPortalAccessError extends Error {
  readonly code = "ADMIN_PORTAL_FORBIDDEN";

  constructor(message = "Access to /admin is strictly restricted to SysAdmin sessions.") {
    super(message);
    this.name = "AdminPortalAccessError";
  }
}

/**
 * Enforces Spec Section 10.2 & DEC-012:
 * /admin portal is strictly SysAdmin-only (blocks Owner and all business roles).
 */
export function assertSysAdminPortalAccess(
  actor: AuthenticatedActor | null | undefined,
): asserts actor is Extract<AuthenticatedActor, { kind: "sysadmin" }> {
  if (!actor || actor.kind !== "sysadmin") {
    throw new AdminPortalAccessError();
  }
}

/**
 * Defense-in-depth UI/API helper guaranteeing SysAdmin never leaks into
 * business role dropdowns or business user listings.
 */
export function getVisibleBusinessRoleTemplates(): readonly RoleTemplateDefinition[] {
  return BUSINESS_ROLE_TEMPLATES;
}
