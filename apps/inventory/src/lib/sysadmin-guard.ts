import {
  hasPermission,
  type PermissionCode,
  type RoleKey,
  type UserStatus,
} from "@connector-platform/inventory";

export type SysAdminRoleOrBusiness = RoleKey | "SYSADMIN";

export interface SysAdminAccessDecision {
  allowed: boolean;
  actorKind: "SYSADMIN" | "USERS_MANAGE" | "DENIED";
  redirectTo: "/" | "/pwa" | "/login?next=/sysadmin" | "/pending-approval?next=/sysadmin" | null;
  reason?: string;
  statusCode: 200 | 401 | 403;
}

export interface SysAdminAccessInput {
  authenticated: boolean;
  status?: UserStatus | null;
  role?: SysAdminRoleOrBusiness | null;
  email?: string | null;
  permissions?: ReadonlySet<PermissionCode> | readonly PermissionCode[];
  userAgent?: string | null;
  oauthConfigured: boolean;
  strictSysAdminOnly?: boolean;
  sysAdminEmails?: readonly string[];
}

const MOBILE_UA_RE = /Android|iPhone|iPad|iPod|Mobile|IEMobile|Opera Mini/i;

export function parseSysAdminEmails(raw = process.env.SYSADMIN_EMAILS): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isStrictSysAdminMode(raw = process.env.SYSADMIN_STRICT_ROLE_ONLY): boolean {
  return String(raw ?? "").trim().toLowerCase() === "true";
}

export function isConfiguredSysAdminEmail(
  email: string | null | undefined,
  allowlist?: readonly string[],
): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  const list = allowlist ?? parseSysAdminEmails();
  return list.includes(normalized);
}

/**
 * Resolves where unauthorized roles visiting /sysadmin should be redirected:
 * - Field/mobile operational roles (SALES, WAREHOUSE_STAFF) or mobile browsers -> /pwa
 * - Desktop operational roles (ACCOUNTANT, WAREHOUSE_MANAGER, etc.) -> /
 */
export function resolveSysAdminRedirectTarget(
  role: SysAdminRoleOrBusiness | null | undefined,
  userAgent?: string | null,
): "/" | "/pwa" {
  if (role === "SALES" || role === "WAREHOUSE_STAFF") {
    return "/pwa";
  }
  if (userAgent && MOBILE_UA_RE.test(userAgent)) {
    return "/pwa";
  }
  return "/";
}

/**
 * Pure access-control decision function for the standalone /sysadmin portal and /api/sysadmin/* routes.
 *
 * Rules:
 * 1. Authenticated non-ACTIVE users (PENDING_APPROVAL / REJECTED / SUSPENDED) -> /pending-approval?next=/sysadmin.
 * 2. Explicit SYSADMIN role or email listed in SYSADMIN_EMAILS -> allowed (actorKind = 'SYSADMIN').
 * 3. Active user holding `users.manage` permission -> allowed unless SYSADMIN_STRICT_ROLE_ONLY=true.
 * 4. All other authenticated business roles -> denied & redirected to `/` or `/pwa`.
 * 5. Unauthenticated requests -> redirect to `/login?next=/sysadmin` when OAuth is configured;
 *    in local Dev preview (OAuth not configured), evaluate preview role/permissions with same rules.
 */
export function evaluateSysAdminAccess(input: SysAdminAccessInput): SysAdminAccessDecision {
  const strictOnly = input.strictSysAdminOnly ?? isStrictSysAdminMode();
  const allowlist = input.sysAdminEmails ?? parseSysAdminEmails();

  if (input.authenticated) {
    if (input.status && input.status !== "ACTIVE") {
      return {
        allowed: false,
        actorKind: "DENIED",
        redirectTo: "/pending-approval?next=/sysadmin",
        reason: "Tài khoản chưa được phê duyệt hoặc đang bị tạm khóa.",
        statusCode: input.status === "SUSPENDED" ? 401 : 403,
      };
    }

    const isExplicitSysAdmin =
      input.role === "SYSADMIN" || isConfiguredSysAdminEmail(input.email, allowlist);
    if (isExplicitSysAdmin) {
      return {
        allowed: true,
        actorKind: "SYSADMIN",
        redirectTo: null,
        statusCode: 200,
      };
    }

    const canManageUsers =
      !strictOnly && Boolean(input.permissions && hasPermission(input.permissions, "users.manage"));
    if (canManageUsers) {
      return {
        allowed: true,
        actorKind: "USERS_MANAGE",
        redirectTo: null,
        statusCode: 200,
      };
    }

    return {
      allowed: false,
      actorKind: "DENIED",
      redirectTo: resolveSysAdminRedirectTarget(input.role, input.userAgent),
      reason:
        "Chỉ vai trò SYSADMIN hoặc tài khoản có quyền users.manage mới được truy cập cổng quản trị /sysadmin.",
      statusCode: 403,
    };
  }

  // Unauthenticated
  if (input.oauthConfigured) {
    return {
      allowed: false,
      actorKind: "DENIED",
      redirectTo: "/login?next=/sysadmin",
      reason: "Vui lòng đăng nhập tài khoản quản trị hệ thống để truy cập /sysadmin.",
      statusCode: 401,
    };
  }

  // Dev preview without OAuth configured: validate preview role/permissions
  const previewRole = input.role ?? "SYSADMIN";
  if (previewRole === "SYSADMIN" || isConfiguredSysAdminEmail(input.email, allowlist)) {
    return {
      allowed: true,
      actorKind: "SYSADMIN",
      redirectTo: null,
      statusCode: 200,
    };
  }
  if (!strictOnly && input.permissions && hasPermission(input.permissions, "users.manage")) {
    return {
      allowed: true,
      actorKind: "USERS_MANAGE",
      redirectTo: null,
      statusCode: 200,
    };
  }

  return {
    allowed: false,
    actorKind: "DENIED",
    redirectTo: resolveSysAdminRedirectTarget(previewRole, input.userAgent),
    reason: "Vai trò hiện tại không có quyền truy cập cổng /sysadmin.",
    statusCode: 403,
  };
}
