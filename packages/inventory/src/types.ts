export type SystemRoleKey =
  | "OWNER"
  | "ADMIN"
  | "ACCOUNTANT"
  | "WAREHOUSE_MANAGER"
  | "WAREHOUSE_STAFF"
  | "SALES";

export type RoleKey = SystemRoleKey | (string & {});

export type AuditActorType = "SYSADMIN" | "BUSINESS_USER" | "SYSTEM";

export type PermissionCode =
  | "orders.view"
  | "orders.create"
  | "orders.cancel_approve"
  | "orders.refund"
  | "orders.slip_export"
  | "orders.data_export"
  | "products.view"
  | "products.create"
  | "products.delete_unused"
  | "products.manage_approve"
  | "inbound.view"
  | "inbound.create"
  | "inbound.confirm"
  | "inbound.cancel_approve"
  | "inbound.slip_export"
  | "inbound.data_export"
  | "outbound.view"
  | "outbound.create"
  | "outbound.confirm"
  | "outbound.cancel_approve"
  | "outbound.slip_export"
  | "outbound.data_export"
  | "nxt.view_qty"
  | "nxt.view_cost"
  | "nxt.data_export"
  | "users.manage";

export type ItemType = "FABRIC" | "ACCESSORY" | "SERVICE";
export type ProductStatus = "ACTIVE" | "ARCHIVED";
export type DocStatus = "DRAFT" | "NEW" | "PENDING" | "CONFIRMED" | "CANCELLED";
export type DocType =
  | "INBOUND"
  | "OUTBOUND"
  | "RETURN_IN"
  | "DISPOSAL_REQ"
  | "DISPOSAL"
  | "ADJUSTMENT"
  | "INTERNAL_TRANSFER"
  | "STOCK_COUNT";

export type OutboundReason =
  | "SALE"
  | "SAMPLE"
  | "RETURN_SUPPLIER"
  | "DISPOSAL"
  | "PRODUCTION";

export type OrderStatus =
  | "DRAFT"
  | "NEW"
  | "CONFIRMED"
  | "PROCESSING"
  | "SHIPPING"
  | "CANCEL_REQUESTED"
  | "CANCELLED"
  | "COMPLETED";

export type FulfillmentStatus =
  | "NOT_SHIPPED"
  | "UNFULFILLED"
  | "PICKING"
  | "DISPATCHED"
  | "SHIPPING"
  | "DELIVERED"
  | "RETURN_PENDING"
  | "RETURNED"
  | "RETURNED_TO_STOCK";

export type PaymentStatus =
  | "UNPAID"
  | "PARTIAL"
  | "PAID"
  | "REFUND_PENDING"
  | "REFUNDED";

export type LocationType = "SKU_LOCATION" | "AISLE_RACK_BIN" | "DEFAULT";
export type UserStatus = "PENDING_APPROVAL" | "ACTIVE" | "REJECTED" | "SUSPENDED";
export type DisposalHoldReason = "SHORT_END_LT_1M" | "ODD_CUT_1_3M" | "DEFECT" | "OTHER";
export type DisposalHoldStatus = "PENDING_DISPOSAL" | "IN_DISPOSAL_SLIP" | "DISPOSED" | "CANCELLED";

export interface DisposalHoldInput {
  product_id: string;
  qty: number;
  label_code?: string | null;
  reason: DisposalHoldReason;
  photo_url?: string | null;
  note?: string | null;
}

export interface DisposalHoldLot {
  id: string;
  label_code: string;
  source_outbound_id: string;
  source_outbound_no: string;
  product_id: string;
  sku_code: string;
  width_cm: number | null;
  product_name: string;
  color_hex: string;
  unit: string;
  location_code: string;
  qty: number;
  reason: DisposalHoldReason;
  photo_url: string | null;
  note: string | null;
  status: DisposalHoldStatus;
  disposal_document_id: string | null;
  disposal_document_no: string | null;
  created_at: string;
  unit_cost?: number;
  hold_value?: number;
  is_demo?: boolean;
}

