import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createErrorEnvelope } from "@connector-platform/contracts";
import type { Pool } from "@connector-platform/database";
import {
  ApproveUserSchema,
  BatchDisposalHoldSchema,
  BINH_AN_TENANT_ID,
  BinhAnInventoryService,
  ConfirmOutboundSchema,
  CreateInboundSchema,
  CreateOddLotDisposalSchema,
  CreateOrderSchema,
  CreateOutboundSchema,
  CreateProductSchema,
  CreateRetroactiveRequestSchema,
  CreateRoleSchema,
  CreateUserSchema,
  ExecuteRefundSchema,
  InventoryError,
  OAuthSyncSchema,
  PgBinhAnInventoryService,
  RejectUserSchema,
  RevokeUserSessionSchema,
  ReviewRetroactiveRequestSchema,
  RoleKeySchema,
  RunEodJobSchema,
  UpdateProductSchema,
  UpdateRoleSchema,
  UpdateSysConfigSchema,
  UpdateUserWarehouseSchema,
  type ActorContext,
  type PermissionCode,
  type RoleKey,
} from "@connector-platform/inventory";
import { generateCorrelationId } from "@connector-platform/observability";

export interface InventoryRoutesOptions {
  pool?: Pool;
  enforceAppRole?: boolean;
  service?: BinhAnInventoryService;
}

function parseActor(request: FastifyRequest): ActorContext {
  const rawRole = String(request.headers["x-inventory-role"] ?? "OWNER").toUpperCase();
  const parsedRole = RoleKeySchema.safeParse(rawRole);
  const role: RoleKey = parsedRole.success ? parsedRole.data : "SALES";
  const userId = String(request.headers["x-inventory-user-id"] ?? "u-01");
  const rawSessionVer = request.headers["x-inventory-session-version"];
  const sessionVersion =
    typeof rawSessionVer === "string" && rawSessionVer.trim() !== ""
      ? Number(rawSessionVer)
      : undefined;

  return {
    userId,
    role,
    sessionVersion: Number.isFinite(sessionVersion) ? sessionVersion : undefined,
    ipAddress: request.ip,
  };
}

function handleInventoryError(error: unknown, reply: FastifyReply) {
  const correlationId = generateCorrelationId("inv");
  if (error instanceof InventoryError) {
    return reply
      .code(error.statusCode)
      .send(createErrorEnvelope(error.code, error.message, correlationId));
  }
  const msg = error instanceof Error ? error.message : "Inventory request failed.";
  return reply.code(500).send(createErrorEnvelope("INVENTORY_ERROR", msg, correlationId));
}

