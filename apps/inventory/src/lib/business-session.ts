import {
  InventoryError,
  RoleKeySchema,
  type ActorContext,
  type PermissionCode,
  type RoleKey,
  type StaffUser,
} from "@connector-platform/inventory";
import {
  INVENTORY_SESSION_COOKIE,
  isSupabaseOAuthConfigured,
  signInventorySession,
  verifyInventorySession,
} from "./auth-session";
import type { InventoryBackend } from "./server-store";
import {
  buildSysAdminClearCookieHeader,
  SYSADMIN_SESSION_COOKIE,
  verifySysAdminSession,
} from "./sysadmin-session";

export const AUDITED_BUSINESS_RESOURCES = new Set([
  "products",
  "available-stock",
  "orders",
  "nxt",
  "inbound",
  "outbound",
  "disposals",
  "snapshots",
  "retroactive-requests",
  "jobs",
  "suppliers",
  "locations",
  "warehouses",
  "users",
]);

function readCookieFromHeader(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

export function extractRequestClientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip")?.trim() || "127.0.0.1";
}

function buildInventorySessionSetCookie(payload: {
  userId: string;
  authUserId: string | null;
  email: string;
  fullName: string;
  sessionVersion: number;
}): string {
  const maxAge = 60 * 60 * 24 * 7;
  const token = signInventorySession({
    ...payload,
    exp: Math.floor(Date.now() / 1000) + maxAge,
  });
  const parts = [
    `${INVENTORY_SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (process.env.NODE_ENV === "production") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

export type AppPageAccessResult =
  | {
      allowed: true;
      authKind: "SYSADMIN" | "BUSINESS_USER";
      user: StaffUser;
      permissions: PermissionCode[];
    }
  | { allowed: false; redirectTo: string };

/**
 * Server-side access check for root `/` and `/pwa` pages.
 * - Unauthenticated users are immediately redirected to `/login`.
 * - Authenticated but unapproved (`PENDING_APPROVAL` / `REJECTED` / `SUSPENDED` / no role)
 *   users are redirected to `/pending-approval`.
 * - Authenticated & approved users (`ACTIVE` + role) or valid `sysadmin` sessions proceed directly
 *   with hydrated `user` and `permissions` so the client skips redundant mount auth/permission calls.
 */
export async function resolveAppPageAccess(
  cookiesMap: { get(name: string): { value: string } | undefined },
  service: InventoryBackend,
  currentPath: "/" | "/pwa" = "/",
): Promise<AppPageAccessResult> {
  const loginTarget =
    currentPath === "/" ? "/login" : `/login?next=${encodeURIComponent(currentPath)}`;
  const pendingTarget =
    currentPath === "/"
      ? "/pending-approval"
      : `/pending-approval?next=${encodeURIComponent(currentPath)}`;

  // 1. Standalone SysAdmin session cookie -> allowed directly on `/` and `/pwa`
  const rawSysToken = cookiesMap.get(SYSADMIN_SESSION_COOKIE)?.value;
  if (rawSysToken) {
    const verifiedSys = verifySysAdminSession(rawSysToken);
    if (verifiedSys) {
      const liveSys = await service.getSysAdminAccountById(verifiedSys.sysadminId);
      if (
        liveSys &&
        liveSys.status === "ACTIVE" &&
        liveSys.session_version === verifiedSys.sessionVersion
      ) {
        const virtualAdminProfile: StaffUser = {
          id: "sysadmin",
          auth_user_id: null,
          email: null,
          avatar_url: null,
          full_name: liveSys.display_name,
          account_identifier: liveSys.username,
          role: "ADMIN",
          status: "ACTIVE",
          default_warehouse_id: null,
          session_version: liveSys.session_version,
          approved_at: null,
          rejection_reason: null,
          version: liveSys.session_version,
          updated_at: liveSys.updated_at,
        };
        const perms = await service.getActorPermissions({
          userId: "sysadmin",
          role: "ADMIN",
          isSysAdmin: true,
          sysAdminUsername: liveSys.username,
        });
        return {
          allowed: true,
          authKind: "SYSADMIN",
          user: virtualAdminProfile,
          permissions: Array.from(perms),
        };
      }
    }
  }

  // 2. Google OAuth business session cookie
  const rawBizToken = cookiesMap.get(INVENTORY_SESSION_COOKIE)?.value;
  const session = verifyInventorySession(rawBizToken);
  if (!session) {
    return { allowed: false, redirectTo: loginTarget };
  }

  const liveUser = await service.getUserSessionProfile(session.userId);
  if (!liveUser) {
    return { allowed: false, redirectTo: loginTarget };
  }

  if (liveUser.status !== "ACTIVE" || !liveUser.role) {
    return { allowed: false, redirectTo: pendingTarget };
  }

  const perms = await service.getActorPermissions({
    userId: liveUser.id,
    role: liveUser.role,
    sessionVersion: liveUser.session_version,
  });

  return {
    allowed: true,
    authKind: "BUSINESS_USER",
    user: liveUser,
    permissions: Array.from(perms),
  };
}

/**
 * Shared GET /api/auth/me handler used by Web Admin (`/`) and PWA (`/pwa`).
 * Recognizes BOTH:
 * 1. Standalone SysAdmin session cookie (`binh_an_sysadmin_session`) -> grants ADMIN-equivalent (26 perms)
 *    session on `/` and `/pwa` without appearing in the regular business staff directory.
 * 2. Regular Google OAuth business session cookie (`binh_an_session`).
 */
export async function handleAuthMeRequest(
  req: Request,
  service: InventoryBackend,
  options: { oauthConfigured?: boolean } = {},
): Promise<Response> {
  const oauthEnabled = options.oauthConfigured ?? isSupabaseOAuthConfigured();
  const cookieHeader = req.headers.get("cookie");

  // 1. Check standalone SysAdmin HttpOnly session cookie first
  const rawSysToken = readCookieFromHeader(cookieHeader, SYSADMIN_SESSION_COOKIE);
  if (rawSysToken) {
    const verifiedSys = verifySysAdminSession(rawSysToken);
    if (verifiedSys) {
      const liveSys = await service.getSysAdminAccountById(verifiedSys.sysadminId);
      if (liveSys && liveSys.status === "ACTIVE" && liveSys.session_version === verifiedSys.sessionVersion) {
        const virtualAdminProfile: StaffUser = {
          id: "sysadmin",
          auth_user_id: null,
          email: null,
          avatar_url: null,
          full_name: liveSys.display_name,
          account_identifier: liveSys.username,
          role: "ADMIN",
          status: "ACTIVE",
          default_warehouse_id: null,
          session_version: liveSys.session_version,
          approved_at: null,
          rejection_reason: null,
          version: liveSys.session_version,
          updated_at: liveSys.updated_at,
        };
        return jsonResponse({
          data: {
            authenticated: true,
            auth_kind: "SYSADMIN",
            user: virtualAdminProfile,
            session_revoked: false,
            supabase_oauth_enabled: oauthEnabled,
          },
        });
      }
    }

    // Stale/revoked sysadmin cookie -> clear it and fall through to check OAuth cookie if present
    const clearSysHeader = buildSysAdminClearCookieHeader();
    const rawBiz = readCookieFromHeader(cookieHeader, INVENTORY_SESSION_COOKIE);
    if (!rawBiz) {
      return jsonResponse(
        {
          data: {
            authenticated: false,
            user: null,
            session_revoked: true,
            supabase_oauth_enabled: oauthEnabled,
          },
        },
        200,
        { "set-cookie": clearSysHeader },
      );
    }
  }

  // 2. Check regular Google OAuth business session cookie
  const rawBizToken = readCookieFromHeader(cookieHeader, INVENTORY_SESSION_COOKIE);
  const session = verifyInventorySession(rawBizToken);
  if (!session) {
    return jsonResponse({
      data: {
        authenticated: false,
        user: null,
        session_revoked: false,
        supabase_oauth_enabled: oauthEnabled,
      },
    });
  }

  const liveUser = await service.getUserSessionProfile(session.userId);
  if (!liveUser) {
    return jsonResponse({
      data: {
        authenticated: false,
        user: null,
        session_revoked: true,
        supabase_oauth_enabled: oauthEnabled,
      },
    });
  }

  const sessionChanged = liveUser.session_version !== session.sessionVersion;
  const extraHeaders: Record<string, string> = {};
  if (sessionChanged && liveUser.status === "ACTIVE") {
    extraHeaders["set-cookie"] = buildInventorySessionSetCookie({
      userId: liveUser.id,
      authUserId: liveUser.auth_user_id,
      email: liveUser.email || session.email,
      fullName: liveUser.full_name,
      sessionVersion: liveUser.session_version,
    });
  }

  return jsonResponse(
    {
      data: {
        authenticated: true,
        auth_kind: "BUSINESS_USER",
        user: liveUser,
        session_revoked: sessionChanged && liveUser.status !== "ACTIVE",
        session_refreshed: sessionChanged && liveUser.status === "ACTIVE",
        supabase_oauth_enabled: oauthEnabled,
      },
    },
    200,
    extraHeaders,
  );
}

/**
 * Resolves the active actor for `/api/inventory/*` business endpoints.
 * Recognizes `binh_an_sysadmin_session` with full `ADMIN`-equivalent (26 perms) access
 * and marks `isSysAdmin: true` so every read/write is tracked in `inventory_audit_logs`.
 */
export async function resolveBusinessActor(
  req: Request,
  service: InventoryBackend,
): Promise<ActorContext> {
  const previewHeader = req.headers.get("x-inventory-preview-mode");
  const cookieHeader = req.headers.get("cookie");
  const ipAddress = extractRequestClientIp(req);

  // 1. Standalone SysAdmin session cookie -> full ADMIN-equivalent (26 atomic permissions) + audit tracking
  if (previewHeader !== "1") {
    const rawSysToken = readCookieFromHeader(cookieHeader, SYSADMIN_SESSION_COOKIE);
    if (rawSysToken) {
      const verified = verifySysAdminSession(rawSysToken);
      if (!verified) {
        throw new InventoryError("SESSION_REVOKED", "Phiên SysAdmin không hợp lệ hoặc đã hết hạn.", 401);
      }
      const liveSys = await service.getSysAdminAccountById(verified.sysadminId);
      if (!liveSys || liveSys.status !== "ACTIVE" || liveSys.session_version !== verified.sessionVersion) {
        throw new InventoryError("SESSION_REVOKED", "Phiên SysAdmin đã bị thu hồi.", 401);
      }
      return {
        userId: "sysadmin",
        role: "ADMIN",
        ipAddress,
        isSysAdmin: true,
        sysAdminUsername: liveSys.username,
      };
    }
  }

  // 2. Google OAuth business session cookie
  const rawBizToken = readCookieFromHeader(cookieHeader, INVENTORY_SESSION_COOKIE);
  const session = verifyInventorySession(rawBizToken);
  if (session && previewHeader !== "1") {
    const liveUser = await service.getUserSessionProfile(session.userId);
    if (!liveUser) {
      throw new InventoryError("SESSION_REVOKED", "Phiên đăng nhập không còn hợp lệ.", 401);
    }
    if (liveUser.status === "PENDING_APPROVAL") {
      throw new InventoryError(
        "ACCOUNT_PENDING_APPROVAL",
        "Tài khoản đang chờ Admin phê duyệt. Không có quyền truy cập dữ liệu kho.",
        403,
      );
    }
    if (liveUser.status === "REJECTED") {
      throw new InventoryError("ACCOUNT_REJECTED", "Tài khoản đã bị từ chối cấp quyền.", 403);
    }
    if (liveUser.status === "SUSPENDED") {
      throw new InventoryError("ACCOUNT_LOCKED", "Tài khoản đã bị tạm khóa.", 401);
    }
    if (!liveUser.role) {
      throw new InventoryError("ROLE_NOT_ASSIGNED", "Tài khoản chưa được gán vai trò.", 403);
    }
    if (liveUser.session_version !== session.sessionVersion) {
      throw new InventoryError(
        "SESSION_REVOKED",
        "Vai trò hoặc trạng thái tài khoản đã thay đổi. Vui lòng tải lại trang.",
        401,
      );
    }
    return {
      userId: liveUser.id,
      role: liveUser.role,
      sessionVersion: liveUser.session_version,
      ipAddress,
    };
  }

  // 3. Dev/Preview header mode
  const rawRole = (req.headers.get("x-inventory-role") ?? "OWNER").toUpperCase();
  const parsed = RoleKeySchema.safeParse(rawRole);
  const role: RoleKey = parsed.success ? parsed.data : "SALES";
  const defaultUserByRole: Record<string, string> = {
    OWNER: "u-01",
    ADMIN: "u-01",
    ACCOUNTANT: "u-02",
    WAREHOUSE_MANAGER: "u-03",
    WAREHOUSE_STAFF: "u-04",
    SALES: "u-05",
  };
  const userId = req.headers.get("x-inventory-user-id") ?? defaultUserByRole[role] ?? "u-05";
  const rawSession = req.headers.get("x-inventory-session-version");
  const sessionVersion = rawSession ? Number(rawSession) : undefined;
  return {
    userId,
    role,
    sessionVersion: Number.isFinite(sessionVersion) ? sessionVersion : undefined,
    ipAddress,
  };
}

export async function auditSysAdminBusinessRequest(
  actor: ActorContext,
  service: InventoryBackend,
  method: string,
  path: string[],
  options: {
    old_values?: Record<string, unknown> | null;
    new_values?: Record<string, unknown> | null;
  } = {},
): Promise<void> {
  const [resource, id, sub] = path;
  if (!actor.isSysAdmin || !resource || !AUDITED_BUSINESS_RESOURCES.has(resource)) {
    return;
  }
  const upperMethod = method.toUpperCase();
  const actionType =
    upperMethod === "GET"
      ? `SYSADMIN_VIEW_${resource.toUpperCase()}${id && id !== "export.csv" ? "_DETAIL" : ""}`
      : `SYSADMIN_${upperMethod}_${resource.toUpperCase()}${sub ? `_${sub.toUpperCase()}` : ""}`;

  await service.recordSysAdminAccessLog(actor, {
    action_type: actionType,
    entity_table: resource,
    entity_id: id && id !== "export.csv" && id !== "odd-lots" && id !== "holds" ? id : undefined,
    target: `${upperMethod} /api/inventory/${path.join("/")}`,
    old_values: options.old_values ?? null,
    new_values: options.new_values ?? null,
    reason: `SysAdmin thực hiện ${upperMethod} /api/inventory/${path.join("/")}`,
  });
}
