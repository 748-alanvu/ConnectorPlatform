-- Migration 0007: Binh An Inventory Management Core Schema (Sprint 1 / MVP Phase 1)
-- Extends connector-platform with multi-tenant inventory tables, SKU width_cm variants,
-- raw_spec_label tolerance storage, storage_locations (SKU_LOCATION), unit_conversions,
-- 26-permission RBAC schema, order snapshots, immutable ledger, and retroactive recalc job queue.

CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- ---------------------------------------------------------------------------
-- 1. Inventory Domain Enums
-- ---------------------------------------------------------------------------
CREATE TYPE inv_item_type AS ENUM ('FABRIC', 'ACCESSORY', 'SERVICE');
CREATE TYPE inv_product_status AS ENUM ('ACTIVE', 'ARCHIVED');
CREATE TYPE inv_doc_status AS ENUM ('NEW', 'PENDING', 'CONFIRMED', 'CANCELLED');
CREATE TYPE inv_doc_type AS ENUM (
    'INBOUND',
    'OUTBOUND',
    'RETURN_IN',
    'DISPOSAL_REQ',
    'DISPOSAL',
    'ADJUSTMENT',
    'INTERNAL_TRANSFER',
    'STOCK_COUNT'
);
CREATE TYPE inv_outbound_reason AS ENUM (
    'SALE',
    'SAMPLE',
    'RETURN_SUPPLIER',
    'DISPOSAL',
    'PRODUCTION'
);
CREATE TYPE inv_order_status AS ENUM (
    'NEW',
    'CONFIRMED',
    'PROCESSING',
    'SHIPPING',
    'CANCEL_REQUESTED',
    'CANCELLED',
    'COMPLETED'
);
CREATE TYPE inv_fulfillment_status AS ENUM (
    'NOT_SHIPPED',
    'UNFULFILLED',
    'PICKING',
    'DISPATCHED',
    'SHIPPING',
    'DELIVERED',
    'RETURN_PENDING',
    'RETURNED',
    'RETURNED_TO_STOCK'
);
CREATE TYPE inv_payment_status AS ENUM (
    'UNPAID',
    'PARTIAL',
    'PAID',
    'REFUND_PENDING',
    'REFUNDED'
);
CREATE TYPE inv_stock_bucket AS ENUM ('ON_HAND', 'RESERVED', 'DAMAGED');
CREATE TYPE inv_roll_status AS ENUM ('ACTIVE', 'DEPLETED', 'DAMAGED');
CREATE TYPE inv_location_type AS ENUM ('SKU_LOCATION', 'AISLE_RACK_BIN', 'DEFAULT');
CREATE TYPE inv_user_status AS ENUM ('ACTIVE', 'LOCKED');

-- ---------------------------------------------------------------------------
-- 2. System Configuration & Atomic RBAC Schema (26 permissions x 5 roles)
-- ---------------------------------------------------------------------------
CREATE TABLE sys_config (
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    config_key VARCHAR(64) NOT NULL,
    config_value VARCHAR(255) NOT NULL,
    description TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, config_key)
);

-- Business roles (SysAdmin strictly forbidden per DEC-012)
CREATE TABLE roles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    code VARCHAR(50) NOT NULL,
    display_name_vi VARCHAR(100) NOT NULL,
    display_name_en VARCHAR(100) NOT NULL,
    is_system BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_roles_tenant_code UNIQUE (tenant_id, code),
    CONSTRAINT chk_roles_not_sysadmin CHECK (
        lower(code) <> 'sysadmin' AND lower(display_name_en) <> 'sysadmin'
    )
);

