import {
  ApproveUserSchema,
  BatchDisposalHoldSchema,
  ChangeSysAdminPasswordSchema,
  CleanupDemoDataSchema,
  ConfirmOutboundSchema,
  CreateInboundSchema,
  CreateOddLotDisposalSchema,
  CreateOrderSchema,
  CreateOutboundSchema,
  CreateProductSchema,
  CreateRetroactiveRequestSchema,
  CreateRoleSchema,
  CreateUserSchema,
  DEFAULT_ROLE_PERMISSIONS,
  ExecuteRefundSchema,
  InventoryError,
  RejectUserSchema,
  ReviewRetroactiveRequestSchema,
  RevokeUserSessionSchema,
  RoleKeySchema,
  RunEodJobSchema,
  SeedDemoDataSchema,
  SysAdminLoginSchema,
  UpdateDemoLockSchema,
  UpdateMenuVisibilitySchema,
  UpdateNotificationRulesSchema,
  UpdateProductSchema,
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

export const BUSINESS_RESOURCES = new Set([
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
  "jobs",
  "suppliers",
  "locations",
]);

async function safeResolve<T>(fn: () => T | Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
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

  const userId =
    req.headers.get("x-inventory-user-id")?.trim() ||
    (decision.actorKind === "SYSADMIN" ? "sysadmin" : "u-01");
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
    const [resource, id, sub, sub2] = path;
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

    // Immutable audit trail guard: audit_logs and job_runs history are strictly append-only
    if (method !== "GET" && (resource === "audit-logs" || resource === "job-runs")) {
      return jsonResponse(
        {
          error: {
            code: "READ_ONLY_RESOURCE",
            message: "Nhật ký kiểm toán và lịch sử chạy job là bất biến (chỉ đọc).",
          },
        },
        405,
      );
    }

    const resolved = await resolveSysAdminActor(req, service, options);
    if (!resolved.ok) return resolved.response;

    const { actor, actorKind, displayEmail, displayName, sysadminAccount } = resolved.ctx;
    const url = new URL(req.url);
    const sp = url.searchParams;

    // -------------------------------------------------------------------------
    // Full Business Access for SysAdmin (Read + Write + Confirm + Approve)
    // Every read/write/confirm/delete MUST record full Audit Log (actor_type='SYSADMIN', IP, UTC+7, old/new values)
    // Supports both `/api/sysadmin/<resource>` and `/api/sysadmin/support/<resource>`
    // -------------------------------------------------------------------------
    if (resource && BUSINESS_RESOURCES.has(resource)) {
      const bizTarget = resource === "support" ? (id ?? "") : resource;
      const bizId = resource === "support" ? sub : id;
      const bizSub = resource === "support" ? sub2 : sub;

      if (method === "GET") {
        if (bizTarget === "nxt") {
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
            reason: "SysAdmin xem báo cáo NXT & giá vốn",
          });
          return jsonResponse({ data, mode: "SYSADMIN_FULL_ACCESS" });
        }

        if (bizTarget === "products") {
          const filters = {
            q: sp.get("q") ?? undefined,
            item_type: sp.get("item_type") ?? undefined,
            include_archived: sp.get("include_archived") === "true",
          };
          const data = bizId
            ? await service.getProductById(actor, bizId)
            : await service.listProducts(actor, filters);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_VIEW_PRODUCTS_COST",
            entity_table: "products",
            entity_id: bizId,
            target: bizId ? `SKU ${bizId}` : "Danh mục SKU, tồn kho & giá vốn",
            filters,
            reason: "SysAdmin xem danh mục SKU & giá vốn",
          });
          return jsonResponse({ data, mode: "SYSADMIN_FULL_ACCESS" });
        }

        if (bizTarget === "orders") {
          const filters = {
            q: sp.get("q") ?? undefined,
            order_status: sp.get("order_status") ?? undefined,
            fulfillment_status: sp.get("fulfillment_status") ?? undefined,
            payment_status: sp.get("payment_status") ?? undefined,
            from: sp.get("from") ?? undefined,
            to: sp.get("to") ?? undefined,
          };
          const data =
            bizId && bizSub === "provisional-slip"
              ? await service.getProvisionalSlip(actor, bizId)
              : bizId
                ? await service.getOrderById(actor, bizId)
                : await service.listOrders(actor, filters);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_VIEW_ORDERS",
            entity_table: "orders",
            entity_id: bizId,
            target: bizId ? `Đơn hàng ${bizId}` : "Danh sách đơn hàng",
            filters,
            reason: "SysAdmin xem dữ liệu đơn hàng",
          });
          return jsonResponse({ data, mode: "SYSADMIN_FULL_ACCESS" });
        }

        if (bizTarget === "inbound") {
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
            reason: "SysAdmin xem phiếu nhập kho & đơn giá nhập",
          });
          return jsonResponse({ data, mode: "SYSADMIN_FULL_ACCESS" });
        }

        if (bizTarget === "outbound") {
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
            reason: "SysAdmin xem phiếu xuất kho",
          });
          return jsonResponse({ data, mode: "SYSADMIN_FULL_ACCESS" });
        }

        if (bizTarget === "disposal-holds" || bizTarget === "disposals") {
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
            reason: "SysAdmin xem khu chờ hủy & đề xuất vải lẻ",
          });
          return jsonResponse({
            data: { holds, odd_lots: oddLots },
            mode: "SYSADMIN_FULL_ACCESS",
          });
        }

        if (bizTarget === "snapshots") {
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
            reason: "SysAdmin xem bảng snapshot cuối ngày",
          });
          return jsonResponse({
            data,
            schedule: service.getEodScheduleConfig(),
            mode: "SYSADMIN_FULL_ACCESS",
          });
        }

        if (bizTarget === "jobs" && bizId === "eod-runs") {
          const data = await service.listJobRuns(actor);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_VIEW_JOB_RUNS",
            entity_table: "inventory_job_runs",
            target: "Lịch sử chạy Job cuối ngày",
          });
          return jsonResponse({ data, schedule: service.getEodScheduleConfig() });
        }

        if (bizTarget === "retroactive-requests") {
          const filters = { status: sp.get("status") ?? undefined };
          const data = await service.listRetroactiveApprovalRequests(actor, filters);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_VIEW_RETROACTIVE_REQUESTS",
            entity_table: "retroactive_approval_requests",
            target: "Hàng đợi duyệt hồi tố",
            filters,
          });
          return jsonResponse({ data, mode: "SYSADMIN_FULL_ACCESS" });
        }

        if (bizTarget === "suppliers") {
          const data = await service.listSuppliers(actor);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_VIEW_SUPPLIERS",
            entity_table: "suppliers",
            target: "Danh sách nhà cung cấp",
          });
          return jsonResponse({ data });
        }

        if (bizTarget === "locations") {
          const data = await service.listLocations(actor);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_VIEW_LOCATIONS",
            entity_table: "storage_locations",
            target: "Danh mục vị trí kho",
          });
          return jsonResponse({ data });
        }

        return jsonResponse({ error: { code: "NOT_FOUND", message: "Business route not found." } }, 404);
      }

      // Business WRITE / CONFIRM / APPROVE / DELETE (Full access for sysadmin + mandatory audit log)
      const body = method === "DELETE" ? {} : ((await req.json().catch(() => ({}))) as Record<string, unknown>);

      if (bizTarget === "products") {
        if (method === "POST" && bizId && bizSub === "archive") {
          const prev = await safeResolve(() => service.getProductById(actor, bizId));
          const data = await service.archiveProduct(
            actor,
            bizId,
            typeof body.reason === "string" ? body.reason : undefined,
          );
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_ARCHIVE_PRODUCT",
            entity_table: "products",
            entity_id: bizId,
            old_values: prev ? { status: prev.status, sku_code: prev.sku_code } : null,
            new_values: { status: "ARCHIVED", sku_code: prev?.sku_code },
            reason: typeof body.reason === "string" ? body.reason : "SysAdmin chuyển Ngừng kinh doanh SKU",
          });
          return jsonResponse({ data });
        }
        if (method === "POST" && !bizId) {
          const parsed = CreateProductSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu sản phẩm không hợp lệ." } },
              400,
            );
          }
          const created = await service.createProduct(actor, parsed.data);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_CREATE_PRODUCT",
            entity_table: "products",
            entity_id: created.id,
            old_values: null,
            new_values: {
              sku_code: created.sku_code,
              width_cm: created.width_cm,
              name: created.name,
              default_cost: created.default_cost,
              sale_price: created.sale_price,
            },
            reason: `SysAdmin tạo mới SKU ${created.sku_code}`,
          });
          return jsonResponse({ data: created }, 201);
        }
        if ((method === "PATCH" || method === "PUT") && bizId) {
          const parsed = UpdateProductSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu cập nhật sản phẩm không hợp lệ." } },
              400,
            );
          }
          const prev = await safeResolve(() => service.getProductById(actor, bizId));
          const updated = await service.updateProduct(actor, bizId, parsed.data);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_UPDATE_PRODUCT",
            entity_table: "products",
            entity_id: updated.id,
            old_values: prev
              ? { name: prev.name, default_cost: prev.default_cost, sale_price: prev.sale_price }
              : null,
            new_values: { name: updated.name, default_cost: updated.default_cost, sale_price: updated.sale_price },
            reason: `SysAdmin cập nhật SKU ${updated.sku_code}`,
          });
          return jsonResponse({ data: updated });
        }
        if (method === "DELETE" && bizId) {
          const prev = await safeResolve(() => service.getProductById(actor, bizId));
          const res = await service.deleteProductGuard(actor, bizId);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_DELETE_PRODUCT",
            entity_table: "products",
            entity_id: bizId,
            old_values: prev ? { sku_code: prev.sku_code, name: prev.name } : null,
            new_values: { deleted: true },
            reason: `SysAdmin xóa SKU ${prev?.sku_code ?? bizId}`,
          });
          return jsonResponse({ data: res });
        }
      }

      if (bizTarget === "orders") {
        if (method === "POST" && bizId && bizSub === "refund") {
          const parsed = ExecuteRefundSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu hoàn tiền không hợp lệ." } },
              400,
            );
          }
          const data = await service.executeRefund(actor, bizId, parsed.data);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_REFUND_ORDER",
            entity_table: "refunds",
            entity_id: data.refund.id,
            new_values: { order_id: bizId, amount: data.refund.amount, method: data.refund.method },
            reason: parsed.data.note ?? `SysAdmin xác nhận hoàn tiền đơn ${data.order.order_no}`,
          });
          return jsonResponse({ data });
        }
        if (method === "POST" && !bizId) {
          const parsed = CreateOrderSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu đơn hàng không hợp lệ." } },
              400,
            );
          }
          const created = await service.createOrderSnapshot(actor, parsed.data);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_CREATE_ORDER",
            entity_table: "orders",
            entity_id: created.id,
            old_values: null,
            new_values: {
              order_no: created.order_no,
              customer_name: created.customer_name,
              total_amount: created.total_amount,
            },
            reason: `SysAdmin tạo đơn hàng ${created.order_no}`,
          });
          return jsonResponse({ data: created }, 201);
        }
        if ((method === "PATCH" || method === "PUT") && bizId) {
          const prev = await safeResolve(() => service.getOrderById(actor, bizId));
          const updated = await service.updateOrder(actor, bizId, body);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_UPDATE_ORDER",
            entity_table: "orders",
            entity_id: updated.id,
            old_values: prev
              ? { order_status: prev.order_status, payment_status: prev.payment_status }
              : null,
            new_values: { order_status: updated.order_status, payment_status: updated.payment_status, patch: body },
            reason: `SysAdmin cập nhật đơn hàng ${updated.order_no}`,
          });
          return jsonResponse({ data: updated });
        }
        if (method === "DELETE" && bizId) {
          const prev = await safeResolve(() => service.getOrderById(actor, bizId));
          const res = await service.deleteOrder(actor, bizId);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_DELETE_ORDER",
            entity_table: "orders",
            entity_id: bizId,
            old_values: prev ? { order_no: prev.order_no, order_status: prev.order_status } : null,
            new_values: { deleted: true },
            reason: `SysAdmin xóa đơn hàng ${prev?.order_no ?? bizId}`,
          });
          return jsonResponse({ data: res });
        }
      }

      if (bizTarget === "inbound") {
        if (method === "POST" && bizId && bizSub === "confirm") {
          const data = await service.confirmInboundReceipt(bizId, actor);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_CONFIRM_INBOUND",
            entity_table: "inventory_documents",
            entity_id: bizId,
            new_values: { document_id: bizId, status: "CONFIRMED" },
            reason: `SysAdmin xác nhận phiếu nhập ${bizId}`,
          });
          return jsonResponse({ data });
        }
        if (method === "POST" && bizId && bizSub === "retroactive-edit") {
          const effectiveDate =
            typeof body.effective_date === "string"
              ? body.effective_date
              : new Date().toISOString().slice(0, 10);
          const data = await service.recalculateFromRetroactiveEdit(effectiveDate, actor, {
            documentId: bizId,
            reason: typeof body.reason === "string" ? body.reason : undefined,
          });
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_RETROACTIVE_RECALC",
            entity_table: "cost_recalc_jobs",
            entity_id: data.job.id,
            new_values: { document_id: bizId, effective_date: effectiveDate },
            reason: typeof body.reason === "string" ? body.reason : "SysAdmin kích hoạt chạy lại giá vốn hồi tố",
          });
          return jsonResponse({ data }, 202);
        }
        if (method === "POST" && !bizId) {
          const parsed = CreateInboundSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu phiếu nhập không hợp lệ." } },
              400,
            );
          }
          const created = await service.createInboundReceipt(actor, parsed.data);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_CREATE_INBOUND",
            entity_table: "inventory_documents",
            entity_id: created.id,
            new_values: {
              document_no: created.document_no,
              doc_date: created.doc_date,
              item_count: created.items.length,
            },
            reason: `SysAdmin tạo phiếu nhập ${created.document_no}`,
          });
          return jsonResponse({ data: created }, 201);
        }
        if ((method === "PATCH" || method === "PUT") && bizId) {
          const updated = await service.updateInboundReceipt(actor, bizId, body);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_UPDATE_INBOUND",
            entity_table: "inventory_documents",
            entity_id: updated.id,
            new_values: { document_no: updated.document_no, patch: body },
            reason: `SysAdmin cập nhật phiếu nhập ${updated.document_no}`,
          });
          return jsonResponse({ data: updated });
        }
        if (method === "DELETE" && bizId) {
          const res = await service.deleteInboundReceipt(actor, bizId);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_DELETE_INBOUND",
            entity_table: "inventory_documents",
            entity_id: bizId,
            new_values: { deleted: true },
            reason: `SysAdmin xóa phiếu nhập ${bizId}`,
          });
          return jsonResponse({ data: res });
        }
      }

      if (bizTarget === "outbound") {
        if (method === "POST" && bizId && bizSub === "confirm") {
          const parsed = ConfirmOutboundSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: "Tham số xác nhận phiếu xuất không hợp lệ." } },
              400,
            );
          }
          const data = await service.confirmOutboundSlip(bizId, actor, parsed.data);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_CONFIRM_OUTBOUND",
            entity_table: "inventory_documents",
            entity_id: bizId,
            new_values: { document_id: bizId, status: "CONFIRMED", disposal_holds: parsed.data.disposal_holds?.length ?? 0 },
            reason: `SysAdmin xác nhận phiếu xuất ${bizId}`,
          });
          return jsonResponse({ data });
        }
        if (method === "POST" && !bizId) {
          const parsed = CreateOutboundSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu phiếu xuất không hợp lệ." } },
              400,
            );
          }
          const created = await service.createOutboundSlip(actor, parsed.data);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_CREATE_OUTBOUND",
            entity_table: "inventory_documents",
            entity_id: created.id,
            new_values: { document_no: created.document_no, outbound_reason: created.outbound_reason },
            reason: `SysAdmin tạo phiếu xuất ${created.document_no}`,
          });
          return jsonResponse({ data: created }, 201);
        }
        if (method === "DELETE" && bizId) {
          const res = await service.deleteOutboundSlip(actor, bizId);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_DELETE_OUTBOUND",
            entity_table: "inventory_documents",
            entity_id: bizId,
            new_values: { deleted: true },
            reason: `SysAdmin xóa phiếu xuất ${bizId}`,
          });
          return jsonResponse({ data: res });
        }
      }

      if (bizTarget === "disposals" || bizTarget === "disposal-holds") {
        if (method === "POST" && bizId === "odd-lots") {
          const parsed = CreateOddLotDisposalSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: "Dữ liệu xuất hủy vải lẻ không hợp lệ." } },
              400,
            );
          }
          const created = await service.createOddLotDisposalSlip(actor, parsed.data);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_CREATE_ODD_LOT_DISPOSAL",
            entity_table: "inventory_documents",
            entity_id: created.id,
            new_values: { document_no: created.document_no, product_id: parsed.data.product_id },
            reason: `SysAdmin tạo phiếu xuất hủy vải lẻ ${created.document_no}`,
          });
          return jsonResponse({ data: created }, 201);
        }
        if (method === "POST" && bizId === "holds" && bizSub === "batch-slip") {
          const parsed = BatchDisposalHoldSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: "Vui lòng chọn ít nhất 1 khúc chờ hủy." } },
              400,
            );
          }
          const created = await service.createBatchDisposalSlipFromHolds(actor, parsed.data);
          const batchDocId = "document_id" in created ? created.document_id : created.document.id;
          const batchDocNo = "document_no" in created ? created.document_no : created.document.document_no;
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_CREATE_BATCH_DISPOSAL",
            entity_table: "inventory_documents",
            entity_id: batchDocId,
            new_values: { document_no: batchDocNo, lot_count: created.lot_count },
            reason: `SysAdmin gộp phiếu xuất hủy ${batchDocNo}`,
          });
          return jsonResponse({ data: created }, 201);
        }
      }

      if (bizTarget === "jobs" && method === "POST" && bizId === "eod-recalc") {
        const parsed = RunEodJobSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            { error: { code: "VALIDATION_ERROR", message: "Tham số chạy job cuối ngày không hợp lệ." } },
            400,
          );
        }
        const data = await service.runEodWacAndSnapshotJob(actor, parsed.data);
        await service.recordSysAdminAccessLog(actor, {
          action_type: "SYSADMIN_RUN_EOD_JOB",
          entity_table: "inventory_job_runs",
          entity_id: data.job_run_id,
          new_values: {
            start_date: data.start_date,
            end_date: data.end_date,
            snapshots_upserted: data.snapshots_upserted,
          },
          reason: `SysAdmin chạy job chốt tồn & giá vốn cuối ngày (${data.start_date} -> ${data.end_date})`,
        });
        return jsonResponse({ data });
      }

      if (bizTarget === "retroactive-requests") {
        if (method === "POST" && bizId && bizSub === "review") {
          const parsed = ReviewRetroactiveRequestSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: "Tham số duyệt yêu cầu hồi tố không hợp lệ." } },
              400,
            );
          }
          const data = await service.reviewRetroactiveApprovalRequest(actor, bizId, parsed.data);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_REVIEW_RETROACTIVE_REQUEST",
            entity_table: "retroactive_approval_requests",
            entity_id: bizId,
            new_values: { decision: parsed.data.decision },
            reason: parsed.data.note ?? `SysAdmin duyệt yêu cầu hồi tố (${parsed.data.decision})`,
          });
          return jsonResponse({ data });
        }
        if (method === "POST" && !bizId) {
          const parsed = CreateRetroactiveRequestSchema.safeParse(body);
          if (!parsed.success) {
            return jsonResponse(
              { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu yêu cầu hồi tố không hợp lệ." } },
              400,
            );
          }
          const created = await service.createRetroactiveApprovalRequest(actor, parsed.data);
          await service.recordSysAdminAccessLog(actor, {
            action_type: "SYSADMIN_CREATE_RETROACTIVE_REQUEST",
            entity_table: "retroactive_approval_requests",
            entity_id: created.request.id,
            new_values: {
              entity_type: created.request.entity_type,
              entity_no: created.request.entity_no,
              action_type: created.request.action_type,
            },
            reason: parsed.data.reason,
          });
          return jsonResponse({ data: created }, 201);
        }
      }

      return jsonResponse({ error: { code: "NOT_FOUND", message: "Business route not found." } }, 404);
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

      if (resource === "menu-visibility") {
        return jsonResponse({
          data: await service.getMenuVisibilityConfig(),
        });
      }

      if (resource === "notification-rules") {
        return jsonResponse({
          data: await service.getNotificationRules(),
        });
      }

      if (resource === "demo" && (!id || id === "preview")) {
        if (actorKind !== "SYSADMIN") {
          return jsonResponse(
            {
              error: {
                code: "FORBIDDEN",
                message: "Chỉ tài khoản sysadmin mới được xem/quản lý dữ liệu Demo.",
              },
            },
            403,
          );
        }
        return jsonResponse({
          data: await service.previewDemoData({ ...actor, isSysAdmin: true }),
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

      if (resource === "demo") {
        if (actorKind !== "SYSADMIN") {
          return jsonResponse(
            {
              error: {
                code: "FORBIDDEN",
                message: "Chỉ tài khoản sysadmin mới được xóa dữ liệu Demo.",
              },
            },
            403,
          );
        }
        const delBody = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const parsed = CleanupDemoDataSchema.safeParse({
          confirm_code: delBody.confirm_code ?? sp.get("confirm_code") ?? "",
          reason: delBody.reason,
        });
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "DEMO_CLEANUP_CONFIRM_MISMATCH",
                message: parsed.error.issues[0]?.message ?? "Vui lòng nhập chính xác mã xác nhận XOA-DEMO.",
              },
            },
            400,
          );
        }
        return jsonResponse({
          data: await service.cleanupDemoData(
            { ...actor, isSysAdmin: true },
            parsed.data.confirm_code,
            parsed.data.reason,
          ),
        });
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
      if (resource === "demo" && id === "seed") {
        if (actorKind !== "SYSADMIN") {
          return jsonResponse(
            {
              error: {
                code: "FORBIDDEN",
                message: "Chỉ tài khoản sysadmin mới được khởi tạo dữ liệu mẫu Demo.",
              },
            },
            403,
          );
        }
        const parsed = SeedDemoDataSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "VALIDATION_ERROR",
                message: parsed.error.issues[0]?.message ?? "Tham số khởi tạo dữ liệu Demo không hợp lệ.",
              },
            },
            400,
          );
        }
        return jsonResponse({
          data: await service.seedDemoData({ ...actor, isSysAdmin: true }, parsed.data.reason),
        });
      }

      if (resource === "demo" && id === "cleanup") {
        if (actorKind !== "SYSADMIN") {
          return jsonResponse(
            {
              error: {
                code: "FORBIDDEN",
                message: "Chỉ tài khoản sysadmin mới được xóa dữ liệu Demo.",
              },
            },
            403,
          );
        }
        const parsed = CleanupDemoDataSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "DEMO_CLEANUP_CONFIRM_MISMATCH",
                message: parsed.error.issues[0]?.message ?? "Vui lòng nhập chính xác mã xác nhận XOA-DEMO.",
              },
            },
            400,
          );
        }
        return jsonResponse({
          data: await service.cleanupDemoData(
            { ...actor, isSysAdmin: true },
            parsed.data.confirm_code,
            parsed.data.reason,
          ),
        });
      }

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
      if (resource === "demo" && id === "lock") {
        if (actorKind !== "SYSADMIN") {
          return jsonResponse(
            {
              error: {
                code: "FORBIDDEN",
                message: "Chỉ tài khoản sysadmin mới được khóa/mở khóa công cụ dữ liệu Demo.",
              },
            },
            403,
          );
        }
        const parsed = UpdateDemoLockSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "VALIDATION_ERROR",
                message: parsed.error.issues[0]?.message ?? "Tham số khóa công cụ Demo không hợp lệ.",
              },
            },
            400,
          );
        }
        return jsonResponse({
          data: await service.setDemoToolsLocked(
            { ...actor, isSysAdmin: true },
            parsed.data.locked,
            parsed.data.reason,
          ),
        });
      }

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

      if (resource === "menu-visibility") {
        if (actorKind !== "SYSADMIN") {
          return jsonResponse(
            {
              error: {
                code: "FORBIDDEN",
                message: "Chỉ tài khoản sysadmin mới được cấu hình hiển thị menu trái.",
              },
            },
            403,
          );
        }
        const parsed = UpdateMenuVisibilitySchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "VALIDATION_ERROR",
                message: parsed.error.issues[0]?.message ?? "Cấu hình hiển thị menu không hợp lệ.",
              },
            },
            400,
          );
        }
        return jsonResponse({
          data: await service.updateMenuVisibilityConfig(
            { ...actor, isSysAdmin: true },
            parsed.data,
          ),
        });
      }

      if (resource === "notification-rules") {
        const parsed = UpdateNotificationRulesSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              error: {
                code: "VALIDATION_ERROR",
                message:
                  parsed.error.issues[0]?.message ??
                  "Ma trận cấu hình người nhận thông báo không hợp lệ.",
              },
            },
            400,
          );
        }
        return jsonResponse({
          data: await service.updateNotificationRules(
            actorKind === "SYSADMIN" ? { ...actor, isSysAdmin: true } : actor,
            parsed.data,
          ),
        });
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