export interface DisposalHoldReportSummary {
  pending_hold_count: number;
  pending_hold_qty: number;
  pending_hold_value?: number;
  in_slip_count: number;
  in_slip_qty: number;
  in_slip_value?: number;
  disposed_count: number;
  disposed_qty: number;
  disposed_value?: number;
}

export interface DisposalHoldReport {
  items: DisposalHoldLot[];
  summary: DisposalHoldReportSummary;
}

export interface WarehouseSummary {
  id: string;
  code: string;
  name: string;
  is_default: boolean;
}

export interface ActorContext {
  userId: string;
  role: RoleKey;
  permissions?: ReadonlySet<PermissionCode> | readonly PermissionCode[];
  sessionVersion?: number;
  ipAddress?: string;
  isSysAdmin?: boolean;
  sysAdminUsername?: string | null;
}

export interface StorageLocation {
  location_id: string;
  warehouse_id: string;
  location_code: string;
  location_type: LocationType;
  aisle: string | null;
  rack: string | null;
  bin: string | null;
  name: string | null;
  is_active: boolean;
  is_demo?: boolean;
}

export interface UnitConversion {
  from_unit: string;
  to_unit: string;
  factor: number;
}

export interface Product {
  id: string;
  sku_code: string;
  width_cm: number | null;
  raw_spec_label: string | null;
  name: string;
  item_type: ItemType;
  category: string;
  color_code: string | null;
  color_name: string;
  color_hex: string;
  composition: string | null;
  description: string;
  pack_spec: string;
  unit: string;
  conversion_factor?: number;
  default_location_id: string | null;
  location_code: string | null;
  min_stock_qty: number;
  default_cost: number;
  avg_cost_price: number;
  sale_price: number;
  on_hand_qty: number;
  reserved_qty: number;
  damaged_qty: number;
  unit_conversions: UnitConversion[];
  attributes: Record<string, unknown>;
  supports_odd_lot_disposal: boolean;
  status: ProductStatus;
  version: number;
  updated_at: string;
  is_demo?: boolean;
}

export type PublicProduct = Omit<Product, "default_cost" | "avg_cost_price"> & {
  default_cost?: number;
  avg_cost_price?: number;
  sellable_qty?: number;
  odd_lot_qty?: number;
  tx_count?: number;
};

/**
 * FR-PROD Master Data DTO for Products endpoints/UI:
 * intentionally omits `raw_spec_label` (Tem gốc), `location_code`, and `default_location_id` (Vị trí kho).
 */
export type ProductMasterDto = Omit<
  PublicProduct,
  "raw_spec_label" | "location_code" | "default_location_id"
>;

export type AvailableStockStatusFilter =
  | "ALL"
  | "IN_STOCK"
  | "LOW_STOCK"
  | "OUT_OF_STOCK"
  | "RESERVED";

export interface AvailableStockFilter {
  q?: string;
  item_type?: string;
  location_code?: string;
  stock_status?: AvailableStockStatusFilter;
  page?: number;
  page_size?: number;
}

export interface AvailableStockRow {
  product_id: string;
  sku_code: string;
  width_cm: number | null;
  raw_spec_label: string | null;
  location_code: string | null;
  name: string;
  color_hex: string;
  item_type: ItemType;
  pack_spec: string;
  unit: string;
  on_hand_qty: number;
  reserved_qty: number;
  available_qty: number;
  min_stock_qty: number;
  default_cost?: number;
}

export interface AvailableStockTotals {
  on_hand_qty: number;
  reserved_qty: number;
  available_qty: number;
  available_value?: number;
}

export interface AvailableStockPage {
  items: AvailableStockRow[];
  total: number;
  page: number;
  page_size: number;
  total_pages: number;
  locations: string[];
  can_view_cost: boolean;
  totals: AvailableStockTotals;
}

export type MenuKey =
  | "nxt"
  | "available_stock"
  | "orders"
  | "products"
  | "inbound"
  | "outbound"
  | "disposal"
  | "notifications"
  | "eod"
  | "users";