-- Catalog of 26 atomic permissions (TechNotes Section 6)
CREATE TABLE permissions (
    code VARCHAR(64) PRIMARY KEY,
    module_group VARCHAR(50) NOT NULL,
    description_vi TEXT NOT NULL,
    description_en TEXT NOT NULL,
    is_sensitive BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Mapping of roles <-> atomic permissions
CREATE TABLE role_permissions (
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    role_id UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    permission_code VARCHAR(64) NOT NULL REFERENCES permissions(code) ON DELETE CASCADE,
    granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (role_id, permission_code)
);

-- Inventory staff accounts (never hard-deleted; session_version bumps on role/status change)
CREATE TABLE inventory_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    auth_user_id UUID NULL,
    full_name VARCHAR(150) NOT NULL,
    account_identifier VARCHAR(150) NOT NULL,
    role_id UUID NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
    status inv_user_status NOT NULL DEFAULT 'ACTIVE',
    session_version INT NOT NULL DEFAULT 1,
    version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_inventory_users_tenant_account UNIQUE (tenant_id, account_identifier)
);

-- ---------------------------------------------------------------------------
-- 3. Warehouses, Storage Locations & Master Catalog (Products / SKUs)
-- ---------------------------------------------------------------------------
CREATE TABLE warehouses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    code VARCHAR(32) NOT NULL,
    name VARCHAR(150) NOT NULL,
    address TEXT,
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_warehouses_tenant_code UNIQUE (tenant_id, code)
);

-- Separate storage_locations table (BRD Section 9 / TechNotes Section 8)
-- Phase 1 stores SKU-matching label in location_code with location_type='SKU_LOCATION'
-- and leaves aisle/rack/bin NULL for seamless Phase 2 transition.
CREATE TABLE storage_locations (
    location_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
    location_code VARCHAR(64) NOT NULL,
    location_type inv_location_type NOT NULL DEFAULT 'SKU_LOCATION',
    aisle VARCHAR(32) NULL,
    rack VARCHAR(32) NULL,
    bin VARCHAR(32) NULL,
    name VARCHAR(150) NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_storage_locations_wh_code UNIQUE (warehouse_id, location_code)
);

CREATE TABLE suppliers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    code VARCHAR(32) NOT NULL,
    name VARCHAR(150) NOT NULL,
    address TEXT,
    phone VARCHAR(32),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_suppliers_tenant_code UNIQUE (tenant_id, code)
);

