import { z } from "zod";

export const RoleKeySchema = z
  .string()
  .trim()
  .min(2, "Mã vai trò tối thiểu 2 ký tự.")
  .max(50, "Mã vai trò tối đa 50 ký tự.")
  .transform((v) => v.toUpperCase())
  .refine((v) => /^[A-Z][A-Z0-9_]{1,49}$/.test(v), {
    message: "Mã vai trò chỉ gồm chữ in hoa, số và dấu gạch dưới (bắt đầu bằng chữ cái).",
  })
  .refine((v) => v.toLowerCase() !== "sysadmin", {
    message: "Không được đặt mã vai trò nghiệp vụ là SYSADMIN.",
  });

export const PermissionCodeSchema = z.enum([
  "orders.view",
  "orders.create",
  "orders.cancel_approve",
  "orders.refund",
  "orders.slip_export",
  "orders.data_export",
  "products.view",
  "products.create",
  "products.delete_unused",
  "products.manage_approve",
  "inbound.view",
  "inbound.create",
  "inbound.confirm",
  "inbound.cancel_approve",
  "inbound.slip_export",
  "inbound.data_export",
  "outbound.view",
  "outbound.create",
  "outbound.confirm",
  "outbound.cancel_approve",
  "outbound.slip_export",
  "outbound.data_export",
  "nxt.view_qty",
  "nxt.view_cost",
  "nxt.data_export",
  "users.manage",
]);

export const CreateRoleSchema = z.object({
  role_code: RoleKeySchema,
  display_name_vi: z.string().trim().min(2, "Vui lòng nhập tên hiển thị vai trò.").max(100),
  display_name_en: z.string().trim().max(100).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  permissions: z.array(PermissionCodeSchema).default([]),
});

export const UpdateRoleSchema = z.object({
  display_name_vi: z.string().trim().min(2).max(100).optional(),
  display_name_en: z.string().trim().max(100).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  permissions: z.array(PermissionCodeSchema).optional(),
});

export const ItemTypeSchema = z.enum(["FABRIC", "ACCESSORY", "SERVICE"]);

export const CreateProductSchema = z.object({
  sku_code: z.string().trim().min(1).max(64),
  width_cm: z.number().positive().nullable().optional(),
  raw_spec_label: z.string().trim().max(150).nullable().optional(),
  name: z.string().trim().min(1).max(200),
  item_type: ItemTypeSchema.default("FABRIC"),
  category: z.string().trim().max(100).optional().default("Vải rèm"),
  color_code: z.string().trim().max(32).nullable().optional(),
  color_name: z.string().trim().max(64).optional().default("Tiêu chuẩn"),
  color_hex: z.string().trim().max(16).optional().default("#64748b"),
  composition: z.string().trim().max(120).nullable().optional(),
  description: z.string().trim().max(2000).optional().default(""),
  pack_spec: z.string().trim().min(1).max(100).default("Cây 50m"),
  unit: z.string().trim().min(1).max(20).default("m"),
  conversion_factor: z.number().positive().optional().default(1),
  location_code: z.string().trim().max(64).nullable().optional(),
  min_stock_qty: z.number().min(0).optional().default(0),
  default_cost: z.number().min(0).default(0),
  sale_price: z.number().min(0).optional().default(0),
  on_hand_qty: z.number().min(0).optional().default(0),
  unit_conversions: z
    .array(
      z.object({
        from_unit: z.string().trim().min(1).max(20),
        to_unit: z.string().trim().min(1).max(20),
        factor: z.number().positive(),
      }),
    )
    .optional()
    .default([]),
  attributes: z.record(z.unknown()).optional().default({}),
  supports_odd_lot_disposal: z.boolean().optional(),
});

export const UpdateProductSchema = CreateProductSchema.partial().extend({
  status: z.enum(["ACTIVE", "ARCHIVED"]).optional(),
  expected_version: z.number().int().positive().optional(),
  expected_updated_at: z.string().optional(),
});