export type NotificationEventType =
  | "USER_PENDING_APPROVAL"
  | "USER_APPROVED"
  | "ORDER_CREATED"
  | "ORDER_CONFIRMED"
  | "GRN_CREATED"
  | "GIN_CREATED"
  | "DISPOSAL_REQUESTED"
  | "RETROACTIVE_APPROVAL_REQUESTED";

export type NotificationEntityType =
  | "ORDER"
  | "INBOUND"
  | "OUTBOUND"
  | "DISPOSAL"
  | "USER"
  | "RETROACTIVE_REQUEST";

export interface NotificationRecord {
  id: string;
  recipient_user_id: string;
  event_type: NotificationEventType;
  title: string;
  body: string;
  entity_type: NotificationEntityType | null;
  entity_id: string | null;
  is_read: boolean;
  read_at: string | null;
  created_at: string;
  is_demo?: boolean;
}

export interface NotificationListPayload {
  items: NotificationRecord[];
  unread_count: number;
}

export interface NotificationEventDefinition {
  event_type: NotificationEventType;
  label_vi: string;
  label_en: string;
  description_vi: string;
  direct_recipient_only: boolean;
  default_roles: RoleKey[];
}

export type NotificationRoleMatrix = Record<NotificationEventType, RoleKey[]>;

export interface NotificationRulesPayload {
  events: NotificationEventDefinition[];
  roles: Array<{ key: RoleKey; labelVi: string; labelEn: string }>;
  matrix: NotificationRoleMatrix;
  updated_at: string | null;
  updated_by: string | null;
}

export interface UpdateNotificationRulesInput {
  matrix: Partial<Record<NotificationEventType, RoleKey[]>>;
  reason?: string | null;
}

export type MenuVisibilityMap = Record<MenuKey, boolean>;

export interface MenuVisibilityItem {
  menu_key: MenuKey;
  label_vi: string;
  label_en: string;
  is_visible: boolean;
  locked: boolean;
  updated_by: string | null;
  updated_at: string;
}

export interface MenuVisibilityUpdateInput {
  updates: Partial<Record<MenuKey, boolean>>;
  reason?: string | null;
}

export interface OddLotDisposalSuggestion {
  product_id: string;
  sku_code: string;
  width_cm: number | null;
  product_name: string;
  color_hex: string;
  pack_spec: string;
  unit: string;
  location_code: string | null;
  on_hand_qty: number;
  reserved_qty: number;
  sellable_floor_qty: number;
  odd_lot_qty: number;
  unit_cost?: number;
  estimated_disposal_value?: number;
  has_pending_disposal_slip: boolean;
}

export interface DisposalSummary {
  rounding_mode: "FLOOR_METER" | "EXACT";
  confirmed_slip_count: number;
  pending_slip_count: number;
  total_disposed_qty: number;
  total_disposed_value?: number;
}

export interface OddLotDisposalOverview {
  rounding_mode: "FLOOR_METER" | "EXACT";
  suggestions: OddLotDisposalSuggestion[];
  summary: DisposalSummary;
}

export interface Supplier {
  code: string;
  name: string;
  address: string;
  phone: string;
}

export interface OrderItemSnapshot {
  id: string;
  product_id: string;
  sku_code: string;
  product_name: string;
  color_name: string;
  pack_spec: string;
  unit: string;
  sets_qty: number;
  qty: number;
  unit_price: number;
  total_price: number;
  note?: string | null;
  is_demo?: boolean;
}

export interface OrderLineAvailability {
  product_id: string;
  sku_code: string;
  item_type: ItemType;
  unit: string;
  on_hand_qty: number;
  reserved_qty: number;
  available_qty: number;
  sellable_floor_qty: number;
}