export function registerInventoryRoutes(
  fastify: FastifyInstance,
  options: InventoryRoutesOptions = {},
): void {
  const fallbackService = options.service ?? new BinhAnInventoryService({ seed: true });
  const pgServices = new Map<string, PgBinhAnInventoryService>();

  const getService = (
    request: FastifyRequest,
  ): PgBinhAnInventoryService | BinhAnInventoryService => {
    if (!options.pool) {
      return fallbackService;
    }
    const tenantId = request.tenantAuth?.tenantId ?? BINH_AN_TENANT_ID;
    const rawWarehouse = request.headers["x-inventory-warehouse-id"];
    const warehouseId = typeof rawWarehouse === "string" && rawWarehouse.trim() ? rawWarehouse.trim() : undefined;
    const key = `${tenantId}:${warehouseId ?? "*"}`;
    let svc = pgServices.get(key);
    if (!svc) {
      svc = new PgBinhAnInventoryService({
        pool: options.pool,
        tenantId,
        warehouseId,
        enforceAppRole: options.enforceAppRole ?? true,
      });
      pgServices.set(key, svc);
    }
    return svc;
  };

  // 1. Products & Storage Locations
  fastify.get("/v1/inventory/locations", async (request, reply) => {
    try {
      return reply.code(200).send({ data: await getService(request).listLocations(parseActor(request)) });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/products", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const data = await getService(request).listProducts(parseActor(request), {
        q: q.q,
        item_type: q.item_type,
        include_archived: q.include_archived === "true",
      });
      return reply.code(200).send({ data });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/products/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return reply.code(200).send({ data: await getService(request).getProductById(parseActor(request), id) });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/products", async (request, reply) => {
    const parsed = CreateProductSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Dữ liệu sản phẩm không hợp lệ.",
          generateCorrelationId("inv"),
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }
    try {
      const created = await getService(request).createProduct(parseActor(request), parsed.data);
      return reply.code(201).send({ data: created });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.patch("/v1/inventory/products/:id", async (request, reply) => {
    const parsed = UpdateProductSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Dữ liệu cập nhật sản phẩm không hợp lệ.",
          generateCorrelationId("inv"),
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }
    try {
      const { id } = request.params as { id: string };
      const updated = await getService(request).updateProduct(parseActor(request), id, parsed.data);
      return reply.code(200).send({ data: updated });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.delete("/v1/inventory/products/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const res = await getService(request).deleteProductGuard(parseActor(request), id);
      return reply.code(200).send({ data: res });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/products/:id/archive", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body as { reason?: string } | undefined) ?? {};
      const res = await getService(request).archiveProduct(parseActor(request), id, body.reason);
      return reply.code(200).send({ data: res });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  // 2. Orders, Snapshots, Provisional Slip & Refund
  fastify.get("/v1/inventory/orders", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const data = await getService(request).listOrders(parseActor(request), {
        q: q.q,
        order_status: q.order_status,
        fulfillment_status: q.fulfillment_status,
        payment_status: q.payment_status,
        from: q.from,
        to: q.to,
      });
      return reply.code(200).send({ data });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/orders/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return reply.code(200).send({ data: await getService(request).getOrderById(parseActor(request), id) });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/orders", async (request, reply) => {
    const parsed = CreateOrderSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Dữ liệu đơn hàng không hợp lệ.",
          generateCorrelationId("inv"),
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }
    try {
      const created = await getService(request).createOrderSnapshot(parseActor(request), parsed.data);
      return reply.code(201).send({ data: created });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.patch("/v1/inventory/orders/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body as Record<string, unknown>) ?? {};
      const updated = await getService(request).updateOrder(parseActor(request), id, body);
      return reply.code(200).send({ data: updated });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.delete("/v1/inventory/orders/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return reply.code(200).send({ data: await getService(request).deleteOrder(parseActor(request), id) });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/orders/:id/provisional-slip", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return reply.code(200).send({ data: await getService(request).getProvisionalSlip(parseActor(request), id) });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/orders/:id/refund", async (request, reply) => {
    const parsed = ExecuteRefundSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Dữ liệu hoàn tiền không hợp lệ.",
          generateCorrelationId("inv"),
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }
    try {
      const { id } = request.params as { id: string };
      const res = await getService(request).executeRefund(parseActor(request), id, parsed.data);
      return reply.code(200).send({ data: res });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  // 3. Inbound Receipts
  fastify.get("/v1/inventory/inbound", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const data = await getService(request).listInboundReceipts(parseActor(request), {
        q: q.q,
        status: q.status,
        from: q.from,
        to: q.to,
      });
      return reply.code(200).send({ data });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/inbound", async (request, reply) => {
    const parsed = CreateInboundSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Dữ liệu phiếu nhập không hợp lệ.",
          generateCorrelationId("inv"),
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }
    try {
      const created = await getService(request).createInboundReceipt(parseActor(request), parsed.data);
      return reply.code(201).send({ data: created });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.patch("/v1/inventory/inbound/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body as Record<string, unknown>) ?? {};
      const updated = await getService(request).updateInboundReceipt(parseActor(request), id, body);
      return reply.code(200).send({ data: updated });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.delete("/v1/inventory/inbound/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return reply.code(200).send({ data: await getService(request).deleteInboundReceipt(parseActor(request), id) });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/inbound/:id/confirm", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const res = await getService(request).confirmInboundReceipt(id, parseActor(request));
      return reply.code(200).send({ data: res });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/inbound/:id/retroactive-edit", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body as { effective_date?: string; reason?: string } | undefined) ?? {};
      const effectiveDate = body.effective_date || new Date().toISOString().slice(0, 10);
      const res = await getService(request).recalculateFromRetroactiveEdit(effectiveDate, parseActor(request), {
        documentId: id,
        reason: body.reason,
      });
      return reply.code(202).send({ data: res });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  // 4. Outbound Slips
  fastify.get("/v1/inventory/outbound", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const data = await getService(request).listOutboundSlips(parseActor(request), {
        q: q.q,
        reason: q.reason,
        status: q.status,
        from: q.from,
        to: q.to,
      });
      return reply.code(200).send({ data });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/outbound", async (request, reply) => {
    const parsed = CreateOutboundSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Dữ liệu phiếu xuất không hợp lệ.",
          generateCorrelationId("inv"),
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }
    try {
      const created = await getService(request).createOutboundSlip(parseActor(request), parsed.data);
      return reply.code(201).send({ data: created });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/outbound/:id/confirm", async (request, reply) => {
    const parsed = ConfirmOutboundSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Tham số xác nhận phiếu xuất không hợp lệ.", generateCorrelationId("inv")),
      );
    }
    try {
      const { id } = request.params as { id: string };
      const res = await getService(request).confirmOutboundSlip(id, parseActor(request), parsed.data);
      return reply.code(200).send({ data: res });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.delete("/v1/inventory/outbound/:id", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return reply.code(200).send({ data: await getService(request).deleteOutboundSlip(parseActor(request), id) });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  // 4B. FLOOR_METER Odd-Lot (< 1m) Disposal Suggestions & 2-Step Disposal Creation
  fastify.get("/v1/inventory/disposals/odd-lots", async (request, reply) => {
    try {
      const data = await getService(request).getOddLotDisposalOverview(parseActor(request));
      return reply.code(200).send({ data });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/disposals/odd-lots", async (request, reply) => {
    const parsed = CreateOddLotDisposalSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Dữ liệu đề xuất xuất hủy vải lẻ (< 1m) không hợp lệ.",
          generateCorrelationId("inv"),
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }
    try {
      const created = await getService(request).createOddLotDisposalSlip(parseActor(request), parsed.data);
      return reply.code(201).send({ data: created });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  // 4C. Khu chờ hủy (DISPOSAL_HOLD) Report & Batch 2-Step Disposal Slip
  fastify.get("/v1/inventory/disposals/holds", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const data = await getService(request).getDisposalHoldReport(parseActor(request), {
        from: q.from,
        to: q.to,
        status: q.status,
      });
      return reply.code(200).send({ data });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/disposals/holds/batch-slip", async (request, reply) => {
    const parsed = BatchDisposalHoldSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          "Vui lòng chọn ít nhất 1 khúc chờ hủy để gộp duyệt xuất hủy.",
          generateCorrelationId("inv"),
          parsed.error.issues.map((i) => ({ field: i.path.join("."), issue: i.message })),
        ),
      );
    }
    try {
      const created = await getService(request).createBatchDisposalSlipFromHolds(parseActor(request), parsed.data);
      return reply.code(201).send({ data: created });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/products/export.csv", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const csv = await getService(request).exportProductsCsv(parseActor(request), {
        q: q.q,
        item_type: q.item_type,
      });
      return reply
        .code(200)
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", 'attachment; filename="ton_kho_kho_xuong_binh_an.csv"')
        .send(csv);
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  // 5. NXT 13-Column Report, CSV Export & Availability
  fastify.get("/v1/inventory/nxt", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const data = await getService(request).getNxtReport(parseActor(request), {
        sku_q: q.sku_q,
        order_q: q.order_q,
        from: q.from,
        to: q.to,
      });
      return reply.code(200).send({ data });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/nxt/export.csv", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const csv = await getService(request).exportNxtCsv(parseActor(request), {
        sku_q: q.sku_q,
        order_q: q.order_q,
        from: q.from,
        to: q.to,
      });
      return reply
        .code(200)
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", 'attachment; filename="nhap_xuat_ton_binh_an.csv"')
        .send(csv);
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/availability", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      if (!q.sku) {
        return reply
          .code(400)
          .send(createErrorEnvelope("VALIDATION_ERROR", "Thiếu tham số ?sku=...", generateCorrelationId("inv")));
      }
      return reply.code(200).send(await getService(request).getAvailability(q.sku));
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  // 6. Users, OAuth Approval & RBAC
  fastify.post("/v1/inventory/auth/oauth-sync", async (request, reply) => {
    const parsed = OAuthSyncSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Thông tin OAuth Gmail không hợp lệ.", generateCorrelationId("inv")),
      );
    }
    try {
      const data = await getService(request).upsertOAuthPendingUser(parsed.data);
      return reply.code(200).send({ data });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/warehouses", async (request, reply) => {
    try {
      return reply.code(200).send({ data: await getService(request).listWarehouses(parseActor(request)) });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/users", async (request, reply) => {
    try {
      return reply.code(200).send({ data: await getService(request).getRbacMetadata(parseActor(request)) });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/users", async (request, reply) => {
    const parsed = CreateUserSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Dữ liệu nhân sự không hợp lệ.", generateCorrelationId("inv")),
      );
    }
    try {
      const created = await getService(request).createUser(parseActor(request), parsed.data);
      return reply.code(201).send({ data: created });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/users/:id/approve", async (request, reply) => {
    const parsed = ApproveUserSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Thiếu vai trò hoặc warehouse_id khi duyệt tài khoản.", generateCorrelationId("inv")),
      );
    }
    try {
      const { id } = request.params as { id: string };
      const approved = await getService(request).approveUser(parseActor(request), id, parsed.data);
      return reply.code(200).send({ data: approved });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/users/:id/reject", async (request, reply) => {
    const parsed = RejectUserSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Lý do từ chối không hợp lệ.", generateCorrelationId("inv")),
      );
    }
    try {
      const { id } = request.params as { id: string };
      const rejected = await getService(request).rejectUser(parseActor(request), id, parsed.data);
      return reply.code(200).send({ data: rejected });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.patch("/v1/inventory/users/:id/role", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body as { role?: string } | undefined) ?? {};
      const parsedRole = RoleKeySchema.safeParse(body.role);
      if (!parsedRole.success) {
        return reply.code(400).send(createErrorEnvelope("VALIDATION_ERROR", "Vai trò không hợp lệ.", generateCorrelationId("inv")));
      }
      const updated = await getService(request).updateUserRole(parseActor(request), id, parsedRole.data);
      return reply.code(200).send({ data: updated });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.patch("/v1/inventory/users/:id/status", async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = (request.body as { status?: "ACTIVE" | "SUSPENDED" | "LOCKED" } | undefined) ?? {};
      if (body.status !== "ACTIVE" && body.status !== "SUSPENDED" && body.status !== "LOCKED") {
        return reply.code(400).send(
          createErrorEnvelope("VALIDATION_ERROR", "Trạng thái phải là ACTIVE hoặc SUSPENDED.", generateCorrelationId("inv")),
        );
      }
      const updated = await getService(request).setUserStatus(parseActor(request), id, body.status);
      return reply.code(200).send({ data: updated });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.patch("/v1/inventory/users/:id/warehouse", async (request, reply) => {
    const parsed = UpdateUserWarehouseSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Vui lòng chọn kho mặc định hợp lệ.", generateCorrelationId("inv")),
      );
    }
    try {
      const { id } = request.params as { id: string };
      const updated = await getService(request).updateUserWarehouse(
        parseActor(request),
        id,
        parsed.data.warehouse_id,
      );
      return reply.code(200).send({ data: updated });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/users/:id/revoke-session", async (request, reply) => {
    const parsed = RevokeUserSessionSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Lý do thu hồi phiên không hợp lệ.", generateCorrelationId("inv")),
      );
    }
    try {
      const { id } = request.params as { id: string };
      const updated = await getService(request).revokeUserSession(
        parseActor(request),
        id,
        parsed.data.reason,
      );
      return reply.code(200).send({ data: updated });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  // 6B. SysAdmin Isolated Governance Endpoints (sys_config, read-only audit logs & job runs)
  fastify.get("/v1/inventory/sysadmin/config", async (request, reply) => {
    try {
      const svc = getService(request);
      return reply.code(200).send({
        data: await svc.listSysConfig(parseActor(request)),
        schedule: svc.getEodScheduleConfig(),
      });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.patch("/v1/inventory/sysadmin/config", async (request, reply) => {
    const parsed = UpdateSysConfigSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          parsed.error.issues[0]?.message ?? "Tham số sys_config không hợp lệ.",
          generateCorrelationId("inv"),
        ),
      );
    }
    try {
      const svc = getService(request);
      return reply.code(200).send({
        data: await svc.updateSysConfig(parseActor(request), parsed.data),
        schedule: svc.getEodScheduleConfig(),
      });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/sysadmin/audit-logs", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const limit = q.limit ? Number(q.limit) : 100;
      const data = await getService(request).listAuditLogs(parseActor(request), {
        action_type: q.action_type,
        entity_table: q.entity_table,
        q: q.q,
        limit: Number.isFinite(limit) ? limit : 100,
        redact_business_data: true,
      });
      return reply.code(200).send({ data, read_only: true });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/sysadmin/job-runs", async (request, reply) => {
    try {
      const svc = getService(request);
      return reply.code(200).send({
        data: await svc.listJobRuns(parseActor(request)),
        schedule: svc.getEodScheduleConfig(),
        read_only: true,
      });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/roles", async (request, reply) => {
    const parsed = CreateRoleSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          parsed.error.issues[0]?.message ?? "Dữ liệu vai trò mới không hợp lệ.",
          generateCorrelationId("inv"),
        ),
      );
    }
    try {
      const created = await getService(request).createRole(parseActor(request), parsed.data);
      return reply.code(201).send({ data: created });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.patch("/v1/inventory/roles/:roleKey", async (request, reply) => {
    const { roleKey } = request.params as { roleKey: string };
    const parsedRole = RoleKeySchema.safeParse(roleKey);
    const parsedBody = UpdateRoleSchema.safeParse(request.body ?? {});
    if (!parsedRole.success || !parsedBody.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Dữ liệu cập nhật vai trò không hợp lệ.", generateCorrelationId("inv")),
      );
    }
    try {
      const updated = await getService(request).updateRole(parseActor(request), parsedRole.data, parsedBody.data);
      return reply.code(200).send({ data: updated });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.delete("/v1/inventory/roles/:roleKey", async (request, reply) => {
    const { roleKey } = request.params as { roleKey: string };
    const parsedRole = RoleKeySchema.safeParse(roleKey);
    if (!parsedRole.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Mã vai trò không hợp lệ.", generateCorrelationId("inv")),
      );
    }
    try {
      const res = await getService(request).deleteRole(parseActor(request), parsedRole.data);
      return reply.code(200).send({ data: res });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.patch("/v1/inventory/roles/:roleKey/permissions", async (request, reply) => {
    try {
      const { roleKey } = request.params as { roleKey: string };
      const parsedRole = RoleKeySchema.safeParse(roleKey);
      if (!parsedRole.success) {
        return reply.code(400).send(createErrorEnvelope("VALIDATION_ERROR", "Vai trò không hợp lệ.", generateCorrelationId("inv")));
      }
      const body = (request.body as { permission_code?: PermissionCode; granted?: boolean }) ?? {};
      if (!body.permission_code || typeof body.granted !== "boolean") {
        return reply.code(400).send(createErrorEnvelope("VALIDATION_ERROR", "Thiếu permission_code hoặc granted.", generateCorrelationId("inv")));
      }
      const updated = await getService(request).toggleRolePermission(
        parseActor(request),
        parsedRole.data,
        body.permission_code,
        body.granted,
      );
      return reply.code(200).send({ data: { role: parsedRole.data, permissions: updated } });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  // 7. Cache Invalidation Events
  fastify.get("/v1/inventory/events", async (request, reply) => {
    return reply.code(200).send({ data: getService(request).cache.getRecentEvents(50) });
  });

  // 7B. EOD WAC & NXT Daily Snapshot Job (22:00-23:59 UTC+7) & <= 1-Month Retroactive Approval
  fastify.get("/v1/inventory/snapshots", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const svc = getService(request);
      const data = await svc.listDailySnapshots(parseActor(request), {
        from: q.from,
        to: q.to,
        sku_q: q.sku_q,
      });
      return reply.code(200).send({ data, schedule: svc.getEodScheduleConfig() });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/jobs/eod-runs", async (request, reply) => {
    try {
      const svc = getService(request);
      return reply.code(200).send({
        data: await svc.listJobRuns(parseActor(request)),
        schedule: svc.getEodScheduleConfig(),
      });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/jobs/eod-recalc", async (request, reply) => {
    const parsed = RunEodJobSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Tham số chạy job cuối ngày không hợp lệ.", generateCorrelationId("inv")),
      );
    }
    try {
      const res = await getService(request).runEodWacAndSnapshotJob(parseActor(request), parsed.data);
      return reply.code(200).send({ data: res });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.get("/v1/inventory/retroactive-requests", async (request, reply) => {
    try {
      const q = (request.query as Record<string, string | undefined>) ?? {};
      const data = await getService(request).listRetroactiveApprovalRequests(parseActor(request), {
        status: q.status,
      });
      return reply.code(200).send({ data });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/retroactive-requests", async (request, reply) => {
    const parsed = CreateRetroactiveRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope(
          "VALIDATION_ERROR",
          parsed.error.issues[0]?.message ?? "Dữ liệu yêu cầu sửa/hủy hồi tố không hợp lệ.",
          generateCorrelationId("inv"),
        ),
      );
    }
    try {
      const created = await getService(request).createRetroactiveApprovalRequest(parseActor(request), parsed.data);
      return reply.code(201).send({ data: created });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });

  fastify.post("/v1/inventory/retroactive-requests/:id/review", async (request, reply) => {
    const parsed = ReviewRetroactiveRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(
        createErrorEnvelope("VALIDATION_ERROR", "Tham số phê duyệt hồi tố không hợp lệ.", generateCorrelationId("inv")),
      );
    }
    try {
      const { id } = request.params as { id: string };
      const reviewed = await getService(request).reviewRetroactiveApprovalRequest(parseActor(request), id, parsed.data);
      return reply.code(200).send({ data: reviewed });
    } catch (error) {
      return handleInventoryError(error, reply);
    }
  });
}
