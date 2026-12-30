import {
  ApproveUserSchema,
  ChangeSysAdminPasswordSchema,
  CreateRoleSchema,
  CreateUserSchema,
  DEFAULT_ROLE_PERMISSIONS,
  InventoryError,
  RejectUserSchema,
  RevokeUserSessionSchema,
  RoleKeySchema,
  SysAdminLoginSchema,
  UpdateRoleSchema,
  UpdateSysConfigSchema,
  UpdateUserWarehouseSchema,
  type ActorContext,
  type AuditActorType,
  type PermissionCode,
  type RoleKey,
  type SysAdminAccountPublic,
} from "@connector-platform/inventory";
import {
  INVENTORY_SESSION_COOKIE,
  isSupabaseOAuthConfigured,
  verifyInventorySession,
} from "./auth-session";
import type { InventoryBackend } from "./server-store";
import {
  evaluateSysAdminAccess,
  type SysAdminRoleOrBusiness,
} from "./sysadmin-guard";
import {
  buildSysAdminClearCookieHeader,
  buildSysAdminSetCookieHeader,
  SYSADMIN_SESSION_COOKIE,
  verifySysAdminSession,
} from "./sysadmin-session";

export const BUSINESS_READ_ONLY_RESOURCES = new Set([
  "support",
  "products",
  "orders",
  "nxt",
  "inbound",
  "outbound",
  "snapshots",
  "disposals",
  "disposal-holds",
  "retroactive-requests",
  "suppliers",
  "locations",
]);

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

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

function extractClientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "127.0.0.1";
}

interface ResolvedSysAdminContext {
  actor: ActorContext;
  actorKind: "SYSADMIN" | "USERS_MANAGE";
  displayEmail: string | null;
  displayName: string;
  sysadminAccount: SysAdminAccountPublic | null;
}

export interface HandleSysAdminOptions {
  oauthConfigured?: boolean;
  strictSysAdminOnly?: boolean;
  sysAdminEmails?: readonly string[];
}

async function resolveSysAdminCookieSession(
  req: Request,
  service: InventoryBackend,
): Promise<
  | { state: "NONE" }
  | { state: "REVOKED"; reason: string }
  | { state: "VALID"; account: SysAdminAccountPublic }
> {
  const rawToken = readCookieFromHeader(req.headers.get("cookie"), SYSADMIN_SESSION_COOKIE);
  if (!rawToken) return { state: "NONE" };
  const verified = verifySysAdminSession(rawToken);
  if (!verified) {
    return { state: "REVOKED", reason: "Phiên đăng nhập SysAdmin không hợp lệ hoặc đã hết hạn." };
  }
  const live = await service.getSysAdminAccountById(verified.sysadminId);
  if (!live || live.status !== "ACTIVE") {
    return { state: "REVOKED", reason: "Tài khoản SysAdmin không tồn tại hoặc đang bị tạm khóa." };
  }
  if (live.session_version !== verified.sessionVersion) {
    return {
      state: "REVOKED",
      reason:
        "Phiên đăng nhập SysAdmin đã bị thu hồi (mật khẩu hoặc trạng thái đã thay đổi). Vui lòng đăng nhập lại.",
    };
  }
  return { state: "VALID", account: live };
}