export interface OrderRecord {
  id: string;
  order_no: string;
  order_date: string;
  delivery_date: string | null;
  payment_date: string | null;
  order_status: OrderStatus;
  fulfillment_status: FulfillmentStatus;
  payment_status: PaymentStatus;
  customer_name: string;
  customer_phone: string;
  customer_email: string | null;
  delivery_address: string;
  pickup_address: string;
  salesperson_name: string;
  bank_account_info: string;
  payment_method: "BANK_TRANSFER" | "CASH" | "COD";
  discount_pct: number;
  vat_pct: number;
  shipping_fee: number;
  subtotal_amount: number;
  discount_amount: number;
  vat_amount: number;
  total_amount: number;
  cancel_reason: string | null;
  has_outbound: boolean;
  linked_outbound_id?: string | null;
  linked_outbound_no?: string | null;
  items: OrderItemSnapshot[];
  created_by: string | null;
  created_by_name?: string | null;
  confirmed_by?: string | null;
  confirmed_by_name?: string | null;
  confirmed_at?: string | null;
  version: number;
  updated_at: string;
  is_demo?: boolean;
}

export interface ConfirmOrderResult {
  order: OrderRecord;
  outbound_slip: InventoryDocumentRecord;
  idempotent_replay: boolean;
}

export interface CancelOrderResult {
  order: OrderRecord;
  cancelled_outbound_slip: InventoryDocumentRecord | null;
  released_reserved: boolean;
  idempotent_replay: boolean;
}

export interface CloneOrderResult {
  order: OrderRecord;
  source_order_id: string;
  source_order_no: string;
  line_availability: OrderLineAvailability[];
}

export interface InboundRollInput {
  roll_code: string;
  length_m: number;
}

export interface DocumentItemRecord {
  id: string;
  product_id: string;
  sku_code: string;
  product_name: string;
  color_name: string;
  pack_spec: string;
  unit: string;
  qty: number;
  unit_cost?: number | null;
  condition: "GOOD" | "DAMAGED";
  supports_odd_lot_disposal?: boolean;
  rolls?: InboundRollInput[];
  note: string | null;
  is_demo?: boolean;
}

export interface InventoryDocumentRecord {
  id: string;
  document_no: string;
  doc_type: DocType;
  doc_status: DocStatus;
  outbound_reason: OutboundReason | null;
  doc_date: string;
  source_order_id?: string | null;
  source_order_code?: string | null;
  ref_order_code: string | null;
  supplier_code: string | null;
  supplier_name: string | null;
  external_doc_no: string | null;
  receiver_name: string | null;
  pickup_address: string | null;
  is_disposal?: boolean;
  is_leftover_return: boolean;
  allow_overdraft: boolean;
  override_reason: string | null;
  note: string | null;
  items: DocumentItemRecord[];
  created_by: string | null;
  created_by_name?: string | null;
  confirmed_by?: string | null;
  confirmed_by_name?: string | null;
  approved_by: string | null;
  approved_at: string | null;
  version: number;
  updated_at: string;
  is_demo?: boolean;
}

export interface StockMovementEntry {
  id: string;
  product_id: string;
  sku_code: string;
  document_id: string | null;
  order_id: string | null;
  movement_type: string;
  bucket: "ON_HAND" | "RESERVED" | "DAMAGED";
  qty_delta: number;
  unit_cost: number | null;
  balance_after: number;
  created_by: string | null;
  created_at: string;
  is_demo?: boolean;
}

export interface RefundRecord {
  id: string;
  order_id: string;
  order_no: string;
  amount: number;
  method: "CASH" | "BANK_TRANSFER";
  transaction_ref: string | null;
  proof_url: string | null;
  note: string | null;
  refunded_by: string;
  refunded_at: string;
}

export interface NxtRowFull {
  product_id: string;
  sku_code: string;
  width_cm: number | null;
  product_name: string;
  color_hex: string;
  pack_spec: string;
  unit: string;
  unit_cost: number;
  opening_qty: number;
  opening_val: number;
  inbound_qty: number;
  inbound_val: number;
  outbound_qty: number;
  outbound_val: number;
  closing_qty: number;
  closing_val: number;
  order_codes?: string[];
}