-- Master Product / SKU Table
-- sku_code stays clean catalog code (e.g. BA01-1); width_cm nullable (for FABRIC/rolls);
-- unique key is (tenant_id, sku_code, COALESCE(width_cm, 0)); raw_spec_label preserves original tag verbatim.
CREATE TABLE products (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    sku_code VARCHAR(64) NOT NULL,
    width_cm NUMERIC(6, 2) NULL CHECK (width_cm IS NULL OR width_cm > 0),
    raw_spec_label VARCHAR(150) NULL,
    name VARCHAR(200) NOT NULL,
    item_type inv_item_type NOT NULL DEFAULT 'FABRIC',
    category VARCHAR(100) NULL,
    fabric_group VARCHAR(50) NULL,
    color_code VARCHAR(32) NULL,
    color_name VARCHAR(64) NOT NULL DEFAULT 'Tiêu chuẩn',
    color_hex VARCHAR(16) NOT NULL DEFAULT '#64748b',
    composition VARCHAR(120) NULL,
    description TEXT NULL,
    pack_spec VARCHAR(100) NOT NULL DEFAULT 'Cây 50m',
    unit VARCHAR(20) NOT NULL DEFAULT 'm',
    default_location_id UUID NULL REFERENCES storage_locations(location_id) ON DELETE SET NULL,
    min_stock_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (min_stock_qty >= 0),
    default_cost NUMERIC(15, 2) NOT NULL DEFAULT 0.00 CHECK (default_cost >= 0),
    avg_cost_price NUMERIC(15, 2) NOT NULL DEFAULT 0.00 CHECK (avg_cost_price >= 0),
    sale_price NUMERIC(15, 2) NOT NULL DEFAULT 0.00 CHECK (sale_price >= 0),
    attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
    status inv_product_status NOT NULL DEFAULT 'ACTIVE',
    version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Unique variant index per BRD Section 9 & TechNotes Section 8
CREATE UNIQUE INDEX uq_products_tenant_sku_width
    ON products (tenant_id, sku_code, COALESCE(width_cm, 0));

-- Fast search indexes (prefix + trigram) for debounced SKU lookup (TechNotes Section 2)
CREATE INDEX idx_products_tenant_sku_prefix
    ON products (tenant_id, lower(sku_code) text_pattern_ops);
CREATE INDEX idx_products_sku_trgm
    ON products USING gin (sku_code gin_trgm_ops);
CREATE INDEX idx_products_name_trgm
    ON products USING gin (name gin_trgm_ops);

-- Flexible unit conversions for non-fabric materials/accessories
CREATE TABLE unit_conversions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    from_unit VARCHAR(20) NOT NULL,
    to_unit VARCHAR(20) NOT NULL,
    factor NUMERIC(12, 4) NOT NULL CHECK (factor > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_unit_conversion UNIQUE (product_id, from_unit, to_unit)
);

-- Optional roll-level tracking
CREATE TABLE inventory_rolls (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
    location_id UUID NOT NULL REFERENCES storage_locations(location_id) ON DELETE RESTRICT,
    roll_code VARCHAR(64) NOT NULL,
    initial_length NUMERIC(12, 2) NOT NULL CHECK (initial_length > 0),
    remaining_length NUMERIC(12, 2) NOT NULL CHECK (remaining_length >= 0),
    status inv_roll_status NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_inventory_rolls_tenant_code UNIQUE (tenant_id, roll_code)
);

-- Stock balances (4-bucket model; available_qty is generated)
CREATE TABLE stock_balances (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    location_id UUID NOT NULL REFERENCES storage_locations(location_id) ON DELETE RESTRICT,
    on_hand_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (on_hand_qty >= 0),
    reserved_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (reserved_qty >= 0),
    damaged_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (damaged_qty >= 0),
    available_qty NUMERIC(12, 2) GENERATED ALWAYS AS (on_hand_qty - reserved_qty) STORED,
    version INT NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_stock_balance_wh_prod_loc UNIQUE (warehouse_id, product_id, location_id)
);

-- ---------------------------------------------------------------------------
-- 4. Inventory Documents, Orders (with Snapshots), Ledger & Refunds
-- ---------------------------------------------------------------------------
CREATE TABLE inventory_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    document_no VARCHAR(50) NOT NULL,
    doc_type inv_doc_type NOT NULL,
    doc_status inv_doc_status NOT NULL DEFAULT 'NEW',
    outbound_reason inv_outbound_reason NULL,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
    ref_document_id UUID NULL REFERENCES inventory_documents(id) ON DELETE SET NULL,
    ref_order_code VARCHAR(50) NULL,
    supplier_code VARCHAR(32) NULL,
    supplier_name VARCHAR(150) NULL,
    external_doc_no VARCHAR(100) NULL,
    receiver_name VARCHAR(150) NULL,
    pickup_address TEXT NULL,
    doc_date DATE NOT NULL DEFAULT CURRENT_DATE,
    is_disposal BOOLEAN NOT NULL DEFAULT FALSE,
    is_leftover_return BOOLEAN NOT NULL DEFAULT FALSE,
    allow_overdraft BOOLEAN NOT NULL DEFAULT FALSE,
    override_reason TEXT NULL,
    evidence_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
    note TEXT NULL,
    created_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    approved_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ NULL,
    version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_inventory_documents_tenant_no UNIQUE (tenant_id, document_no)
);

