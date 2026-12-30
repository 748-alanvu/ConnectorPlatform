import { NextRequest, NextResponse } from "next/server";
import {
  ApproveUserSchema,
  BatchDisposalHoldSchema,
  BinhAnInventoryService,
  ConfirmOutboundSchema,
  CreateInboundSchema,
  CreateOddLotDisposalSchema,
  CreateOrderSchema,
  CreateOutboundSchema,
  CreateProductSchema,
  CreateRetroactiveRequestSchema,
  CreateUserSchema,
  ExecuteRefundSchema,
  InventoryError,
  RejectUserSchema,
  ReviewRetroactiveRequestSchema,
  RoleKeySchema,
  RunEodJobSchema,
  UpdateProductSchema,
  type ActorContext,
  type PermissionCode,
  type RoleKey,
} from "@connector-platform/inventory";
import { readInventorySessionCookie } from "@/lib/auth-session";
import { getInventoryService, type InventoryBackend } from "@/lib/server-store";
import { SYSADMIN_SESSION_COOKIE, verifySysAdminSession } from "@/lib/sysadmin-session";

const BUSINESS_MUTATION_RESOURCES = new Set([
  "products",
  "orders",
  "nxt",
  "inbound",
  "outbound",
  "disposals",
  "snapshots",
  "retroactive-requests",
  "jobs",
]);

function extractClientIp(req: NextRequest): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip")?.trim() || "127.0.0.1";
}

async function resolveActor(req: NextRequest, service: InventoryBackend): Promise<ActorContext> {
  const previewHeader = req.headers.get("x-inventory-preview-mode");
  const session = readInventorySessionCookie(req);
  const ipAddress = extractClientIp(req);

  // When a real OAuth session cookie is present (and not in explicit dev role-preview), enforce live DB user status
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

  // Standalone SysAdmin technical support session (Read-only on business resources; writes blocked with 403 SYSADMIN_READ_ONLY)
  if (previewHeader !== "1") {
    const rawSysToken = req.cookies.get(SYSADMIN_SESSION_COOKIE)?.value;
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
        role: "OWNER",
        ipAddress,
        isSysAdmin: true,
        sysAdminUsername: liveSys.username,
      };
    }
  }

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

async function guardSysAdminBusinessWrite(
  actor: ActorContext,
  service: InventoryBackend,
  method: string,
  path: string[],
): Promise<NextResponse | null> {
  const [resource] = path;
  if (!actor.isSysAdmin || !resource || !BUSINESS_MUTATION_RESOURCES.has(resource)) {
    return null;
  }
  await service.recordSysAdminAccessLog(actor, {
    action_type: "SYSADMIN_WRITE_BLOCKED",
    entity_table: resource,
    target: `${method} /api/inventory/${path.join("/")}`,
    reason: `Chặn thao tác ghi nghiệp vụ (${method}) của sysadmin trên /api/inventory`,
  });
  return NextResponse.json(
    {
      error: {
        code: "SYSADMIN_READ_ONLY",
        message:
          "Tài khoản sysadmin chỉ có quyền xem (Read-only) dữ liệu nghiệp vụ để hỗ trợ kỹ thuật; không được tạo/sửa/xóa/duyệt nghiệp vụ.",
      },
    },
    { status: 403 },
  );
}

function errorResponse(err: unknown): NextResponse {
  if (err instanceof InventoryError) {
    return NextResponse.json(
      { error: { code: err.code, message: err.message } },
      { status: err.statusCode },
    );
  }
  const msg = err instanceof Error ? err.message : "Lỗi xử lý yêu cầu kho.";
  return NextResponse.json({ error: { code: "INVENTORY_ERROR", message: msg } }, { status: 500 });
}

type RouteContext = { params: Promise<{ path: string[] }> };