async function resolveSysAdminActor(
  req: Request,
  service: InventoryBackend,
  options: HandleSysAdminOptions = {},
): Promise<{ ok: true; ctx: ResolvedSysAdminContext } | { ok: false; response: Response }> {
  const previewHeader = req.headers.get("x-inventory-preview-mode");
  const clientIp = extractClientIp(req);

  // 1. Priority: Dedicated standalone SysAdmin HttpOnly session cookie (independent from Google OAuth)
  if (previewHeader !== "1") {
    const sysCookie = await resolveSysAdminCookieSession(req, service);
    if (sysCookie.state === "VALID") {
      return {
        ok: true,
        ctx: {
          actor: {
            userId: "sysadmin",
            role: "OWNER",
            ipAddress: clientIp,
            isSysAdmin: true,
            sysAdminUsername: sysCookie.account.username,
          },
          actorKind: "SYSADMIN",
          displayEmail: null,
          displayName: sysCookie.account.display_name,
          sysadminAccount: sysCookie.account,
        },
      };
    }
    if (sysCookie.state === "REVOKED") {
      return {
        ok: false,
        response: jsonResponse(
          {
            error: {
              code: "SESSION_REVOKED",
              message: sysCookie.reason,
              require_sysadmin_login: true,
            },
          },
          401,
          { "set-cookie": buildSysAdminClearCookieHeader() },
        ),
      };
    }
  }

  // 2. Fallback: Business OAuth session cookie (blocks unauthorized business roles with redirect_to)
  const rawCookie = readCookieFromHeader(req.headers.get("cookie"), INVENTORY_SESSION_COOKIE);
  const session = verifyInventorySession(rawCookie);
  const ua = req.headers.get("user-agent");
  const oauthConfigured = options.oauthConfigured ?? isSupabaseOAuthConfigured();

  if (session && previewHeader !== "1") {
    const liveUser = await service.getUserSessionProfile(session.userId);
    if (!liveUser) {
      return {
        ok: false,
        response: jsonResponse(
          {
            error: {
              code: "SESSION_REVOKED",
              message: "Phiên đăng nhập không còn hợp lệ.",
              require_sysadmin_login: true,
            },
          },
          401,
        ),
      };
    }

    if (liveUser.session_version !== session.sessionVersion) {
      return {
        ok: false,
        response: jsonResponse(
          {
            error: {
              code: "SESSION_REVOKED",
              message: "Phiên làm việc đã bị thu hồi hoặc vai trò đã thay đổi. Vui lòng đăng nhập lại.",
              require_sysadmin_login: true,
            },
          },
          401,
        ),
      };
    }

    let perms: Set<PermissionCode> | readonly PermissionCode[] = [];
    if (liveUser.status === "ACTIVE" && liveUser.role) {
      const raw = await service.getActorPermissions({
        userId: liveUser.id,
        role: liveUser.role,
        sessionVersion: liveUser.session_version,
      });
      perms = raw instanceof Set ? raw : new Set(raw);
    }

    const decision = evaluateSysAdminAccess({
      authenticated: true,
      status: liveUser.status,
      role: liveUser.role,
      email: liveUser.email,
      permissions: perms,
      userAgent: ua,
      oauthConfigured,
      strictSysAdminOnly: options.strictSysAdminOnly,
      sysAdminEmails: options.sysAdminEmails,
    });

    if (!decision.allowed) {
      return {
        ok: false,
        response: jsonResponse(
          {
            error: {
              code: "SYSADMIN_FORBIDDEN",
              message: decision.reason ?? "Không có quyền truy cập /sysadmin.",
              redirect_to: decision.redirectTo,
            },
          },
          decision.statusCode,
        ),
      };
    }

    const dbRole: RoleKey = liveUser.role ?? "OWNER";
    return {
      ok: true,
      ctx: {
        actor: {
          userId: liveUser.id,
          role: dbRole,
          sessionVersion: liveUser.session_version,
          ipAddress: clientIp,
          isSysAdmin: decision.actorKind === "SYSADMIN",
        },
        actorKind: decision.actorKind === "SYSADMIN" ? "SYSADMIN" : "USERS_MANAGE",
        displayEmail: liveUser.email,
        displayName: liveUser.full_name,
        sysadminAccount: null,
      },
    };
  }

  // 3. Explicit header-based mode (used in unit/route tests when OAuth is off)
  const rawRoleHeader = req.headers.get("x-inventory-role");
  if (!rawRoleHeader) {
    return {
      ok: false,
      response: jsonResponse(
        {
          error: {
            code: "SYSADMIN_AUTH_REQUIRED",
            message: "Vui lòng đăng nhập cổng quản trị /sysadmin bằng tài khoản quản trị.",
            require_sysadmin_login: true,
          },
        },
        401,
      ),
    };
  }

  const rawRole = rawRoleHeader.trim().toUpperCase();
  const rawEmail = req.headers.get("x-inventory-email")?.trim() || null;

  let roleForGuard: SysAdminRoleOrBusiness | null = null;
  let dbRole: RoleKey = "OWNER";
  let perms: readonly PermissionCode[] = [];

  if (rawRole === "SYSADMIN") {
    roleForGuard = "SYSADMIN";
    dbRole = "OWNER";
    perms = DEFAULT_ROLE_PERMISSIONS.OWNER ?? [];
  } else {
    const parsedRole = RoleKeySchema.safeParse(rawRole);
    if (parsedRole.success) {
      roleForGuard = parsedRole.data;
      dbRole = parsedRole.data;
      perms = DEFAULT_ROLE_PERMISSIONS[parsedRole.data] ?? [];
    }
  }

  const decision = evaluateSysAdminAccess({
    authenticated: false,
    role: roleForGuard,
    email: rawEmail,
    permissions: perms,
    userAgent: ua,
    oauthConfigured,
    strictSysAdminOnly: options.strictSysAdminOnly,
    sysAdminEmails: options.sysAdminEmails,
  });

  if (!decision.allowed) {
    return {
      ok: false,
      response: jsonResponse(
        {
          error: {
            code: "SYSADMIN_FORBIDDEN",
            message: decision.reason ?? "Không có quyền truy cập /sysadmin.",
            redirect_to: decision.redirectTo,
          },
        },
        decision.statusCode,
      ),
    };
  }

  const userId = req.headers.get("x-inventory-user-id")?.trim() || (decision.actorKind === "SYSADMIN" ? "sysadmin" : "u-01");
  return {
    ok: true,
    ctx: {
      actor: {
        userId,
        role: dbRole,
        ipAddress: clientIp,
        isSysAdmin: decision.actorKind === "SYSADMIN",
        sysAdminUsername: decision.actorKind === "SYSADMIN" ? "sysadmin" : null,
      },
      actorKind: decision.actorKind === "SYSADMIN" ? "SYSADMIN" : "USERS_MANAGE",
      displayEmail: rawEmail ?? "sysadmin@binhan.local",
      displayName:
        decision.actorKind === "SYSADMIN" ? "Quản trị hệ thống (SYSADMIN)" : "Quản trị phân quyền",
      sysadminAccount: null,
    },
  };
}