export interface NxtRowMasked {
  product_id: string;
  sku_code: string;
  width_cm: number | null;
  product_name: string;
  color_hex: string;
  pack_spec: string;
  unit: string;
  opening_qty: number;
  inbound_qty: number;
  outbound_qty: number;
  closing_qty: number;
  order_codes?: string[];
}

export type NxtRow = NxtRowFull | NxtRowMasked;

export interface StaffUser {
  id: string;
  auth_user_id: string | null;
  email: string | null;
  avatar_url?: string | null;
  full_name: string;
  account_identifier: string;
  role: RoleKey | null;
  status: UserStatus;
  default_warehouse_id: string | null;
  session_version: number;
  approved_at?: string | null;
  rejection_reason?: string | null;
  version: number;
  updated_at: string;
}

export interface AuditLogEntry {
  id: string;
  occurred_at: string;
  occurred_at_vn?: string;
  actor_type?: AuditActorType;
  user_id: string | null;
  user_role: RoleKey | string;
  ip_address?: string | null;
  action_type: string;
  entity_table: string;
  entity_id: string;
  old_values: Record<string, unknown> | null;
  new_values: Record<string, unknown> | null;
  reason: string | null;
}

export interface CreateRoleInput {
  role_code: string;
  display_name_vi: string;
  display_name_en?: string;
  description?: string | null;
  permissions: PermissionCode[];
}

export interface UpdateRoleInput {
  display_name_vi?: string;
  display_name_en?: string;
  description?: string | null;
  permissions?: PermissionCode[];
}

export interface SysConfigEntry {
  config_key: string;
  config_value: string;
  description: string | null;
  updated_at: string;
}

export type ExportFormat = "csv" | "xlsx";

export interface ExportLimitsConfig {
  export_max_days: number;
  export_max_rows_csv: number;
  export_max_rows_xlsx: number;
}

export interface SysConfigUpdateInput {
  sellable_rounding_mode?: "FLOOR_METER" | "EXACT";
  loss_threshold_pct?: number | string;
  retroactive_edit_max_months?: number | string;
  eod_job_window_start?: string;
  eod_job_window_end?: string;
  eod_job_timezone?: string;
  eod_job_cron?: string;
  demo_tools_locked?: boolean | string;
  export_max_days?: number | string;
  export_max_rows_csv?: number | string;
  export_max_rows_xlsx?: number | string;
  reason?: string | null;
}

export interface DemoTableCounts {
  products: number;
  storage_locations: number;
  stock_balances: number;
  orders: number;
  order_items: number;
  inventory_documents: number;
  inventory_document_items: number;
  stock_movements: number;
  disposal_hold_lots: number;
  notifications: number;
  daily_inventory_snapshots: number;
  refunds: number;
}

export interface DemoDataPreview {
  tenant_id: string;
  demo_tools_locked: boolean;
  total_rows: number;
  counts: DemoTableCounts;
}

export interface DemoSeedResult {
  tenant_id: string;
  seeded: boolean;
  inserted_counts: DemoTableCounts;
  total_inserted: number;
  current_preview: DemoDataPreview;
}

export interface DemoCleanupResult {
  tenant_id: string;
  cleaned: boolean;
  deleted_counts: DemoTableCounts;
  total_deleted: number;
  current_preview: DemoDataPreview;
}

export interface DemoLockUpdateResult {
  tenant_id: string;
  demo_tools_locked: boolean;
  updated_at: string;
}

export interface AuditLogFilter {
  actor_type?: AuditActorType;
  action_type?: string;
  entity_table?: string;
  q?: string;
  limit?: number;
  redact_business_data?: boolean;
}

export interface SysAdminAccountPublic {
  id: string;
  username: string;
  display_name: string;
  must_change_password: boolean;
  status: "ACTIVE" | "SUSPENDED";
  session_version: number;
  last_login_at: string | null;
  password_changed_at: string | null;
  updated_at: string;
}

export interface ChangeSysAdminPasswordInput {
  current_password: string;
  new_password: string;
  confirm_password: string;
}