CREATE TABLE inventory_document_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    document_id UUID NOT NULL REFERENCES inventory_documents(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    roll_id UUID NULL REFERENCES inventory_rolls(id) ON DELETE SET NULL,
    location_id UUID NOT NULL REFERENCES storage_locations(location_id) ON DELETE RESTRICT,
    qty NUMERIC(12, 2) NOT NULL CHECK (qty > 0),
    unit_cost NUMERIC(15, 2) NULL CHECK (unit_cost >= 0),
    condition VARCHAR(20) NOT NULL DEFAULT 'GOOD' CHECK (condition IN ('GOOD', 'DAMAGED')),
    pack_spec VARCHAR(100) NULL,
    unit VARCHAR(20) NULL,
    note VARCHAR(255) NULL
);

CREATE TABLE orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    order_no VARCHAR(50) NOT NULL,
    order_date DATE NOT NULL DEFAULT CURRENT_DATE,
    delivery_date DATE NULL,
    payment_date DATE NULL,
    order_status inv_order_status NOT NULL DEFAULT 'NEW',
    fulfillment_status inv_fulfillment_status NOT NULL DEFAULT 'NOT_SHIPPED',
    payment_status inv_payment_status NOT NULL DEFAULT 'UNPAID',
    customer_name VARCHAR(150) NOT NULL,
    customer_phone VARCHAR(32) NOT NULL,
    customer_email VARCHAR(150) NULL,
    delivery_address TEXT NULL,
    pickup_address TEXT NULL,
    salesperson_name VARCHAR(150) NULL,
    bank_account_info VARCHAR(255) NULL,
    payment_method VARCHAR(32) NOT NULL DEFAULT 'BANK_TRANSFER',
    ref_order_id UUID NULL REFERENCES orders(id) ON DELETE SET NULL,
    discount_pct NUMERIC(5, 2) NOT NULL DEFAULT 0.00 CHECK (discount_pct >= 0 AND discount_pct <= 100),
    vat_pct NUMERIC(5, 2) NOT NULL DEFAULT 0.00 CHECK (vat_pct >= 0 AND vat_pct <= 100),
    shipping_fee NUMERIC(15, 2) NOT NULL DEFAULT 0.00 CHECK (shipping_fee >= 0),
    subtotal_amount NUMERIC(15, 2) NOT NULL DEFAULT 0.00 CHECK (subtotal_amount >= 0),
    discount_amount NUMERIC(15, 2) NOT NULL DEFAULT 0.00 CHECK (discount_amount >= 0),
    vat_amount NUMERIC(15, 2) NOT NULL DEFAULT 0.00 CHECK (vat_amount >= 0),
    total_amount NUMERIC(15, 2) NOT NULL DEFAULT 0.00 CHECK (total_amount >= 0),
    payment_transfer_note VARCHAR(255) NULL,
    cancel_reason TEXT NULL,
    cancelled_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    created_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_orders_tenant_no UNIQUE (tenant_id, order_no)
);

-- Immutable line-item snapshot: unit_price, pack_spec, unit are frozen at order creation
CREATE TABLE order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    roll_id UUID NULL REFERENCES inventory_rolls(id) ON DELETE SET NULL,
    sku_code VARCHAR(64) NOT NULL,
    product_name VARCHAR(200) NOT NULL,
    color_name VARCHAR(64) NULL,
    pack_spec VARCHAR(100) NOT NULL,
    unit VARCHAR(20) NOT NULL,
    sets_qty INT NOT NULL DEFAULT 0 CHECK (sets_qty >= 0),
    qty NUMERIC(12, 2) NOT NULL CHECK (qty > 0),
    unit_price NUMERIC(15, 2) NOT NULL CHECK (unit_price >= 0),
    total_price NUMERIC(15, 2) GENERATED ALWAYS AS (ROUND(qty * unit_price, 2)) STORED
);