export const OrderItemInputSchema = z.object({
  product_id: z.string().trim().min(1).optional(),
  sku_code: z.string().trim().min(1).max(64).optional(),
  pack_spec: z.string().trim().min(1).max(100).optional(),
  unit: z.string().trim().min(1).max(20).optional(),
  sets_qty: z.number().int().min(0).optional().default(0),
  qty: z.number().positive(),
  unit_price: z.number().min(0).optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

export const CreateOrderSchema = z.object({
  order_no: z.string().trim().min(1).max(50).optional(),
  order_date: z.string().trim().optional(),
  customer_name: z.string().trim().min(1).max(150),
  customer_phone: z.string().trim().min(1).max(32),
  customer_email: z.string().trim().max(150).nullable().optional(),
  delivery_address: z.string().trim().max(500).optional().default(""),
  pickup_address: z
    .string()
    .trim()
    .max(500)
    .optional()
    .default("199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM"),
  salesperson_name: z.string().trim().max(150).optional().default("NGUYỄN NGỌC ANH TUẤN"),
  bank_account_info: z
    .string()
    .trim()
    .max(255)
    .optional()
    .default("5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng"),
  payment_method: z.enum(["BANK_TRANSFER", "CASH", "COD"]).optional().default("BANK_TRANSFER"),
  discount_pct: z.number().min(0).max(100).optional().default(0),
  vat_pct: z.number().min(0).max(100).optional().default(0),
  shipping_fee: z.number().min(0).optional().default(0),
  items: z.array(OrderItemInputSchema).min(1),
});

export const ConfirmOrderSchema = z.object({
  allow_overdraft: z.boolean().optional().default(false),
  override_reason: z.string().trim().max(500).nullable().optional(),
});

export const CancelOrderSchema = z.object({
  reason: z.string().trim().max(500).nullable().optional(),
});

export const UpdateOrderSchema = z.object({
  customer_name: z.string().trim().min(1).max(150).optional(),
  customer_phone: z.string().trim().min(1).max(32).optional(),
  customer_email: z.string().trim().max(150).nullable().optional(),
  delivery_address: z.string().trim().max(500).optional(),
  salesperson_name: z.string().trim().max(150).optional(),
  bank_account_info: z.string().trim().max(255).optional(),
  payment_method: z.enum(["BANK_TRANSFER", "CASH", "COD"]).optional(),
  discount_pct: z.number().min(0).max(100).optional(),
  vat_pct: z.number().min(0).max(100).optional(),
  shipping_fee: z.number().min(0).optional(),
  order_status: z
    .enum(["DRAFT", "NEW", "CONFIRMED", "PROCESSING", "SHIPPING", "CANCEL_REQUESTED", "CANCELLED", "COMPLETED"])
    .optional(),
  fulfillment_status: z
    .enum([
      "NOT_SHIPPED",
      "UNFULFILLED",
      "PICKING",
      "DISPATCHED",
      "SHIPPING",
      "DELIVERED",
      "RETURN_PENDING",
      "RETURNED",
      "RETURNED_TO_STOCK",
    ])
    .optional(),
  payment_status: z.enum(["UNPAID", "PARTIAL", "PAID", "REFUND_PENDING", "REFUNDED"]).optional(),
  cancel_reason: z.string().trim().max(500).nullable().optional(),
  items: z.array(OrderItemInputSchema).min(1).optional(),
});

export const ExecuteRefundSchema = z.object({
  amount: z.number().positive(),
  method: z.enum(["BANK_TRANSFER", "CASH"]).default("BANK_TRANSFER"),
  transaction_ref: z.string().trim().max(100).nullable().optional(),
  proof_url: z.string().trim().max(1000).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

export const CreateInboundSchema = z.object({
  document_no: z.string().trim().min(1).max(50).optional(),
  doc_date: z.string().trim().optional(),
  supplier_code: z.string().trim().max(32).nullable().optional(),
  supplier_name: z.string().trim().max(150).nullable().optional(),
  external_doc_no: z.string().trim().max(100).nullable().optional(),
  is_leftover_return: z.boolean().optional().default(false),
  note: z.string().trim().max(1000).nullable().optional(),
  items: z
    .array(
      z.object({
        product_id: z.string().trim().min(1).optional(),
        sku_code: z.string().trim().min(1).max(64).optional(),
        qty: z.number().positive(),
        unit_cost: z.number().min(0).nullable().optional(),
        condition: z.enum(["GOOD", "DAMAGED"]).optional().default("GOOD"),
        rolls: z
          .array(
            z.object({
              roll_code: z.string().trim().min(1),
              length_m: z.number().positive(),
            }),
          )
          .optional(),
        note: z.string().trim().max(255).nullable().optional(),
      }),
    )
    .min(1),
});

export const CreateOutboundSchema = z.object({
  document_no: z.string().trim().min(1).max(50).optional(),
  doc_date: z.string().trim().optional(),
  outbound_reason: z
    .enum(["SALE", "SAMPLE", "RETURN_SUPPLIER", "DISPOSAL", "PRODUCTION"])
    .default("SALE"),
  is_disposal: z.boolean().optional(),
  ref_order_code: z.string().trim().max(50).nullable().optional(),
  receiver_name: z.string().trim().min(1).max(150),
  pickup_address: z
    .string()
    .trim()
    .max(500)
    .optional()
    .default("Kho Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM"),
  note: z.string().trim().max(1000).nullable().optional(),
  items: z
    .array(
      z.object({
        product_id: z.string().trim().min(1).optional(),
        sku_code: z.string().trim().min(1).max(64).optional(),
        qty: z.number().positive(),
        note: z.string().trim().max(255).nullable().optional(),
      }),
    )
    .min(1),
});

export const DisposalHoldReasonSchema = z.enum([
  "SHORT_END_LT_1M",
  "ODD_CUT_1_3M",
  "DEFECT",
  "OTHER",
]);

export const DisposalHoldInputSchema = z.object({
  product_id: z.string().trim().min(1),
  qty: z.number().positive(),
  label_code: z.string().trim().max(64).nullable().optional(),
  reason: DisposalHoldReasonSchema.default("SHORT_END_LT_1M"),
  photo_url: z.string().trim().max(1000).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

export const ConfirmOutboundSchema = z.object({
  allow_overdraft: z.boolean().optional().default(false),
  override_reason: z.string().trim().max(500).nullable().optional(),
  disposal_holds: z.array(DisposalHoldInputSchema).optional().default([]),
});

export const BatchDisposalHoldSchema = z.object({
  hold_ids: z.array(z.string().trim().min(1)).min(1),
  receiver_name: z.string().trim().min(1).max(150).optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

export const CreateUserSchema = z.object({
  full_name: z.string().trim().min(1).max(150),
  account_identifier: z.string().trim().min(1).max(150),
  email: z.string().trim().email().max(255).nullable().optional(),
  role: RoleKeySchema,
  default_warehouse_id: z.string().trim().min(1).nullable().optional(),
});

export const OAuthSyncSchema = z.object({
  auth_user_id: z.string().uuid(),
  email: z.string().trim().email().max(255),
  full_name: z.string().trim().max(150).optional().default(""),
  avatar_url: z.string().trim().max(1000).nullable().optional(),
});

export const ApproveUserSchema = z.object({
  role: RoleKeySchema,
  warehouse_id: z.string().trim().min(1),
  note: z.string().trim().max(500).nullable().optional(),
});

export const RejectUserSchema = z.object({
  reason: z.string().trim().max(500).nullable().optional(),
});

export const CreateOddLotDisposalSchema = z.object({
  product_id: z.string().trim().min(1),
  qty: z.number().positive().lt(1).optional(),
  receiver_name: z.string().trim().min(1).max(150).optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

export const RunEodJobSchema = z.object({
  target_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const CreateRetroactiveRequestSchema = z.object({
  entity_type: z.enum(["INBOUND", "OUTBOUND", "ORDER"]),
  entity_id: z.string().trim().min(1),
  action_type: z.enum(["EDIT", "CANCEL"]),
  new_values: z.record(z.unknown()).optional().default({}),
  reason: z.string().trim().min(3, "Vui lòng nhập lý do sửa/hủy hồi tố (>= 3 ký tự).").max(1000),
  approver_email: z.string().trim().email().max(255).optional(),
});

export const ReviewRetroactiveRequestSchema = z.object({
  decision: z.enum(["APPROVE", "REJECT"]),
  token: z.string().trim().min(1).max(256).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

export const UpdateSysConfigSchema = z.object({
  sellable_rounding_mode: z.enum(["FLOOR_METER", "EXACT"]).optional(),
  loss_threshold_pct: z.union([z.number(), z.string()]).optional(),
  retroactive_edit_max_months: z.union([z.number(), z.string()]).optional(),
  eod_job_window_start: z.string().trim().max(10).optional(),
  eod_job_window_end: z.string().trim().max(10).optional(),
  eod_job_timezone: z.string().trim().max(64).optional(),
  eod_job_cron: z.string().trim().max(64).optional(),
  demo_tools_locked: z.union([z.boolean(), z.string()]).optional(),
  export_max_days: z.union([z.number(), z.string()]).optional(),
  export_max_rows_csv: z.union([z.number(), z.string()]).optional(),
  export_max_rows_xlsx: z.union([z.number(), z.string()]).optional(),
  reason: z.string().trim().max(500).nullable().optional(),
});

export const SeedDemoDataSchema = z.object({
  reason: z.string().trim().max(500).nullable().optional(),
});

export const CleanupDemoDataSchema = z.object({
  confirm_code: z.string().trim().min(1, "Vui lòng nhập mã xác nhận XOA-DEMO.").max(64),
  reason: z.string().trim().max(500).nullable().optional(),
});

export const UpdateDemoLockSchema = z.object({
  locked: z.boolean(),
  reason: z.string().trim().max(500).nullable().optional(),
});

export const UpdateUserWarehouseSchema = z.object({
  warehouse_id: z.string().trim().min(1, "Vui lòng chọn kho mặc định."),
});

export const RevokeUserSessionSchema = z.object({
  reason: z.string().trim().max(500).nullable().optional(),
});

export const UpdateInboundReceiptSchema = z.object({
  doc_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  note: z.string().trim().max(1000).nullable().optional(),
  supplier_name: z.string().trim().max(200).nullable().optional(),
  qty: z.number().positive().optional(),
  unit_cost: z.number().min(0).optional(),
});

export const UpdateOutboundSlipSchema = z.object({
  doc_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  receiver_name: z.string().trim().min(1).max(150).optional(),
  ref_order_code: z.string().trim().max(64).nullable().optional(),
  note: z.string().trim().max(1000).nullable().optional(),
  qty: z.number().positive().optional(),
});

export const MenuKeySchema = z.enum([
  "nxt",
  "available_stock",
  "orders",
  "products",
  "inbound",
  "outbound",
  "disposal",
  "notifications",
  "eod",
  "users",
]);

export const NotificationEventTypeSchema = z.enum([
  "USER_PENDING_APPROVAL",
  "USER_APPROVED",
  "ORDER_CREATED",
  "ORDER_CONFIRMED",
  "GRN_CREATED",
  "GIN_CREATED",
  "DISPOSAL_REQUESTED",
  "RETROACTIVE_APPROVAL_REQUESTED",
]);

export const UpdateNotificationRulesSchema = z.object({
  matrix: z
    .record(NotificationEventTypeSchema, z.array(RoleKeySchema))
    .refine((obj) => Object.keys(obj).length > 0, {
      message: "Vui lòng cung cấp ma trận cấu hình thông báo.",
    }),
  reason: z.string().trim().max(500).nullable().optional(),
});

export const UpdateMenuVisibilitySchema = z.object({
  updates: z.record(MenuKeySchema, z.boolean()).refine((obj) => Object.keys(obj).length > 0, {
    message: "Vui lòng chọn ít nhất một mục menu để cập nhật.",
  }),
  reason: z.string().trim().max(500).nullable().optional(),
});

export const SysAdminLoginSchema = z.object({
  username: z.string().trim().min(1, "Vui lòng nhập tên đăng nhập.").max(64),
  password: z.string().min(1, "Vui lòng nhập mật khẩu.").max(256),
});

export const ChangeSysAdminPasswordSchema = z
  .object({
    current_password: z.string().min(1, "Vui lòng nhập mật khẩu hiện tại.").max(256),
    new_password: z.string().min(8, "Mật khẩu mới phải có tối thiểu 8 ký tự.").max(256),
    confirm_password: z.string().min(1, "Vui lòng xác nhận mật khẩu mới.").max(256),
  })
  .refine((d) => d.new_password === d.confirm_password, {
    message: "Xác nhận mật khẩu mới không khớp.",
    path: ["confirm_password"],
  })
  .refine((d) => d.new_password !== d.current_password, {
    message: "Mật khẩu mới phải khác mật khẩu hiện tại.",
    path: ["new_password"],
  });