export interface RecalcJob {
  id: string;
  trigger_document_id: string | null;
  effective_from_date: string;
  status: "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED";
  requested_by: string | null;
  reason: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface EodJobScheduleConfig {
  job_name: string;
  window_start: string;
  window_end: string;
  timezone: string;
  utc_offset: string;
  cron_local: string;
  cron_utc: string;
  retroactive_max_months: number;
}

export interface DailyInventorySnapshot {
  id: string;
  snapshot_date: string;
  warehouse_id: string;
  product_id: string;
  sku_code: string;
  width_cm: number | null;
  product_name: string;
  unit: string;
  opening_qty: number;
  opening_value?: number;
  inbound_qty: number;
  inbound_value?: number;
  outbound_qty: number;
  outbound_value?: number;
  closing_qty: number;
  closing_value?: number;
  unit_cost?: number;
  is_dirty: boolean;
  computed_at: string;
}

export interface InventoryJobRun {
  id: string;
  warehouse_id: string | null;
  job_name: string;
  schedule_window_tz: string;
  start_date: string;
  end_date: string;
  status: "RUNNING" | "COMPLETED" | "FAILED" | "SKIPPED_LOCKED";
  products_recalculated: number;
  snapshots_upserted: number;
  triggered_by: string | null;
  error_message: string | null;
  details: Record<string, unknown>;
  started_at: string;
  finished_at: string | null;
}

export interface EodJobRunResult {
  job_run_id: string;
  status: "COMPLETED" | "SKIPPED_LOCKED";
  warehouse_id?: string;
  start_date: string;
  end_date: string;
  products_recalculated: number;
  snapshots_upserted: number;
  schedule_window_tz: string;
}

export type RetroactiveEntityType = "INBOUND" | "OUTBOUND" | "ORDER";
export type RetroactiveActionType = "EDIT" | "CANCEL";
export type RetroactiveRequestStatus = "PENDING_APPROVAL" | "APPROVED" | "REJECTED" | "EXPIRED";

export interface RetroactiveEmailDispatch {
  mode: "SENT_RESEND" | "SENT_WEBHOOK" | "LOGGED_DEV";
  to: string;
  subject: string;
  approval_url: string;
  sent_at: string;
}

export interface RetroactiveApprovalRequest {
  id: string;
  entity_type: RetroactiveEntityType;
  entity_id: string;
  entity_no: string;
  document_date: string;
  action_type: RetroactiveActionType;
  status: RetroactiveRequestStatus;
  old_values: Record<string, unknown>;
  new_values: Record<string, unknown>;
  reason: string;
  approver_email: string | null;
  requested_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  rejection_reason: string | null;
  token_expires_at: string;
  token_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export type InventoryMutationEventType =
  | "product.created"
  | "product.updated"
  | "product.archived"
  | "product.deleted"
  | "inbound.created"
  | "inbound.updated"
  | "inbound.deleted"
  | "inbound.confirmed"
  | "inbound.retroactive_recalc_queued"
  | "outbound.created"
  | "outbound.updated"
  | "outbound.deleted"
  | "outbound.confirmed"
  | "order.created"
  | "order.confirmed"
  | "order.updated"
  | "order.deleted"
  | "order.cancelled"
  | "order.refunded"
  | "user.oauth_pending"
  | "user.approved"
  | "user.rejected"
  | "user.role_changed"
  | "user.warehouse_changed"
  | "user.status_changed"
  | "user.session_revoked"
  | "sys_config.updated"
  | "menu_visibility.updated"
  | "notification_rules.updated"
  | "sysadmin.password_changed"
  | "sysadmin.readonly_access"
  | "role.created"
  | "role.updated"
  | "role.deleted"
  | "rbac.updated"
  | "demo.seeded"
  | "demo.cleaned"
  | "demo.lock_updated";

export interface CacheInvalidationEvent {
  event_id: string;
  type: InventoryMutationEventType;
  entity_id: string;
  invalidated_keys: string[];
  version: number;
  updated_at: string;
  occurred_at: string;
}

export class InventoryError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "InventoryError";
    this.code = code;
    this.statusCode = statusCode;
  }
}