-- Append-only immutable stock movement ledger
CREATE TABLE stock_movements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
    location_id UUID NOT NULL REFERENCES storage_locations(location_id) ON DELETE RESTRICT,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    roll_id UUID NULL REFERENCES inventory_rolls(id) ON DELETE SET NULL,
    document_id UUID NULL REFERENCES inventory_documents(id) ON DELETE SET NULL,
    order_id UUID NULL REFERENCES orders(id) ON DELETE SET NULL,
    movement_type VARCHAR(50) NOT NULL,
    bucket inv_stock_bucket NOT NULL,
    qty_delta NUMERIC(12, 2) NOT NULL,
    unit_cost NUMERIC(15, 2) NULL,
    balance_after NUMERIC(12, 2) NOT NULL,
    created_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Independent refund voucher table
CREATE TABLE refunds (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
    amount NUMERIC(15, 2) NOT NULL CHECK (amount > 0),
    method VARCHAR(20) NOT NULL CHECK (method IN ('CASH', 'BANK_TRANSFER')),
    transaction_ref VARCHAR(100) NULL,
    proof_url TEXT NULL,
    note TEXT NULL,
    refunded_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    refunded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Immutable inventory audit logs (separate from connector-platform audit_logs to avoid collision)
CREATE TABLE inventory_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_id UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    user_role VARCHAR(50) NULL,
    ip_address VARCHAR(45) NULL,
    action_type VARCHAR(64) NOT NULL,
    entity_table VARCHAR(64) NOT NULL,
    entity_id UUID NOT NULL,
    old_values JSONB NULL,
    new_values JSONB NULL,
    reason TEXT NULL
);

-- Background recalculation job queue for retroactive edits (TechNotes Section 3, UT-TX-03)
CREATE TABLE cost_recalc_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    trigger_document_id UUID NULL REFERENCES inventory_documents(id) ON DELETE SET NULL,
    effective_from_date DATE NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
    requested_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    reason TEXT NULL,
    error_message TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ NULL,
    completed_at TIMESTAMPTZ NULL
);

-- ---------------------------------------------------------------------------
-- 5. Performance & Lookup Indexes
-- ---------------------------------------------------------------------------
CREATE INDEX idx_roles_tenant ON roles(tenant_id);
CREATE INDEX idx_role_permissions_tenant ON role_permissions(tenant_id, role_id);
CREATE INDEX idx_inv_users_tenant_role ON inventory_users(tenant_id, role_id);
CREATE INDEX idx_storage_locations_tenant_wh ON storage_locations(tenant_id, warehouse_id);
CREATE INDEX idx_stock_balances_tenant_prod ON stock_balances(tenant_id, warehouse_id, product_id);
CREATE INDEX idx_inv_docs_tenant_type_status ON inventory_documents(tenant_id, doc_type, doc_status, doc_date DESC);
CREATE INDEX idx_inv_doc_items_doc_prod ON inventory_document_items(document_id, product_id);
CREATE INDEX idx_inv_doc_items_prod ON inventory_document_items(product_id);
CREATE INDEX idx_orders_tenant_statuses ON orders(tenant_id, order_status, fulfillment_status, payment_status);
CREATE INDEX idx_orders_tenant_date ON orders(tenant_id, order_date DESC);
CREATE INDEX idx_orders_customer_trgm ON orders USING gin (customer_name gin_trgm_ops);
CREATE INDEX idx_orders_phone_digits ON orders (tenant_id, regexp_replace(customer_phone, '\s+', '', 'g'));
CREATE INDEX idx_order_items_order_prod ON order_items(order_id, product_id);
CREATE INDEX idx_order_items_prod ON order_items(product_id);
CREATE INDEX idx_order_items_sku ON order_items(tenant_id, sku_code);
CREATE INDEX idx_stock_movements_prod_date ON stock_movements(tenant_id, product_id, created_at DESC);
CREATE INDEX idx_stock_movements_doc ON stock_movements(document_id);
CREATE INDEX idx_inv_audit_entity ON inventory_audit_logs(tenant_id, entity_table, entity_id);
CREATE INDEX idx_cost_recalc_jobs_status ON cost_recalc_jobs(tenant_id, status, created_at);