function errorResponse(err: unknown): Response {
  if (err instanceof InventoryError) {
    return jsonResponse(
      { error: { code: err.code, message: err.message } },
      err.statusCode,
    );
  }
  const msg = err instanceof Error ? err.message : "Lỗi xử lý yêu cầu quản trị hệ thống.";
  return jsonResponse({ error: { code: "SYSADMIN_ERROR", message: msg } }, 500);
}

export async function handleSysAdminApi(
  req: Request,
  path: string[],
  service: InventoryBackend,
  options: HandleSysAdminOptions = {},
): Promise<Response> {
  try {
    const method = req.method.toUpperCase();
    const [resource, id, sub] = path;
    const clientIp = extractClientIp(req);

    // -------------------------------------------------------------------------
    // Dedicated SysAdmin Authentication Endpoints (/api/sysadmin/auth/*)
    // -------------------------------------------------------------------------
    if (resource === "auth") {
      if (method === "GET" && id === "me") {
        const sysCookie = await resolveSysAdminCookieSession(req, service);
        if (sysCookie.state === "VALID") {
          return jsonResponse({
            data: {
              authenticated: true,
              account: sysCookie.account,
              session_revoked: false,
            },
          });
        }
        if (sysCookie.state === "REVOKED") {
          return jsonResponse(
            {
              data: {
                authenticated: false,
                account: null,
                session_revoked: true,
                message: sysCookie.reason,
              },
            },
            200,
            { "set-cookie": buildSysAdminClearCookieHeader() },
          );
        }
        return jsonResponse({
          data: {
            authenticated: false,
            account: null,
            session_revoked: false,
          },
        });
      }

      if (method === "POST" && id === "login") {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const parsed = SysAdminLoginSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "VALIDATION_ERROR",
                message: parsed.error.issues[0]?.message ?? "Vui lòng nhập tên đăng nhập và mật khẩu.",
              },
            },
            400,
          );
        }
        const account = await service.authenticateSysAdmin(
          parsed.data.username,
          parsed.data.password,
          clientIp,
        );
        const setCookie = buildSysAdminSetCookieHeader({
          sysadminId: account.id,
          username: account.username,
          displayName: account.display_name,
          sessionVersion: account.session_version,
        });
        return jsonResponse(
          {
            data: {
              authenticated: true,
              account,
            },
          },
          200,
          { "set-cookie": setCookie },
        );
      }

      if (method === "POST" && id === "logout") {
        return jsonResponse(
          { data: { logged_out: true } },
          200,
          { "set-cookie": buildSysAdminClearCookieHeader() },
        );
      }

      if (method === "POST" && id === "change-password") {
        const sysCookie = await resolveSysAdminCookieSession(req, service);
        if (sysCookie.state !== "VALID") {
          return jsonResponse(
            {
              error: {
                code: "SESSION_REVOKED",
                message:
                  sysCookie.state === "REVOKED"
                    ? sysCookie.reason
                    : "Vui lòng đăng nhập bằng tài khoản SysAdmin để đổi mật khẩu.",
                require_sysadmin_login: true,
              },
            },
            401,
            sysCookie.state === "REVOKED"
              ? { "set-cookie": buildSysAdminClearCookieHeader() }
              : undefined,
          );
        }

        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const parsed = ChangeSysAdminPasswordSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "VALIDATION_ERROR",
                message: parsed.error.issues[0]?.message ?? "Dữ liệu đổi mật khẩu không hợp lệ.",
              },
            },
            400,
          );
        }

        const updatedAccount = await service.changeSysAdminPassword(
          sysCookie.account.id,
          parsed.data,
          clientIp,
        );
        const refreshedCookie = buildSysAdminSetCookieHeader({
          sysadminId: updatedAccount.id,
          username: updatedAccount.username,
          displayName: updatedAccount.display_name,
          sessionVersion: updatedAccount.session_version,
        });
        return jsonResponse(
          {
            data: {
              changed: true,
              account: updatedAccount,
            },
          },
          200,
          { "set-cookie": refreshedCookie },
        );
      }

      return jsonResponse({ error: { code: "NOT_FOUND", message: "SysAdmin auth route not found." } }, 404);
    }

    // Read-only audit & job history guards
    if (method !== "GET" && (resource === "audit-logs" || resource === "job-runs")) {
      return jsonResponse(
        {
          error: {
            code: "READ_ONLY_RESOURCE",
            message: "Tài nguyên này ở chế độ chỉ đọc trên /sysadmin.",
          },
        },
        405,
      );
    }

    // Authenticate actor before enforcing Read-Only Support vs Governance rules
    const resolved = await resolveSysAdminActor(req, service, options);
    if (!resolved.ok) return resolved.response;

    const { actor, actorKind, displayEmail, displayName, sysadminAccount } = resolved.ctx;
    const url = new URL(req.url);
    const sp = url.searchParams;

    // -------------------------------------------------------------------------
    // BRD Mục 10: Technical Support Mode (Read-Only) for Business Data
    // GET -> Allowed (200) + Mandatory Audit Log (actor_type='SYSADMIN', IP, UTC+7)
    // POST/PUT/PATCH/DELETE -> Strictly Blocked (403 SYSADMIN_READ_ONLY) + Audit Log
    // -------------------------------------------------------------------------
    if (resource && BUSINESS_READ_ONLY_RESOURCES.has(resource)) {
      const supportTarget = resource === "support" ? (id ?? "") : resource;
      const supportSubId = resource === "support" ? sub : id;

      if (method !== "GET") {
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_WRITE_BLOCKED",
          entity_table: supportTarget || resource,
          target: `${method} /api/sysadmin/${path.join("/")}`,
          reason: `Chặn thao tác ghi nghiệp vụ (${method}) của tài khoản sysadmin (Read-only Support Mode)`,
        });
        return jsonResponse(
          {
            error: {
              code: "SYSADMIN_READ_ONLY",
              message:
                "Tài khoản sysadmin chỉ có quyền xem (Read-only) dữ liệu nghiệp vụ để hỗ trợ kỹ thuật; không được tạo/sửa/xóa/duyệt nghiệp vụ.",
            },
          },
          403,
        );
      }

      if (supportTarget === "nxt") {
        const filters = {
          sku_q: sp.get("sku_q") ?? undefined,
          order_q: sp.get("order_q") ?? undefined,
          from: sp.get("from") ?? undefined,
          to: sp.get("to") ?? undefined,
        };
        const data = await service.getNxtReport(actor, filters);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_VIEW_NXT_COST",
          entity_table: "nxt_report",
          target: "Báo cáo Nhập-Xuất-Tồn & Giá vốn",
          filters,
          reason: "SysAdmin xem báo cáo NXT & giá vốn (Chế độ Hỗ trợ kỹ thuật Read-only)",
        });
        return jsonResponse({ data, read_only: true, mode: "SYSADMIN_TECHNICAL_SUPPORT" });
      }

      if (supportTarget === "products") {
        const filters = {
          q: sp.get("q") ?? undefined,
          item_type: sp.get("item_type") ?? undefined,
          include_archived: sp.get("include_archived") === "true",
        };
        const data = supportSubId
          ? await service.getProductById(actor, supportSubId)
          : await service.listProducts(actor, filters);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_VIEW_PRODUCTS_COST",
          entity_table: "products",
          entity_id: supportSubId,
          target: supportSubId ? `SKU ${supportSubId}` : "Danh mục SKU, tồn kho & giá vốn",
          filters,
          reason: "SysAdmin xem danh mục SKU & giá vốn (Read-only)",
        });
        return jsonResponse({ data, read_only: true, mode: "SYSADMIN_TECHNICAL_SUPPORT" });
      }

      if (supportTarget === "orders") {
        const filters = {
          q: sp.get("q") ?? undefined,
          order_status: sp.get("order_status") ?? undefined,
          fulfillment_status: sp.get("fulfillment_status") ?? undefined,
          payment_status: sp.get("payment_status") ?? undefined,
          from: sp.get("from") ?? undefined,
          to: sp.get("to") ?? undefined,
        };
        const data = supportSubId
          ? await service.getOrderById(actor, supportSubId)
          : await service.listOrders(actor, filters);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_VIEW_ORDERS",
          entity_table: "orders",
          entity_id: supportSubId,
          target: supportSubId ? `Đơn hàng ${supportSubId}` : "Danh sách đơn hàng",
          filters,
          reason: "SysAdmin xem dữ liệu đơn hàng (Read-only)",
        });
        return jsonResponse({ data, read_only: true, mode: "SYSADMIN_TECHNICAL_SUPPORT" });
      }

      if (supportTarget === "inbound") {
        const filters = {
          q: sp.get("q") ?? undefined,
          status: sp.get("status") ?? undefined,
          from: sp.get("from") ?? undefined,
          to: sp.get("to") ?? undefined,
        };
        const data = await service.listInboundReceipts(actor, filters);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_VIEW_INBOUND_COST",
          entity_table: "inventory_documents",
          target: "Phiếu nhập kho & đơn giá nhập",
          filters,
          reason: "SysAdmin xem phiếu nhập kho & đơn giá nhập (Read-only)",
        });
        return jsonResponse({ data, read_only: true, mode: "SYSADMIN_TECHNICAL_SUPPORT" });
      }

      if (supportTarget === "outbound") {
        const filters = {
          q: sp.get("q") ?? undefined,
          reason: sp.get("reason") ?? undefined,
          status: sp.get("status") ?? undefined,
          from: sp.get("from") ?? undefined,
          to: sp.get("to") ?? undefined,
        };
        const data = await service.listOutboundSlips(actor, filters);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_VIEW_OUTBOUND",
          entity_table: "inventory_documents",
          target: "Phiếu xuất kho",
          filters,
          reason: "SysAdmin xem phiếu xuất kho (Read-only)",
        });
        return jsonResponse({ data, read_only: true, mode: "SYSADMIN_TECHNICAL_SUPPORT" });
      }

      if (supportTarget === "disposal-holds" || supportTarget === "disposals") {
        const filters = {
          from: sp.get("from") ?? undefined,
          to: sp.get("to") ?? undefined,
          status: sp.get("status") ?? undefined,
        };
        const [holds, oddLots] = await Promise.all([
          service.getDisposalHoldReport(actor, filters),
          service.getOddLotDisposalOverview(actor),
        ]);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_VIEW_DISPOSALS",
          entity_table: "disposal_hold_lots",
          target: "Khu chờ hủy & đề xuất vải lẻ < 1m",
          filters,
          reason: "SysAdmin xem báo cáo khu chờ hủy & vải lẻ (Read-only)",
        });
        return jsonResponse({
          data: { holds, odd_lots: oddLots },
          read_only: true,
          mode: "SYSADMIN_TECHNICAL_SUPPORT",
        });
      }

      if (supportTarget === "snapshots") {
        const filters = {
          from: sp.get("from") ?? undefined,
          to: sp.get("to") ?? undefined,
          sku_q: sp.get("sku_q") ?? undefined,
        };
        const data = await service.listDailySnapshots(actor, filters);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_VIEW_SNAPSHOTS",
          entity_table: "daily_inventory_snapshots",
          target: "Snapshot tồn đầu/cuối kỳ NXT",
          filters,
          reason: "SysAdmin xem bảng snapshot cuối ngày (Read-only)",
        });
        return jsonResponse({
          data,
          schedule: service.getEodScheduleConfig(),
          read_only: true,
          mode: "SYSADMIN_TECHNICAL_SUPPORT",
        });
      }

      if (supportTarget === "retroactive-requests") {
        const filters = { status: sp.get("status") ?? undefined };
        const data = await service.listRetroactiveApprovalRequests(actor, filters);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_VIEW_RETROACTIVE_REQUESTS",
          entity_table: "retroactive_approval_requests",
          target: "Hàng đợi duyệt hồi tố",
          filters,
          reason: "SysAdmin xem hàng đợi yêu cầu hồi tố (Read-only)",
        });
        return jsonResponse({ data, read_only: true, mode: "SYSADMIN_TECHNICAL_SUPPORT" });
      }

      if (supportTarget === "suppliers") {
        const data = await service.listSuppliers(actor);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_VIEW_SUPPLIERS",
          entity_table: "suppliers",
          target: "Danh sách nhà cung cấp",
        });
        return jsonResponse({ data, read_only: true, mode: "SYSADMIN_TECHNICAL_SUPPORT" });
      }

      if (supportTarget === "locations") {
        const data = await service.listLocations(actor);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_VIEW_LOCATIONS",
          entity_table: "storage_locations",
          target: "Danh mục vị trí kho",
        });
        return jsonResponse({ data, read_only: true, mode: "SYSADMIN_TECHNICAL_SUPPORT" });
      }

      return jsonResponse({ error: { code: "NOT_FOUND", message: "Support read-only route not found." } }, 404);
    }

    // -------------------------------------------------------------------------
    // Governance Read Endpoints (GET)
    // -------------------------------------------------------------------------
    if (method === "GET") {
      if (resource === "overview") {
        const [rbac, config, auditLogs, jobRuns] = await Promise.all([
          service.getRbacMetadata(actor),
          service.listSysConfig(actor),
          service.listAuditLogs(actor, { limit: 20, redact_business_data: false }),
          service.listJobRuns(actor),
        ]);
        return jsonResponse({
          data: {
            actor: {
              kind: actorKind,
              name: displayName,
              email: displayEmail,
              username: sysadminAccount?.username ?? null,
              must_change_password: sysadminAccount?.must_change_password ?? false,
              session_version: sysadminAccount?.session_version ?? null,
            },
            counts: {
              pending_users: rbac.pending_users.length,
              active_users: rbac.users.filter((u) => u.status === "ACTIVE").length,
              suspended_users: rbac.users.filter((u) => u.status === "SUSPENDED").length,
              rejected_users: rbac.users.filter((u) => u.status === "REJECTED").length,
              roles: rbac.roles.length,
              custom_roles: rbac.roles.filter((r) => !r.isSystem).length,
              permissions: rbac.permissions.length,
              config_keys: config.length,
              recent_audit_logs: auditLogs.length,
              recent_job_runs: jobRuns.length,
            },
            schedule: service.getEodScheduleConfig(),
          },
        });
      }

      if (resource === "users" || resource === "roles") {
        return jsonResponse({ data: await service.getRbacMetadata(actor) });
      }

      if (resource === "config") {
        return jsonResponse({
          data: await service.listSysConfig(actor),
          schedule: service.getEodScheduleConfig(),
        });
      }

      if (resource === "audit-logs") {
        const limitRaw = sp.get("limit");
        const limit = limitRaw ? Number(limitRaw) : 100;
        const rawActorType = sp.get("actor_type")?.trim().toUpperCase();
        const actorType: AuditActorType | undefined =
          rawActorType === "SYSADMIN" || rawActorType === "BUSINESS_USER" || rawActorType === "SYSTEM"
            ? rawActorType
            : undefined;
        const data = await service.listAuditLogs(actor, {
          actor_type: actorType,
          action_type: sp.get("action_type") ?? undefined,
          entity_table: sp.get("entity_table") ?? undefined,
          q: sp.get("q") ?? undefined,
          limit: Number.isFinite(limit) ? limit : 100,
          redact_business_data: false,
        });
        return jsonResponse({ data, read_only: true });
      }

      if (resource === "job-runs") {
        const data = await service.listJobRuns(actor);
        return jsonResponse({
          data,
          schedule: service.getEodScheduleConfig(),
          read_only: true,
        });
      }

      return jsonResponse({ error: { code: "NOT_FOUND", message: "SysAdmin route not found." } }, 404);
    }

    // -------------------------------------------------------------------------
    // Governance Write Endpoints (Users, Custom Roles, sys_config)
    // -------------------------------------------------------------------------
    if (method === "DELETE") {
      if (resource === "roles" && id) {
        const parsedRole = RoleKeySchema.safeParse(id);
        if (!parsedRole.success) {
          return jsonResponse(
            { error: { code: "VALIDATION_ERROR", message: "Mã vai trò không hợp lệ." } },
            400,
          );
        }
        return jsonResponse({ data: await service.deleteRole(actor, parsedRole.data) });
      }

      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: "Không hỗ trợ xóa cứng tài nguyên này từ cổng /sysadmin.",
          },
        },
        405,
      );
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

    if (method === "POST") {
      if (resource === "roles") {
        const parsed = CreateRoleSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "VALIDATION_ERROR",
                message: parsed.error.issues[0]?.message ?? "Dữ liệu tạo vai trò mới không hợp lệ.",
              },
            },
            400,
          );
        }
        return jsonResponse({ data: await service.createRole(actor, parsed.data) }, 201);
      }

      if (resource === "users" && id && sub === "approve") {
        const parsed = ApproveUserSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            { error: { code: "VALIDATION_ERROR", message: "Vui lòng chọn vai trò và kho mặc định để duyệt." } },
            400,
          );
        }
        return jsonResponse({ data: await service.approveUser(actor, id, parsed.data) });
      }

      if (resource === "users" && id && sub === "reject") {
        const parsed = RejectUserSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            { error: { code: "VALIDATION_ERROR", message: "Lý do từ chối không hợp lệ." } },
            400,
          );
        }
        return jsonResponse({ data: await service.rejectUser(actor, id, parsed.data) });
      }

      if (resource === "users" && id && sub === "revoke-session") {
        const parsed = RevokeUserSessionSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            { error: { code: "VALIDATION_ERROR", message: "Lý do thu hồi phiên không hợp lệ." } },
            400,
          );
        }
        return jsonResponse({
          data: await service.revokeUserSession(actor, id, parsed.data.reason),
        });
      }

      if (resource === "users") {
        const parsed = CreateUserSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "VALIDATION_ERROR",
                message: parsed.error.issues[0]?.message ?? "Dữ liệu nhân sự không hợp lệ.",
              },
            },
            400,
          );
        }
        return jsonResponse({ data: await service.createUser(actor, parsed.data) }, 201);
      }

      return jsonResponse({ error: { code: "NOT_FOUND", message: "SysAdmin route not found." } }, 404);
    }

    if (method === "PATCH" || method === "PUT") {
      if (resource === "config") {
        const parsed = UpdateSysConfigSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "VALIDATION_ERROR",
                message: parsed.error.issues[0]?.message ?? "Tham số sys_config không hợp lệ.",
              },
            },
            400,
          );
        }
        const updated = await service.updateSysConfig(actor, parsed.data);
        return jsonResponse({ data: updated, schedule: service.getEodScheduleConfig() });
      }

      if (resource === "users" && id && sub === "role") {
        const parsedRole = RoleKeySchema.safeParse(body.role);
        if (!parsedRole.success) {
          return jsonResponse(
            { error: { code: "VALIDATION_ERROR", message: "Vai trò không hợp lệ." } },
            400,
          );
        }
        return jsonResponse({ data: await service.updateUserRole(actor, id, parsedRole.data) });
      }

      if (resource === "users" && id && sub === "warehouse") {
        const parsed = UpdateUserWarehouseSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "VALIDATION_ERROR",
                message: parsed.error.issues[0]?.message ?? "Kho mặc định không hợp lệ.",
              },
            },
            400,
          );
        }
        return jsonResponse({
          data: await service.updateUserWarehouse(actor, id, parsed.data.warehouse_id),
        });
      }

      if (resource === "users" && id && sub === "status") {
        const status =
          body.status === "SUSPENDED" || body.status === "LOCKED" ? "SUSPENDED" : "ACTIVE";
        return jsonResponse({ data: await service.setUserStatus(actor, id, status) });
      }

      if (resource === "roles" && id && sub === "permissions") {
        const parsedRole = RoleKeySchema.safeParse(id);
        if (
          !parsedRole.success ||
          typeof body.permission_code !== "string" ||
          typeof body.granted !== "boolean"
        ) {
          return jsonResponse(
            { error: { code: "VALIDATION_ERROR", message: "Tham số quyền không hợp lệ." } },
            400,
          );
        }
        const permissions = await service.toggleRolePermission(
          actor,
          parsedRole.data,
          body.permission_code as PermissionCode,
          body.granted,
        );
        return jsonResponse({ data: { role: parsedRole.data, permissions } });
      }

      if (resource === "roles" && id && !sub) {
        const parsedRole = RoleKeySchema.safeParse(id);
        const parsedBody = UpdateRoleSchema.safeParse(body);
        if (!parsedRole.success || !parsedBody.success) {
          return jsonResponse(
            { error: { code: "VALIDATION_ERROR", message: "Dữ liệu cập nhật vai trò không hợp lệ." } },
            400,
          );
        }
        return jsonResponse({
          data: await service.updateRole(actor, parsedRole.data, parsedBody.data),
        });
      }

      return jsonResponse({ error: { code: "NOT_FOUND", message: "SysAdmin route not found." } }, 404);
    }

    return jsonResponse({ error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed." } }, 405);
  } catch (err) {
    return errorResponse(err);
  }
}
