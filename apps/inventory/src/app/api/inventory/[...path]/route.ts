import { after, NextRequest, NextResponse } from "next/server";
import {
  ApproveUserSchema,
  BatchDisposalHoldSchema,
  BinhAnInventoryService,
  CancelOrderSchema,
  ConfirmOrderSchema,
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
  toProductMasterDto,
  UpdateInboundReceiptSchema,
  UpdateMenuVisibilitySchema,
  UpdateOrderSchema,
  UpdateOutboundSlipSchema,
  UpdateProductSchema,
  type AvailableStockStatusFilter,
  type PermissionCode,
} from "@connector-platform/inventory";
import {
  auditSysAdminBusinessRequest,
  resolveBusinessActor,
} from "@/lib/business-session";
import { getInventoryService } from "@/lib/server-store";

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
    const actor = await resolveBusinessActor(req, service);
    const sp = req.nextUrl.searchParams;
    const [resource, id, sub] = path;

    // Non-blocking audit logging for SysAdmin read (GET) requests via Next.js after();
    // mutations (POST/PATCH/PUT/DELETE) remain strictly synchronous.
    if (actor.isSysAdmin) {
      try {
        after(async () => {
          try {
            await auditSysAdminBusinessRequest(actor, service, "GET", path);
          } catch {
            // Never crash background post-response hook
          }
        });
      } catch {
        // Fallback when invoked outside Next.js request context (e.g., direct route unit tests)
        await auditSysAdminBusinessRequest(actor, service, "GET", path);
      }
    }

    if (resource === "nxt" && id === "export.csv") {
      const format = sp.get("format")?.toLowerCase() === "xlsx" ? "xlsx" : "csv";
      const csv = await service.exportNxtCsv(actor, {
        sku_q: sp.get("sku_q") ?? undefined,
        order_q: sp.get("order_q") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
        format,
      });
      return new NextResponse(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="nhap_xuat_ton_binh_an.csv"',
          "cache-control": "no-store",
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

    if (resource === "available-stock" && id === "export.csv") {
      const rawStatus = sp.get("stock_status")?.trim().toUpperCase();
      const stockStatus: AvailableStockStatusFilter =
        rawStatus === "IN_STOCK" ||
        rawStatus === "LOW_STOCK" ||
        rawStatus === "OUT_OF_STOCK" ||
        rawStatus === "RESERVED"
          ? rawStatus
          : "ALL";
      const format = sp.get("format")?.toLowerCase() === "xlsx" ? "xlsx" : "csv";
      const csv = await service.exportAvailableStockCsv(actor, {
        q: sp.get("q") ?? undefined,
        item_type: sp.get("item_type") ?? undefined,
        location_code: sp.get("location_code") ?? undefined,
        stock_status: stockStatus,
        format,
      });
      return new NextResponse(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="ton_kha_dung_kho_xuong_binh_an.csv"',
          "cache-control": "no-store",
        },
      });
    }

    if (resource === "available-stock") {
      const rawStatus = sp.get("stock_status")?.trim().toUpperCase();
      const stockStatus: AvailableStockStatusFilter =
        rawStatus === "IN_STOCK" ||
        rawStatus === "LOW_STOCK" ||
        rawStatus === "OUT_OF_STOCK" ||
        rawStatus === "RESERVED"
          ? rawStatus
          : "ALL";
      const page = Number(sp.get("page") ?? 1);
      const pageSize = Number(sp.get("page_size") ?? 20);
      const data = await service.listAvailableStock(actor, {
        q: sp.get("q") ?? undefined,
        item_type: sp.get("item_type") ?? undefined,
        location_code: sp.get("location_code") ?? undefined,
        stock_status: stockStatus,
        page: Number.isFinite(page) ? page : 1,
        page_size: Number.isFinite(pageSize) ? pageSize : 20,
      });
      return NextResponse.json({ data });
    }

    if (resource === "menu-visibility") {
      return NextResponse.json({ data: await service.getMenuVisibilityConfig() });
    }

    if (resource === "notifications") {
      const limitRaw = sp.get("limit");
      const limit = limitRaw ? Number(limitRaw) : 50;
      const data = await service.listNotifications(actor, {
        unread_only: sp.get("unread_only") === "true",
        limit: Number.isFinite(limit) ? limit : 50,
      });
      return NextResponse.json({ data });
    }

    if (resource === "products" && id === "export.csv") {
      const format = sp.get("format")?.toLowerCase() === "xlsx" ? "xlsx" : "csv";
      const csv = await service.exportProductsCsv(actor, {
        q: sp.get("q") ?? undefined,
        item_type: sp.get("item_type") ?? undefined,
        format,
      });
      return new NextResponse(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="ton_kho_kho_xuong_binh_an.csv"',
          "cache-control": "no-store",
        },
      });
    }

    if (resource === "products") {
      if (id) {
        const prod = await service.getProductById(actor, id);
        return NextResponse.json({ data: toProductMasterDto(prod) });
      }
      const data = await service.listProducts(actor, {
        q: sp.get("q") ?? undefined,
        item_type: sp.get("item_type") ?? undefined,
        include_archived: sp.get("include_archived") === "true",
      });
      return NextResponse.json({ data: data.map((p) => toProductMasterDto(p)) });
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

    if (resource === "orders" && id === "export.csv") {
      const format = sp.get("format")?.toLowerCase() === "xlsx" ? "xlsx" : "csv";
      const csv = await service.exportOrdersCsv(actor, {
        q: sp.get("q") ?? undefined,
        order_status: sp.get("order_status") ?? undefined,
        fulfillment_status: sp.get("fulfillment_status") ?? undefined,
        payment_status: sp.get("payment_status") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
        format,
      });
      return new NextResponse(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="don_hang_kho_xuong_binh_an.csv"',
          "cache-control": "no-store",
        },
      });
    }

    if (resource === "orders") {
      if (id && sub === "provisional-slip") {
        return NextResponse.json({ data: await service.getProvisionalSlip(actor, id) });
      }
      if (id) {
        return NextResponse.json({ data: await service.getOrderById(actor, id) });
      }
      const limitRaw = sp.get("limit");
      const offsetRaw = sp.get("offset");
      const data = await service.listOrders(actor, {
        q: sp.get("q") ?? undefined,
        order_status: sp.get("order_status") ?? undefined,
        fulfillment_status: sp.get("fulfillment_status") ?? undefined,
        payment_status: sp.get("payment_status") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
        limit: limitRaw ? Number(limitRaw) : undefined,
        offset: offsetRaw ? Number(offsetRaw) : undefined,
      });
      return NextResponse.json({ data });
    }

    if (resource === "inbound" && id === "export.csv") {
      const format = sp.get("format")?.toLowerCase() === "xlsx" ? "xlsx" : "csv";
      const csv = await service.exportInboundCsv(actor, {
        q: sp.get("q") ?? undefined,
        status: sp.get("status") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
        format,
      });
      return new NextResponse(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="phieu_nhap_kho_xuong_binh_an.csv"',
          "cache-control": "no-store",
        },
      });
    }

    if (resource === "inbound") {
      if (id) {
        return NextResponse.json({ data: await service.getInboundReceiptById(actor, id) });
      }
      const limitRaw = sp.get("limit");
      const offsetRaw = sp.get("offset");
      const data = await service.listInboundReceipts(actor, {
        q: sp.get("q") ?? undefined,
        status: sp.get("status") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
        limit: limitRaw ? Number(limitRaw) : undefined,
        offset: offsetRaw ? Number(offsetRaw) : undefined,
        include_items: sp.get("include_items") === "true",
      });
      return NextResponse.json({ data });
    }

    if (resource === "outbound" && id === "export.csv") {
      const format = sp.get("format")?.toLowerCase() === "xlsx" ? "xlsx" : "csv";
      const csv = await service.exportOutboundCsv(actor, {
        q: sp.get("q") ?? undefined,
        reason: sp.get("reason") ?? undefined,
        status: sp.get("status") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
        format,
      });
      return new NextResponse(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="phieu_xuat_kho_xuong_binh_an.csv"',
          "cache-control": "no-store",
        },
      });
    }

    if (resource === "outbound") {
      if (id) {
        return NextResponse.json({ data: await service.getOutboundSlipById(actor, id) });
      }
      const limitRaw = sp.get("limit");
      const offsetRaw = sp.get("offset");
      const data = await service.listOutboundSlips(actor, {
        q: sp.get("q") ?? undefined,
        reason: sp.get("reason") ?? undefined,
        status: sp.get("status") ?? undefined,
        from: sp.get("from") ?? undefined,
        to: sp.get("to") ?? undefined,
        limit: limitRaw ? Number(limitRaw) : undefined,
        offset: offsetRaw ? Number(offsetRaw) : undefined,
        include_items: sp.get("include_items") === "true",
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
    const actor = await resolveBusinessActor(req, service);
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    await auditSysAdminBusinessRequest(actor, service, "POST", path, {
      new_values: Object.keys(body).length > 0 ? { payload: body } : null,
    });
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

    if (resource === "notifications" && id === "read-all") {
      return NextResponse.json({ data: await service.markAllNotificationsRead(actor) });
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
      const created = await service.createProduct(actor, parsed.data);
      return NextResponse.json({ data: toProductMasterDto(created) }, { status: 201 });
    }

    if (resource === "orders" && id && sub === "confirm") {
      const parsed = ConfirmOrderSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Tham số xác nhận đơn không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.confirmOrder(id, actor, parsed.data) });
    }

    if (resource === "orders" && id && sub === "cancel") {
      const parsed = CancelOrderSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Tham số hủy đơn không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.cancelOrder(id, actor, parsed.data) });
    }

    if (resource === "orders" && id && sub === "clone") {
      return NextResponse.json({ data: await service.cloneOrder(actor, id) }, { status: 201 });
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
    const actor = await resolveBusinessActor(req, service);
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    await auditSysAdminBusinessRequest(actor, service, "PATCH", path, {
      new_values: Object.keys(body).length > 0 ? { payload: body } : null,
    });
    const [resource, id, sub] = path;

    if (resource === "notifications" && id && sub === "read") {
      return NextResponse.json({ data: await service.markNotificationRead(actor, id) });
    }

    if (resource === "menu-visibility") {
      const parsed = UpdateMenuVisibilitySchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Cấu hình menu không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.updateMenuVisibilityConfig(actor, parsed.data) });
    }

    if (resource === "products" && id) {
      const parsed = UpdateProductSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Invalid update" } },
          { status: 400 },
        );
      }
      const updated = await service.updateProduct(actor, id, parsed.data);
      return NextResponse.json({ data: toProductMasterDto(updated) });
    }

    if (resource === "orders" && id) {
      const parsed = UpdateOrderSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu cập nhật đơn hàng không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.updateOrder(actor, id, parsed.data) });
    }

    if (resource === "inbound" && id) {
      const parsed = UpdateInboundReceiptSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu cập nhật phiếu nhập không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.updateInboundReceipt(actor, id, parsed.data) });
    }

    if (resource === "outbound" && id) {
      const parsed = UpdateOutboundSlipSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Dữ liệu cập nhật phiếu xuất không hợp lệ." } },
          { status: 400 },
        );
      }
      return NextResponse.json({ data: await service.updateOutboundSlip(actor, id, parsed.data) });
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
    const actor = await resolveBusinessActor(req, service);
    await auditSysAdminBusinessRequest(actor, service, "DELETE", path);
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