export async function GET(req: NextRequest, context: RouteContext) {
  try {
    const { path } = await context.params;
    const service = getInventoryService();
    const actor = await resolveActor(req, service);
    const sp = req.nextUrl.searchParams;
    const [resource, id, sub] = path;

    if (actor.isSysAdmin && resource && BUSINESS_MUTATION_RESOURCES.has(resource)) {
      await service.recordSysAdminAccessLog(actor, {
        action_type: `SYSADMIN_VIEW_${resource.toUpperCase()}`,
        entity_table: resource,
        entity_id: id,
        target: `GET /api/inventory/${path.join("/")}`,
      });
    }

    if (resource === "nxt" && id === "export.csv") {
      const csv = await service.exportNxtCsv(actor, {
        sku_q: sp.get("sku_q") ?? undefined,
        order_q: sp.get("order_q") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
      });
      return new NextResponse(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="nhap_xuat_ton_binh_an.csv"',
        },
      });
    }

    if (resource === "nxt") {
      const data = await service.getNxtReport(actor, {
        sku_q: sp.get("sku_q") ?? undefined,
        order_q: sp.get("order_q") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
      });
      return NextResponse.json({ data });
    }

    if (resource === "products" && id === "export.csv") {
      const csv = await service.exportProductsCsv(actor, {
        q: sp.get("q") ?? undefined,
        item_type: sp.get("item_type") ?? undefined,
      });
      return new NextResponse(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="ton_kho_kho_xuong_binh_an.csv"',
        },
      });
    }

    if (resource === "products") {
      if (id) {
        return NextResponse.json({ data: await service.getProductById(actor, id) });
      }
      const data = await service.listProducts(actor, {
        q: sp.get("q") ?? undefined,
        item_type: sp.get("item_type") ?? undefined,
        include_archived: sp.get("include_archived") === "true",
      });
      return NextResponse.json({ data });
    }

    if (resource === "locations") {
      return NextResponse.json({ data: await service.listLocations(actor) });
    }

    if (resource === "warehouses") {
      return NextResponse.json({ data: await service.listWarehouses(actor) });
    }

    if (resource === "suppliers") {
      return NextResponse.json({ data: await service.listSuppliers(actor) });
    }

    if (resource === "orders") {
      if (id && sub === "provisional-slip") {
        return NextResponse.json({ data: await service.getProvisionalSlip(actor, id) });
      }
      if (id) {
        return NextResponse.json({ data: await service.getOrderById(actor, id) });
      }
      const data = await service.listOrders(actor, {
        q: sp.get("q") ?? undefined,
        order_status: sp.get("order_status") ?? undefined,
        fulfillment_status: sp.get("fulfillment_status") ?? undefined,
        payment_status: sp.get("payment_status") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
      });
      return NextResponse.json({ data });
    }

    if (resource === "inbound") {
      const data = await service.listInboundReceipts(actor, {
        q: sp.get("q") ?? undefined,
        status: sp.get("status") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
      });
      return NextResponse.json({ data });
    }

    if (resource === "outbound") {
      const data = await service.listOutboundSlips(actor, {
        q: sp.get("q") ?? undefined,
        reason: sp.get("reason") ?? undefined,
        status: sp.get("status") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
      });
      return NextResponse.json({ data });
    }

    if (resource === "disposals" && id === "odd-lots") {
      return NextResponse.json({ data: await service.getOddLotDisposalOverview(actor) });
    }

    if (resource === "disposals" && id === "holds") {
      return NextResponse.json({
        data: await service.getDisposalHoldReport(actor, {
          from: sp.get("from") ?? undefined,
          to: sp.get("to") ?? undefined,
          status: sp.get("status") ?? undefined,
        }),
      });
    }

    if (resource === "users") {
      return NextResponse.json({ data: await service.getRbacMetadata(actor) });
    }

    if (resource === "permissions") {
      const rawPerms = await service.getActorPermissions(actor);
      const permissions = rawPerms instanceof Set ? Array.from(rawPerms) : rawPerms;
      return NextResponse.json({
        data: {
          role: actor.role,
          permissions,
        },
      });
    }

    if (resource === "events") {
      return NextResponse.json({ data: service.cache.getRecentEvents(50) });
    }

    if (resource === "snapshots") {
      return NextResponse.json({
        data: await service.listDailySnapshots(actor, {
          from: sp.get("from") ?? undefined,
          to: sp.get("to") ?? undefined,
          sku_q: sp.get("sku_q") ?? undefined,
        }),
        schedule: service.getEodScheduleConfig(),
      });
    }

    if (resource === "jobs" && id === "eod-runs") {
      return NextResponse.json({
        data: await service.listJobRuns(actor),
        schedule: service.getEodScheduleConfig(),
      });
    }

    if (resource === "retroactive-requests") {
      return NextResponse.json({
        data: await service.listRetroactiveApprovalRequests(actor, {
          status: sp.get("status") ?? undefined,
        }),
      });
    }

    return NextResponse.json({ error: { code: "NOT_FOUND", message: "Route not found." } }, { status: 404 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest, context: RouteContext) {
  try {
    const { path } = await context.params;
    const service = getInventoryService();
    const actor = await resolveActor(req, service);
    const blocked = await guardSysAdminBusinessWrite(actor, service, "POST", path);
    if (blocked) return blocked;
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const [resource, id, sub] = path;

    if (resource === "reset") {
      if (service instanceof BinhAnInventoryService) {
        service.resetToSeed();
        return NextResponse.json({ data: { reset: true, mode: "in_memory" } });
      }
      return NextResponse.json(
        { error: { code: "UNSUPPORTED_IN_DB_MODE", message: "Không hỗ trợ reset mẫu khi đang nối PostgreSQL thật." } },
        { status: 400 },
      );
    }

    if (resource === "products" && id && sub === "archive") {
      const data = await service.archiveProduct(actor, id, typeof body.reason === "string" ? body.reason : undefined);
      return NextResponse.json({ data });
    }

    if (resource === "products") {
      const parsed = CreateProductSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Invalid product" } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.createProduct(actor, parsed.data) }, { status: 201 });
    }

    if (resource === "orders" && id && sub === "refund") {
      const parsed = ExecuteRefundSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Invalid refund" } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.executeRefund(actor, id, parsed.data) });
    }

    if (resource === "orders") {
      const parsed = CreateOrderSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Invalid order" } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.createOrderSnapshot(actor, parsed.data) }, { status: 201 });
    }

    if (resource === "inbound" && id && sub === "confirm") {
      const data = await service.confirmInboundReceipt(id, actor);
      return NextResponse.json({ data });
    }

    if (resource === "inbound" && id && sub === "retroactive-edit") {
      const effectiveDate = typeof body.effective_date === "string" ? body.effective_date : new Date().toISOString().slice(0, 10);
      const data = await service.recalculateFromRetroactiveEdit(effectiveDate, actor, {
        documentId: id,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      return NextResponse.json({ data }, { status: 202 });
    }

    if (resource === "inbound") {
      const parsed = CreateInboundSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Invalid inbound" } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.createInboundReceipt(actor, parsed.data) }, { status: 201 });
    }

    if (resource === "outbound" && id && sub === "confirm") {
      const parsed = ConfirmOutboundSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: "Invalid outbound confirmation" } },
          { status: 400 },
        );
      }
      const data = await service.confirmOutboundSlip(id, actor, parsed.data);
      return NextResponse.json({ data });
    }

    if (resource === "outbound") {
      const parsed = CreateOutboundSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Invalid outbound" } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.createOutboundSlip(actor, parsed.data) }, { status: 201 });
    }

    if (resource === "disposals" && id === "odd-lots") {
      const parsed = CreateOddLotDisposalSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu đề xuất xuất hủy không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.createOddLotDisposalSlip(actor, parsed.data) }, { status: 201 });
    }

    if (resource === "disposals" && id === "holds" && sub === "batch-slip") {
      const parsed = BatchDisposalHoldSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: "Vui lòng chọn ít nhất 1 khúc chờ hủy để gộp phiếu xuất hủy." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.createBatchDisposalSlipFromHolds(actor, parsed.data) }, { status: 201 });
    }

    if (resource === "users" && id && sub === "approve") {
      const parsed = ApproveUserSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: "Vui lòng chọn vai trò và kho mặc định để duyệt." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.approveUser(actor, id, parsed.data) });
    }

    if (resource === "users" && id && sub === "reject") {
      const parsed = RejectUserSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: "Lý do từ chối không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.rejectUser(actor, id, parsed.data) });
    }

    if (resource === "users") {
      const parsed = CreateUserSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Invalid user" } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.createUser(actor, parsed.data) }, { status: 201 });
    }

    if (resource === "jobs" && id === "eod-recalc") {
      const parsed = RunEodJobSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: "Tham số chạy job cuối ngày không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.runEodWacAndSnapshotJob(actor, parsed.data) });
    }

    if (resource === "retroactive-requests" && id && sub === "review") {
      const parsed = ReviewRetroactiveRequestSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: "Tham số duyệt yêu cầu hồi tố không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json({
        data: await service.reviewRetroactiveApprovalRequest(actor, id, parsed.data),
      });
    }

    if (resource === "retroactive-requests") {
      const parsed = CreateRetroactiveRequestSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu yêu cầu hồi tố không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json(
        { data: await service.createRetroactiveApprovalRequest(actor, parsed.data) },
        { status: 201 },
      );
    }

    return NextResponse.json({ error: { code: "NOT_FOUND", message: "Route not found." } }, { status: 404 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: NextRequest, context: RouteContext) {
  try {
    const { path } = await context.params;
    const service = getInventoryService();
    const actor = await resolveActor(req, service);
    const blocked = await guardSysAdminBusinessWrite(actor, service, "PATCH", path);
    if (blocked) return blocked;
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const [resource, id, sub] = path;

    if (resource === "products" && id) {
      const parsed = UpdateProductSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Invalid update" } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.updateProduct(actor, id, parsed.data) });
    }

    if (resource === "orders" && id) {
      return NextResponse.json({ data: await service.updateOrder(actor, id, body) });
    }

    if (resource === "inbound" && id) {
      return NextResponse.json({ data: await service.updateInboundReceipt(actor, id, body) });
    }

    if (resource === "users" && id && sub === "role") {
      const parsedRole = RoleKeySchema.safeParse(body.role);
      if (!parsedRole.success) {
        return NextResponse.json({ error: { code: "VALIDATION_ERROR", message: "Vai trò không hợp lệ." } }, { status: 400 });
      }
      return NextResponse.json({ data: await service.updateUserRole(actor, id, parsedRole.data) });
    }

    if (resource === "users" && id && sub === "status") {
      const status =
        body.status === "SUSPENDED" || body.status === "LOCKED" ? "SUSPENDED" : "ACTIVE";
      return NextResponse.json({ data: await service.setUserStatus(actor, id, status) });
    }

    if (resource === "roles" && id && sub === "permissions") {
      const parsedRole = RoleKeySchema.safeParse(id);
      if (!parsedRole.success || typeof body.permission_code !== "string" || typeof body.granted !== "boolean") {
        return NextResponse.json({ error: { code: "VALIDATION_ERROR", message: "Tham số quyền không hợp lệ." } }, { status: 400 });
      }
      const permissions = await service.toggleRolePermission(
        actor,
        parsedRole.data,
        body.permission_code as PermissionCode,
        body.granted,
      );
      return NextResponse.json({ data: { role: parsedRole.data, permissions } });
    }

    return NextResponse.json({ error: { code: "NOT_FOUND", message: "Route not found." } }, { status: 404 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  try {
    const { path } = await context.params;
    const service = getInventoryService();
    const actor = await resolveActor(req, service);
    const blocked = await guardSysAdminBusinessWrite(actor, service, "DELETE", path);
    if (blocked) return blocked;
    const [resource, id] = path;

    if (resource === "products" && id) {
      return NextResponse.json({ data: await service.deleteProductGuard(actor, id) });
    }
    if (resource === "orders" && id) {
      return NextResponse.json({ data: await service.deleteOrder(actor, id) });
    }
    if (resource === "inbound" && id) {
      return NextResponse.json({ data: await service.deleteInboundReceipt(actor, id) });
    }
    if (resource === "outbound" && id) {
      return NextResponse.json({ data: await service.deleteOutboundSlip(actor, id) });
    }

    return NextResponse.json({ error: { code: "NOT_FOUND", message: "Route not found." } }, { status: 404 });
  } catch (err) {
    return errorResponse(err);
  }
}
