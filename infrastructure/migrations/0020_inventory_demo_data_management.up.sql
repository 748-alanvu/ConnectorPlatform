-- ============================================================================
-- Migration 0020 (UP): BRD Section 14.2 (FR-SYS-DEMO) — Demo Data Management
-- & Safe Cleanup in /sysadmin.
--
-- Features:
-- 1. Adds `is_demo BOOLEAN NOT NULL DEFAULT FALSE` + partial indexes
--    (`WHERE is_demo = TRUE`) to core business & child tables.
-- 2. Seeds `demo_tools_locked = 'false'` in `sys_config` per tenant_id +
--    helper `inv_is_demo_tools_locked(UUID)`.
-- 3. Adds lightweight BEFORE INSERT triggers so child rows created during live
--    demo operations on demo entities automatically inherit `is_demo = TRUE`.
-- 4. Updates `stock_movements` immutability trigger so ONLY `is_demo = TRUE`
--    rows can be deleted strictly inside `rpc_cleanup_demo_data` (real rows
--    with `is_demo = FALSE` and `inventory_audit_logs` remain 100% immutable).
-- 5. Provides SECURITY DEFINER RPCs:
--      - `rpc_preview_demo_data(p_tenant_id)`
--      - `rpc_seed_demo_data(p_tenant_id, p_actor_name, p_ip_address)`
--      - `rpc_cleanup_demo_data(p_tenant_id, p_confirm_code, p_actor_name, p_ip_address)`
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Add `is_demo` column + partial indexes to core business & child tables
-- ---------------------------------------------------------------------------
ALTER TABLE products
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_products_tenant_is_demo
    ON products (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE storage_locations
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_storage_locations_tenant_is_demo
    ON storage_locations (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE unit_conversions
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_unit_conversions_tenant_is_demo
    ON unit_conversions (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE inventory_rolls
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_inventory_rolls_tenant_is_demo
    ON inventory_rolls (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE stock_balances
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_stock_balances_tenant_is_demo
    ON stock_balances (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_orders_tenant_is_demo
    ON orders (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE order_items
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_order_items_tenant_is_demo
    ON order_items (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE inventory_documents
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_inventory_documents_tenant_is_demo
    ON inventory_documents (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE inventory_document_items
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_inventory_document_items_tenant_is_demo
    ON inventory_document_items (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE stock_movements
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant_is_demo
    ON stock_movements (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE disposal_hold_lots
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_disposal_hold_lots_tenant_is_demo
    ON disposal_hold_lots (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE refunds
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_refunds_tenant_is_demo
    ON refunds (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE daily_inventory_snapshots
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_daily_inventory_snapshots_tenant_is_demo
    ON daily_inventory_snapshots (tenant_id) WHERE is_demo = TRUE;

ALTER TABLE notifications
    ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_notifications_tenant_is_demo
    ON notifications (tenant_id) WHERE is_demo = TRUE;

-- ---------------------------------------------------------------------------
-- 2. Per-tenant `demo_tools_locked` flag in `sys_config` (default FALSE)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    v_tenant RECORD;
BEGIN
    FOR v_tenant IN SELECT id FROM tenants LOOP
        INSERT INTO sys_config (tenant_id, config_key, config_value, description)
        VALUES (
            v_tenant.id,
            'demo_tools_locked',
            'false',
            'Khóa công cụ khởi tạo & xóa dữ liệu demo sau khi Go-live (true/false)'
        )
        ON CONFLICT (tenant_id, config_key) DO NOTHING;
    END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION inv_is_demo_tools_locked(p_tenant_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT COALESCE(
        (
            SELECT lower(trim(sc.config_value)) = 'true'
            FROM sys_config sc
            WHERE sc.tenant_id = p_tenant_id
              AND sc.config_key = 'demo_tools_locked'
            LIMIT 1
        ),
        FALSE
    );
$$;

GRANT EXECUTE ON FUNCTION inv_is_demo_tools_locked(UUID) TO connector_app;

-- ---------------------------------------------------------------------------
-- 3. Automatic `is_demo` propagation triggers for live demo operations
--    (ensures rows generated when demoing Confirm Order / Confirm Outbound /
--    Disposal Hold / EOD Snapshot / Notifications inherit `is_demo = TRUE`)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_propagate_demo_flag()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_parent_demo BOOLEAN := FALSE;
BEGIN
    IF NEW.is_demo = TRUE THEN
        RETURN NEW;
    END IF;

    IF TG_TABLE_NAME = 'order_items' THEN
        SELECT EXISTS(
            SELECT 1 FROM orders o WHERE o.id = NEW.order_id AND o.is_demo = TRUE
        ) OR EXISTS(
            SELECT 1 FROM products p WHERE p.id = NEW.product_id AND p.is_demo = TRUE
        ) INTO v_parent_demo;

    ELSIF TG_TABLE_NAME = 'inventory_documents' THEN
        IF NEW.source_order_id IS NOT NULL THEN
            SELECT EXISTS(
                SELECT 1 FROM orders o WHERE o.id = NEW.source_order_id AND o.is_demo = TRUE
            ) INTO v_parent_demo;
        END IF;
        IF NOT v_parent_demo AND NEW.ref_document_id IS NOT NULL THEN
            SELECT EXISTS(
                SELECT 1 FROM inventory_documents d WHERE d.id = NEW.ref_document_id AND d.is_demo = TRUE
            ) INTO v_parent_demo;
        END IF;

    ELSIF TG_TABLE_NAME = 'inventory_document_items' THEN
        SELECT EXISTS(
            SELECT 1 FROM inventory_documents d WHERE d.id = NEW.document_id AND d.is_demo = TRUE
        ) OR EXISTS(
            SELECT 1 FROM products p WHERE p.id = NEW.product_id AND p.is_demo = TRUE
        ) INTO v_parent_demo;

    ELSIF TG_TABLE_NAME = 'stock_balances' THEN
        SELECT EXISTS(
            SELECT 1 FROM products p WHERE p.id = NEW.product_id AND p.is_demo = TRUE
        ) INTO v_parent_demo;

    ELSIF TG_TABLE_NAME = 'stock_movements' THEN
        SELECT EXISTS(
            SELECT 1 FROM products p WHERE p.id = NEW.product_id AND p.is_demo = TRUE
        ) OR (
            NEW.document_id IS NOT NULL AND EXISTS(
                SELECT 1 FROM inventory_documents d WHERE d.id = NEW.document_id AND d.is_demo = TRUE
            )
        ) OR (
            NEW.order_id IS NOT NULL AND EXISTS(
                SELECT 1 FROM orders o WHERE o.id = NEW.order_id AND o.is_demo = TRUE
            )
        ) INTO v_parent_demo;

    ELSIF TG_TABLE_NAME = 'disposal_hold_lots' THEN
        SELECT EXISTS(
            SELECT 1 FROM products p WHERE p.id = NEW.product_id AND p.is_demo = TRUE
        ) OR EXISTS(
            SELECT 1 FROM inventory_documents d WHERE d.id = NEW.source_outbound_id AND d.is_demo = TRUE
        ) INTO v_parent_demo;

    ELSIF TG_TABLE_NAME = 'refunds' THEN
        SELECT EXISTS(
            SELECT 1 FROM orders o WHERE o.id = NEW.order_id AND o.is_demo = TRUE
        ) INTO v_parent_demo;

    ELSIF TG_TABLE_NAME = 'daily_inventory_snapshots' THEN
        SELECT EXISTS(
            SELECT 1 FROM products p WHERE p.id = NEW.product_id AND p.is_demo = TRUE
        ) INTO v_parent_demo;

    ELSIF TG_TABLE_NAME = 'notifications' THEN
        IF NEW.title LIKE '[DEMO]%' OR COALESCE(NEW.entity_id, '') LIKE 'DEMO-%' THEN
            v_parent_demo := TRUE;
        ELSIF NEW.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            SELECT EXISTS(
                SELECT 1 FROM orders o WHERE o.id = NEW.entity_id::uuid AND o.is_demo = TRUE
            ) OR EXISTS(
                SELECT 1 FROM inventory_documents d WHERE d.id = NEW.entity_id::uuid AND d.is_demo = TRUE
            ) OR EXISTS(
                SELECT 1 FROM disposal_hold_lots h WHERE h.id = NEW.entity_id::uuid AND h.is_demo = TRUE
            ) INTO v_parent_demo;
        END IF;
    END IF;

    IF v_parent_demo THEN
        NEW.is_demo := TRUE;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_demo_flag_order_items ON order_items;
CREATE TRIGGER trg_demo_flag_order_items
    BEFORE INSERT ON order_items
    FOR EACH ROW EXECUTE FUNCTION trg_propagate_demo_flag();

DROP TRIGGER IF EXISTS trg_demo_flag_inventory_documents ON inventory_documents;
CREATE TRIGGER trg_demo_flag_inventory_documents
    BEFORE INSERT ON inventory_documents
    FOR EACH ROW EXECUTE FUNCTION trg_propagate_demo_flag();

DROP TRIGGER IF EXISTS trg_demo_flag_inventory_document_items ON inventory_document_items;
CREATE TRIGGER trg_demo_flag_inventory_document_items
    BEFORE INSERT ON inventory_document_items
    FOR EACH ROW EXECUTE FUNCTION trg_propagate_demo_flag();

DROP TRIGGER IF EXISTS trg_demo_flag_stock_balances ON stock_balances;
CREATE TRIGGER trg_demo_flag_stock_balances
    BEFORE INSERT ON stock_balances
    FOR EACH ROW EXECUTE FUNCTION trg_propagate_demo_flag();

DROP TRIGGER IF EXISTS trg_demo_flag_stock_movements ON stock_movements;
CREATE TRIGGER trg_demo_flag_stock_movements
    BEFORE INSERT ON stock_movements
    FOR EACH ROW EXECUTE FUNCTION trg_propagate_demo_flag();

DROP TRIGGER IF EXISTS trg_demo_flag_disposal_hold_lots ON disposal_hold_lots;
CREATE TRIGGER trg_demo_flag_disposal_hold_lots
    BEFORE INSERT ON disposal_hold_lots
    FOR EACH ROW EXECUTE FUNCTION trg_propagate_demo_flag();

DROP TRIGGER IF EXISTS trg_demo_flag_refunds ON refunds;
CREATE TRIGGER trg_demo_flag_refunds
    BEFORE INSERT ON refunds
    FOR EACH ROW EXECUTE FUNCTION trg_propagate_demo_flag();

DROP TRIGGER IF EXISTS trg_demo_flag_daily_snapshots ON daily_inventory_snapshots;
CREATE TRIGGER trg_demo_flag_daily_snapshots
    BEFORE INSERT ON daily_inventory_snapshots
    FOR EACH ROW EXECUTE FUNCTION trg_propagate_demo_flag();

DROP TRIGGER IF EXISTS trg_demo_flag_notifications ON notifications;
CREATE TRIGGER trg_demo_flag_notifications
    BEFORE INSERT ON notifications
    FOR EACH ROW EXECUTE FUNCTION trg_propagate_demo_flag();

-- ---------------------------------------------------------------------------
-- 4. Scoped Ledger Delete Guard for `stock_movements`
--    Real rows (`is_demo = FALSE`) remain 100% immutable under ALL contexts.
--    Only `is_demo = TRUE` rows may be deleted inside `rpc_cleanup_demo_data`.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_prevent_stock_movements_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE'
       AND OLD.is_demo = TRUE
       AND current_setting('app.inv_demo_cleanup_bypass', true) = 'true' THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Immutable ledger table % forbids % operations.', TG_TABLE_NAME, TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS no_update_delete_stock_movements ON stock_movements;
CREATE TRIGGER no_update_delete_stock_movements
    BEFORE UPDATE OR DELETE ON stock_movements
    FOR EACH ROW EXECUTE FUNCTION trg_prevent_stock_movements_mutation();

-- ---------------------------------------------------------------------------
-- 5. Read-Only Preview RPC: Exact Demo Row Counts (`is_demo = TRUE`)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_preview_demo_data(p_tenant_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_locked                BOOLEAN := inv_is_demo_tools_locked(p_tenant_id);
    v_products              INT := 0;
    v_storage_locations     INT := 0;
    v_stock_balances        INT := 0;
    v_orders                INT := 0;
    v_order_items           INT := 0;
    v_inventory_documents   INT := 0;
    v_inventory_doc_items   INT := 0;
    v_stock_movements       INT := 0;
    v_disposal_hold_lots    INT := 0;
    v_notifications         INT := 0;
    v_daily_snapshots       INT := 0;
    v_refunds               INT := 0;
    v_total                 INT := 0;
BEGIN
    PERFORM set_config('app.current_tenant_id', p_tenant_id::text, true);

    SELECT COUNT(*)::int INTO v_products FROM products WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_storage_locations FROM storage_locations WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_stock_balances FROM stock_balances WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_orders FROM orders WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_order_items FROM order_items WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_inventory_documents FROM inventory_documents WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_inventory_doc_items FROM inventory_document_items WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_stock_movements FROM stock_movements WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_disposal_hold_lots FROM disposal_hold_lots WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_notifications FROM notifications WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_daily_snapshots FROM daily_inventory_snapshots WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    SELECT COUNT(*)::int INTO v_refunds FROM refunds WHERE tenant_id = p_tenant_id AND is_demo = TRUE;

    v_total := v_products + v_storage_locations + v_stock_balances + v_orders + v_order_items
             + v_inventory_documents + v_inventory_doc_items + v_stock_movements
             + v_disposal_hold_lots + v_notifications + v_daily_snapshots + v_refunds;

    RETURN jsonb_build_object(
        'tenant_id', p_tenant_id,
        'demo_tools_locked', v_locked,
        'total_rows', v_total,
        'counts', jsonb_build_object(
            'products', v_products,
            'storage_locations', v_storage_locations,
            'stock_balances', v_stock_balances,
            'orders', v_orders,
            'order_items', v_order_items,
            'inventory_documents', v_inventory_documents,
            'inventory_document_items', v_inventory_doc_items,
            'stock_movements', v_stock_movements,
            'disposal_hold_lots', v_disposal_hold_lots,
            'notifications', v_notifications,
            'daily_inventory_snapshots', v_daily_snapshots,
            'refunds', v_refunds
        )
    );
END;
$$;

GRANT EXECUTE ON FUNCTION rpc_preview_demo_data(UUID) TO connector_app;

-- ---------------------------------------------------------------------------
-- 6. Idempotent Demo Seed RPC (`Khởi tạo dữ liệu mẫu` — 5 Realistic Scenarios)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_seed_demo_data(
    p_tenant_id UUID,
    p_actor_name VARCHAR DEFAULT 'sysadmin',
    p_ip_address VARCHAR DEFAULT NULL,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_wh_id         UUID;
    v_loc_default   UUID;
    v_p_ba01        UUID;
    v_p_ba02        UUID;
    v_p_ba03        UUID;
    v_p_ba04        UUID;
    v_p_pk01        UUID;

    v_loc_ba01      UUID;
    v_loc_ba02      UUID;
    v_loc_ba03      UUID;
    v_loc_ba04      UUID;

    v_grn_conf      UUID;
    v_grn_draft     UUID;
    v_gin_draft     UUID;
    v_gin_conf      UUID;

    v_ord_draft     UUID;
    v_ord_conf      UUID;
    v_ord_disp      UUID;

    v_hold_1        UUID;

    v_u_owner       UUID;
    v_u_mgr         UUID;
    v_u_staff       UUID;
    v_u_sales       UUID;
    v_u_fallback    UUID;

    v_rc            INT := 0;
    c_locations     INT := 0;
    c_products      INT := 0;
    c_balances      INT := 0;
    c_documents     INT := 0;
    c_doc_items     INT := 0;
    c_orders        INT := 0;
    c_order_items   INT := 0;
    c_movements     INT := 0;
    c_holds         INT := 0;
    c_notifications INT := 0;
    v_inserted_obj  JSONB;
    v_preview_after JSONB;
BEGIN
    IF inv_is_demo_tools_locked(p_tenant_id) THEN
        RAISE EXCEPTION 'DEMO_TOOLS_LOCKED: Công cụ dữ liệu Demo đang bị khóa (demo_tools_locked = TRUE). Vui lòng mở khóa trong /sysadmin nếu cần thao tác.';
    END IF;

    PERFORM set_config('app.current_tenant_id', p_tenant_id::text, true);
    PERFORM set_config('app.current_user_role', 'OWNER', true);
    PERFORM set_config('app.inv_rpc_bypass_guard', 'true', true);

    -- Resolve default warehouse & default location for tenant
    SELECT id INTO v_wh_id
    FROM warehouses
    WHERE tenant_id = p_tenant_id
    ORDER BY is_default DESC, created_at ASC
    LIMIT 1;

    IF v_wh_id IS NULL THEN
        INSERT INTO warehouses (tenant_id, code, name, address, is_default, is_active)
        VALUES (
            p_tenant_id, 'KHO_BINH_AN', 'Kho Bình An',
            '199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM', TRUE, TRUE
        )
        RETURNING id INTO v_wh_id;
    END IF;

    PERFORM set_config('app.current_warehouse_id', v_wh_id::text, true);

    SELECT location_id INTO v_loc_default
    FROM storage_locations
    WHERE tenant_id = p_tenant_id AND warehouse_id = v_wh_id AND location_code = 'DEFAULT'
    LIMIT 1;

    IF v_loc_default IS NULL THEN
        INSERT INTO storage_locations (tenant_id, warehouse_id, location_code, location_type, name, is_demo)
        VALUES (p_tenant_id, v_wh_id, 'DEFAULT', 'DEFAULT', 'Vị trí mặc định Kho Bình An', FALSE)
        ON CONFLICT (warehouse_id, location_code) DO NOTHING
        RETURNING location_id INTO v_loc_default;

        IF v_loc_default IS NULL THEN
            SELECT location_id INTO v_loc_default
            FROM storage_locations
            WHERE warehouse_id = v_wh_id AND location_code = 'DEFAULT'
            LIMIT 1;
        END IF;
    END IF;

    -- Resolve active staff users for created_by / confirmed_by
    SELECT u.id INTO v_u_owner
    FROM inventory_users u JOIN roles r ON r.id = u.role_id
    WHERE u.tenant_id = p_tenant_id AND r.code IN ('OWNER', 'ADMIN') AND u.status = 'ACTIVE'
    ORDER BY (r.code = 'OWNER') DESC, u.created_at ASC LIMIT 1;

    SELECT u.id INTO v_u_mgr
    FROM inventory_users u JOIN roles r ON r.id = u.role_id
    WHERE u.tenant_id = p_tenant_id AND r.code = 'WAREHOUSE_MANAGER' AND u.status = 'ACTIVE'
    ORDER BY u.created_at ASC LIMIT 1;

    SELECT u.id INTO v_u_staff
    FROM inventory_users u JOIN roles r ON r.id = u.role_id
    WHERE u.tenant_id = p_tenant_id AND r.code = 'WAREHOUSE_STAFF' AND u.status = 'ACTIVE'
    ORDER BY u.created_at ASC LIMIT 1;

    SELECT u.id INTO v_u_sales
    FROM inventory_users u JOIN roles r ON r.id = u.role_id
    WHERE u.tenant_id = p_tenant_id AND r.code = 'SALES' AND u.status = 'ACTIVE'
    ORDER BY u.created_at ASC LIMIT 1;

    SELECT u.id INTO v_u_fallback
    FROM inventory_users u
    WHERE u.tenant_id = p_tenant_id AND u.status = 'ACTIVE'
    ORDER BY u.created_at ASC LIMIT 1;

    v_u_owner := COALESCE(v_u_owner, v_u_fallback);
    v_u_mgr   := COALESCE(v_u_mgr, v_u_owner);
    v_u_staff := COALESCE(v_u_staff, v_u_mgr);
    v_u_sales := COALESCE(v_u_sales, v_u_owner);

    -- 1. Demo Storage Locations (is_demo = TRUE)
    INSERT INTO storage_locations (tenant_id, warehouse_id, location_code, location_type, name, is_demo)
    VALUES
        (p_tenant_id, v_wh_id, 'DEMO-BA01-1-280', 'SKU_LOCATION', 'Vị trí demo DEMO-BA01-1-280', TRUE),
        (p_tenant_id, v_wh_id, 'DEMO-BA02-12-320', 'SKU_LOCATION', 'Vị trí demo DEMO-BA02-12-320', TRUE),
        (p_tenant_id, v_wh_id, 'DEMO-BA03-2-280', 'SKU_LOCATION', 'Vị trí demo DEMO-BA03-2-280', TRUE),
        (p_tenant_id, v_wh_id, 'DEMO-BA04-5-320', 'SKU_LOCATION', 'Vị trí demo DEMO-BA04-5-320', TRUE)
    ON CONFLICT (warehouse_id, location_code) DO NOTHING;
    GET DIAGNOSTICS v_rc = ROW_COUNT;
    c_locations := c_locations + v_rc;

    SELECT location_id INTO v_loc_ba01 FROM storage_locations WHERE warehouse_id = v_wh_id AND location_code = 'DEMO-BA01-1-280' LIMIT 1;
    SELECT location_id INTO v_loc_ba02 FROM storage_locations WHERE warehouse_id = v_wh_id AND location_code = 'DEMO-BA02-12-320' LIMIT 1;
    SELECT location_id INTO v_loc_ba03 FROM storage_locations WHERE warehouse_id = v_wh_id AND location_code = 'DEMO-BA03-2-280' LIMIT 1;
    SELECT location_id INTO v_loc_ba04 FROM storage_locations WHERE warehouse_id = v_wh_id AND location_code = 'DEMO-BA04-5-320' LIMIT 1;

    -- 2. Demo Products (5 SKUs: 4 FABRIC + 1 ACCESSORY, all DEMO- prefixed & is_demo = TRUE)
    INSERT INTO products (
        tenant_id, sku_code, width_cm, raw_spec_label, name, item_type, category,
        fabric_group, color_code, color_name, color_hex, composition, description,
        pack_spec, unit, conversion_factor, default_location_id, min_stock_qty,
        default_cost, avg_cost_price, sale_price, attributes, supports_odd_lot_disposal, status, is_demo
    ) VALUES
        (
            p_tenant_id, 'DEMO-BA01-1', 280, 'DEMO-BA01-1-280cm',
            'Vải Cotton Cản Sáng Demo – Trắng Kem', 'FABRIC', 'Vải rèm cản sáng',
            'DEMO-BA01', '1', 'Trắng kem', '#f5f0e6', '100% Polyester',
            'Dữ liệu mẫu demo: vải rèm cản sáng khổ 280cm.',
            'Cây 50m', 'm', 1, v_loc_ba01, 20, 85000, 85000, 120000, '{}'::jsonb, TRUE, 'ACTIVE', TRUE
        ),
        (
            p_tenant_id, 'DEMO-BA02-12', 320, 'DEMO-BA02-12-320+-5cm',
            'Vải Gấm Rèm Demo – Xám Ghi', 'FABRIC', 'Vải gấm cao cấp',
            'DEMO-BA02', '12', 'Xám ghi', '#64748b', '100% Polyester dệt 3 lớp',
            'Dữ liệu mẫu demo: vải gấm khổ 320cm ±5cm.',
            'Cây 40m', 'm', 1, v_loc_ba02, 20, 130000, 130000, 175000, '{"tolerance_note":"±5cm"}'::jsonb, TRUE, 'ACTIVE', TRUE
        ),
        (
            p_tenant_id, 'DEMO-BA03-2', 280, 'DEMO-BA03-2-280cm',
            'Vải Linen Chống Nắng Demo – Be Sáng', 'FABRIC', 'Vải Linen tự nhiên',
            'DEMO-BA03', '2', 'Be sáng', '#e7dcc8', 'Linen pha Polyester',
            'Dữ liệu mẫu demo: vải linen khổ 280cm có mẫu khúc chờ hủy < 1m.',
            'Cây 50m', 'm', 1, v_loc_ba03, 15, 115000, 115000, 155000, '{}'::jsonb, TRUE, 'ACTIVE', TRUE
        ),
        (
            p_tenant_id, 'DEMO-BA04-5', 320, 'DEMO-BA04-5-320cm',
            'Vải Voan Mịn Demo – Trắng Sữa', 'FABRIC', 'Vải voan trang trí',
            'DEMO-BA04', '5', 'Trắng sữa', '#f8fafc', '100% Voan mềm',
            'Dữ liệu mẫu demo: vải voan khổ 320cm cho phiếu nhập nháp.',
            'Cây 50m', 'm', 1, v_loc_ba04, 15, 65000, 65000, 95000, '{}'::jsonb, TRUE, 'ACTIVE', TRUE
        ),
        (
            p_tenant_id, 'DEMO-PK01', NULL, NULL,
            'Thanh Ray Nhôm Trắng 2.4m (Demo)', 'ACCESSORY', 'Thanh ray & phụ kiện treo',
            NULL, NULL, 'Trắng sơn tĩnh điện', '#cbd5e1', 'Nhôm định hình',
            'Dữ liệu mẫu demo: phụ kiện không hỗ trợ xuất hủy vải lẻ (supports_odd_lot_disposal = FALSE).',
            'Hộp 10 cây', 'cây', 10, v_loc_default, 10, 110000, 110000, 160000, '{"length_m":2.4,"box_qty":10}'::jsonb, FALSE, 'ACTIVE', TRUE
        )
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_rc = ROW_COUNT;
    c_products := c_products + v_rc;

    SELECT id INTO v_p_ba01 FROM products WHERE tenant_id = p_tenant_id AND sku_code = 'DEMO-BA01-1' AND width_cm = 280 LIMIT 1;
    SELECT id INTO v_p_ba02 FROM products WHERE tenant_id = p_tenant_id AND sku_code = 'DEMO-BA02-12' AND width_cm = 320 LIMIT 1;
    SELECT id INTO v_p_ba03 FROM products WHERE tenant_id = p_tenant_id AND sku_code = 'DEMO-BA03-2' AND width_cm = 280 LIMIT 1;
    SELECT id INTO v_p_ba04 FROM products WHERE tenant_id = p_tenant_id AND sku_code = 'DEMO-BA04-5' AND width_cm = 320 LIMIT 1;
    SELECT id INTO v_p_pk01 FROM products WHERE tenant_id = p_tenant_id AND sku_code = 'DEMO-PK01' AND width_cm IS NULL LIMIT 1;

    -- 3. Scenario 2: Inbound GRN 1 (CONFIRMED — Opening Stock) & GRN 2 (DRAFT — Editable)
    INSERT INTO inventory_documents (
        tenant_id, document_no, doc_type, doc_status, warehouse_id,
        supplier_code, supplier_name, external_doc_no, doc_date,
        is_disposal, is_leftover_return, note,
        created_by, approved_by, confirmed_by, approved_at, is_demo
    ) VALUES (
        p_tenant_id, 'DEMO-PN001', 'INBOUND', 'CONFIRMED', v_wh_id,
        'NCC-01', 'Nhà máy Dệt Minh Khai (Demo)', 'DEMO-HD001', CURRENT_DATE - INTERVAL '3 days',
        FALSE, FALSE, 'Phiếu nhập đầu kỳ demo tạo tồn kho ban đầu cho 5 SKU DEMO.',
        v_u_staff, v_u_mgr, v_u_mgr, NOW() - INTERVAL '3 days', TRUE
    )
    ON CONFLICT (tenant_id, document_no) DO NOTHING
    RETURNING id INTO v_grn_conf;

    IF v_grn_conf IS NOT NULL THEN
        c_documents := c_documents + 1;

        INSERT INTO inventory_document_items (
            tenant_id, document_id, product_id, location_id, qty, unit_cost, condition, pack_spec, unit, note, is_demo
        ) VALUES
            (p_tenant_id, v_grn_conf, v_p_ba01, v_loc_ba01, 150.00, 85000, 'GOOD', 'Cây 50m', 'm', '3 cây nguyên', TRUE),
            (p_tenant_id, v_grn_conf, v_p_ba02, v_loc_ba02, 120.00, 130000, 'GOOD', 'Cây 40m', 'm', '3 cây nguyên', TRUE),
            (p_tenant_id, v_grn_conf, v_p_ba03, v_loc_ba03, 100.00, 115000, 'GOOD', 'Cây 50m', 'm', '2 cây nguyên', TRUE),
            (p_tenant_id, v_grn_conf, v_p_ba04, v_loc_ba04, 80.00, 65000, 'GOOD', 'Cây 50m', 'm', 'Nhập đầu kỳ', TRUE),
            (p_tenant_id, v_grn_conf, v_p_pk01, v_loc_default, 60.00, 110000, 'GOOD', 'Hộp 10 cây', 'cây', '6 hộp', TRUE);
        GET DIAGNOSTICS v_rc = ROW_COUNT;
        c_doc_items := c_doc_items + v_rc;

        INSERT INTO stock_balances (tenant_id, warehouse_id, product_id, location_id, on_hand_qty, reserved_qty, damaged_qty, is_demo)
        VALUES
            (p_tenant_id, v_wh_id, v_p_ba01, v_loc_ba01, 150.00, 0.00, 0.00, TRUE),
            (p_tenant_id, v_wh_id, v_p_ba02, v_loc_ba02, 120.00, 0.00, 0.00, TRUE),
            (p_tenant_id, v_wh_id, v_p_ba03, v_loc_ba03, 100.00, 0.00, 0.00, TRUE),
            (p_tenant_id, v_wh_id, v_p_ba04, v_loc_ba04, 80.00, 0.00, 0.00, TRUE),
            (p_tenant_id, v_wh_id, v_p_pk01, v_loc_default, 60.00, 0.00, 0.00, TRUE)
        ON CONFLICT (warehouse_id, product_id, location_id) DO NOTHING;
        GET DIAGNOSTICS v_rc = ROW_COUNT;
        c_balances := c_balances + v_rc;

        INSERT INTO stock_movements (
            tenant_id, warehouse_id, location_id, product_id, document_id,
            movement_type, bucket, qty_delta, unit_cost, balance_after, created_by, is_demo
        ) VALUES
            (p_tenant_id, v_wh_id, v_loc_ba01, v_p_ba01, v_grn_conf, 'INBOUND', 'ON_HAND', 150.00, 85000, 150.00, v_u_mgr, TRUE),
            (p_tenant_id, v_wh_id, v_loc_ba02, v_p_ba02, v_grn_conf, 'INBOUND', 'ON_HAND', 120.00, 130000, 120.00, v_u_mgr, TRUE),
            (p_tenant_id, v_wh_id, v_loc_ba03, v_p_ba03, v_grn_conf, 'INBOUND', 'ON_HAND', 100.00, 115000, 100.00, v_u_mgr, TRUE),
            (p_tenant_id, v_wh_id, v_loc_ba04, v_p_ba04, v_grn_conf, 'INBOUND', 'ON_HAND', 80.00, 65000, 80.00, v_u_mgr, TRUE),
            (p_tenant_id, v_wh_id, v_loc_default, v_p_pk01, v_grn_conf, 'INBOUND', 'ON_HAND', 60.00, 110000, 60.00, v_u_mgr, TRUE);
        GET DIAGNOSTICS v_rc = ROW_COUNT;
        c_movements := c_movements + v_rc;
    END IF;

    INSERT INTO inventory_documents (
        tenant_id, document_no, doc_type, doc_status, warehouse_id,
        supplier_code, supplier_name, external_doc_no, doc_date,
        is_disposal, is_leftover_return, note, created_by, is_demo
    ) VALUES (
        p_tenant_id, 'DEMO-PN002', 'INBOUND', 'DRAFT', v_wh_id,
        'NCC-02', 'Công ty Vải Á Châu (Demo)', 'DEMO-HD002', CURRENT_DATE,
        FALSE, FALSE, 'Phiếu nhập nháp (DRAFT) — sẵn sàng demo sửa, xóa hoặc xác nhận nhập kho.',
        v_u_staff, TRUE
    )
    ON CONFLICT (tenant_id, document_no) DO NOTHING
    RETURNING id INTO v_grn_draft;

    IF v_grn_draft IS NOT NULL THEN
        c_documents := c_documents + 1;
        INSERT INTO inventory_document_items (
            tenant_id, document_id, product_id, location_id, qty, unit_cost, condition, pack_spec, unit, note, is_demo
        ) VALUES
            (p_tenant_id, v_grn_draft, v_p_ba04, v_loc_ba04, 40.00, 68000, 'GOOD', 'Cây 50m', 'm', 'Lô nhập bổ sung', TRUE),
            (p_tenant_id, v_grn_draft, v_p_pk01, v_loc_default, 20.00, 112000, 'GOOD', 'Hộp 10 cây', 'cây', '2 hộp phụ kiện', TRUE);
        GET DIAGNOSTICS v_rc = ROW_COUNT;
        c_doc_items := c_doc_items + v_rc;
    END IF;

    -- 4. Scenario 3: Order DRAFT (DEMO-DH001) — Ready for "Xác nhận đơn"
    INSERT INTO orders (
        tenant_id, order_no, order_date, order_status, fulfillment_status, payment_status,
        customer_name, customer_phone, customer_email, delivery_address, pickup_address,
        salesperson_name, bank_account_info, payment_method,
        discount_pct, vat_pct, shipping_fee, subtotal_amount, discount_amount, vat_amount, total_amount,
        created_by, is_demo
    ) VALUES (
        p_tenant_id, 'DEMO-DH001', CURRENT_DATE, 'DRAFT', 'UNFULFILLED', 'UNPAID',
        'Công ty Nội Thất Hoàng Gia (Demo)', '0908 100 201', 'demo.hoanggia@example.com',
        '18 Thảo Điền, TP. Thủ Đức, TP.HCM', '199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM',
        'Nguyễn Ngọc Anh Tuấn', '5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng', 'BANK_TRANSFER',
        0, 0, 50000, 3640000, 0, 0, 3690000,
        v_u_sales, TRUE
    )
    ON CONFLICT (tenant_id, order_no) DO NOTHING
    RETURNING id INTO v_ord_draft;

    IF v_ord_draft IS NOT NULL THEN
        c_orders := c_orders + 1;
        INSERT INTO order_items (
            tenant_id, order_id, product_id, sku_code, product_name, color_name,
            pack_spec, unit, sets_qty, qty, unit_price, note, is_demo
        ) VALUES
            (p_tenant_id, v_ord_draft, v_p_ba01, 'DEMO-BA01-1', 'Vải Cotton Cản Sáng Demo – Trắng Kem', 'Trắng kem',
             'Cây 50m', 'm', 4, 25.00, 120000, 'Sẵn sàng bấm Xác nhận đơn để kiểm tra FLOOR_METER & sinh phiếu xuất DRAFT', TRUE),
            (p_tenant_id, v_ord_draft, v_p_pk01, 'DEMO-PK01', 'Thanh Ray Nhôm Trắng 2.4m (Demo)', 'Trắng sơn tĩnh điện',
             'Hộp 10 cây', 'cây', 0, 4.00, 160000, 'Kèm bát treo tiêu chuẩn', TRUE);
        GET DIAGNOSTICS v_rc = ROW_COUNT;
        c_order_items := c_order_items + v_rc;
    END IF;

    -- 5. Scenario 4: Order CONFIRMED (DEMO-DH002) + Linked DRAFT SALE Outbound Slip (DEMO-PX001)
    INSERT INTO orders (
        tenant_id, order_no, order_date, order_status, fulfillment_status, payment_status,
        customer_name, customer_phone, customer_email, delivery_address, pickup_address,
        salesperson_name, bank_account_info, payment_method,
        discount_pct, vat_pct, shipping_fee, subtotal_amount, discount_amount, vat_amount, total_amount,
        created_by, confirmed_by, confirmed_at, is_demo
    ) VALUES (
        p_tenant_id, 'DEMO-DH002', CURRENT_DATE, 'CONFIRMED', 'UNFULFILLED', 'UNPAID',
        'Rèm Cửa Minh Khang (Demo)', '0912 200 302', 'demo.minhkhang@example.com',
        '45 Nguyễn Văn Trỗi, Phú Nhuận, TP.HCM', '199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM',
        'Nguyễn Ngọc Anh Tuấn', '5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng', 'BANK_TRANSFER',
        0, 0, 0, 6210000, 0, 0, 6210000,
        v_u_sales, v_u_owner, NOW() - INTERVAL '2 hours', TRUE
    )
    ON CONFLICT (tenant_id, order_no) DO NOTHING
    RETURNING id INTO v_ord_conf;

    IF v_ord_conf IS NOT NULL THEN
        c_orders := c_orders + 1;
        INSERT INTO order_items (
            tenant_id, order_id, product_id, sku_code, product_name, color_name,
            pack_spec, unit, sets_qty, qty, unit_price, note, is_demo
        ) VALUES
            (p_tenant_id, v_ord_conf, v_p_ba02, 'DEMO-BA02-12', 'Vải Gấm Rèm Demo – Xám Ghi', 'Xám ghi',
             'Cây 40m', 'm', 5, 30.00, 175000, 'Có thể tick khúc dư chờ hủy khi xác nhận xuất kho', TRUE),
            (p_tenant_id, v_ord_conf, v_p_pk01, 'DEMO-PK01', 'Thanh Ray Nhôm Trắng 2.4m (Demo)', 'Trắng sơn tĩnh điện',
             'Hộp 10 cây', 'cây', 0, 6.00, 160000, 'Phụ kiện không bật checkbox khúc dư hủy', TRUE);
        GET DIAGNOSTICS v_rc = ROW_COUNT;
        c_order_items := c_order_items + v_rc;

        UPDATE stock_balances
        SET reserved_qty = ROUND(reserved_qty + 30.00, 2), version = version + 1, updated_at = NOW()
        WHERE warehouse_id = v_wh_id AND product_id = v_p_ba02 AND location_id = v_loc_ba02;

        UPDATE stock_balances
        SET reserved_qty = ROUND(reserved_qty + 6.00, 2), version = version + 1, updated_at = NOW()
        WHERE warehouse_id = v_wh_id AND product_id = v_p_pk01 AND location_id = v_loc_default;

        INSERT INTO stock_movements (
            tenant_id, warehouse_id, location_id, product_id, order_id,
            movement_type, bucket, qty_delta, unit_cost, balance_after, created_by, is_demo
        ) VALUES
            (p_tenant_id, v_wh_id, v_loc_ba02, v_p_ba02, v_ord_conf, 'ORDER_CONFIRMED_RESERVE', 'RESERVED', 30.00, 130000, 30.00, v_u_owner, TRUE),
            (p_tenant_id, v_wh_id, v_loc_default, v_p_pk01, v_ord_conf, 'ORDER_CONFIRMED_RESERVE', 'RESERVED', 6.00, 110000, 6.00, v_u_owner, TRUE);
        GET DIAGNOSTICS v_rc = ROW_COUNT;
        c_movements := c_movements + v_rc;

        INSERT INTO inventory_documents (
            tenant_id, document_no, doc_type, doc_status, outbound_reason, warehouse_id,
            source_order_id, ref_order_code, receiver_name, pickup_address, doc_date,
            is_disposal, note, created_by, is_demo
        ) VALUES (
            p_tenant_id, 'DEMO-PX001', 'OUTBOUND', 'DRAFT', 'SALE', v_wh_id,
            v_ord_conf, 'DEMO-DH002', 'Rèm Cửa Minh Khang (Demo)',
            'Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM', CURRENT_DATE,
            FALSE, 'Phiếu xuất bán DRAFT liên kết đơn DEMO-DH002 — sẵn sàng demo Xác nhận xuất kho.',
            v_u_owner, TRUE
        )
        ON CONFLICT (tenant_id, document_no) DO NOTHING
        RETURNING id INTO v_gin_draft;

        IF v_gin_draft IS NOT NULL THEN
            c_documents := c_documents + 1;
            INSERT INTO inventory_document_items (
                tenant_id, document_id, product_id, location_id, qty, pack_spec, unit, note, is_demo
            ) VALUES
                (p_tenant_id, v_gin_draft, v_p_ba02, v_loc_ba02, 30.00, 'Cây 40m', 'm', 'Cắt theo đơn DEMO-DH002', TRUE),
                (p_tenant_id, v_gin_draft, v_p_pk01, v_loc_default, 6.00, 'Hộp 10 cây', 'cây', 'Phụ kiện đi kèm', TRUE);
            GET DIAGNOSTICS v_rc = ROW_COUNT;
            c_doc_items := c_doc_items + v_rc;
        END IF;
    END IF;

    -- 6. Scenario 5: Order DISPATCHED (DEMO-DH003) + CONFIRMED GIN (DEMO-PX002)
    --    + Odd-lot sample (< 1m) in Khu chờ hủy (/disposal)
    INSERT INTO orders (
        tenant_id, order_no, order_date, delivery_date, payment_date,
        order_status, fulfillment_status, payment_status,
        customer_name, customer_phone, customer_email, delivery_address, pickup_address,
        salesperson_name, bank_account_info, payment_method,
        discount_pct, vat_pct, shipping_fee, subtotal_amount, discount_amount, vat_amount, total_amount,
        created_by, confirmed_by, confirmed_at, is_demo
    ) VALUES (
        p_tenant_id, 'DEMO-DH003', CURRENT_DATE - INTERVAL '1 day', CURRENT_DATE, CURRENT_DATE - INTERVAL '1 day',
        'CONFIRMED', 'DISPATCHED', 'PAID',
        'Studio Kiến Trúc An Phú (Demo)', '0933 300 403', 'demo.anphu@example.com',
        '88 Song Hành, An Phú, TP. Thủ Đức, TP.HCM', '199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM',
        'Nguyễn Ngọc Anh Tuấn', '5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng', 'BANK_TRANSFER',
        0, 0, 0, 3100000, 0, 0, 3100000,
        v_u_sales, v_u_owner, NOW() - INTERVAL '1 day', TRUE
    )
    ON CONFLICT (tenant_id, order_no) DO NOTHING
    RETURNING id INTO v_ord_disp;

    IF v_ord_disp IS NOT NULL THEN
        c_orders := c_orders + 1;
        INSERT INTO order_items (
            tenant_id, order_id, product_id, sku_code, product_name, color_name,
            pack_spec, unit, sets_qty, qty, unit_price, note, is_demo
        ) VALUES (
            p_tenant_id, v_ord_disp, v_p_ba03, 'DEMO-BA03-2', 'Vải Linen Chống Nắng Demo – Be Sáng', 'Be sáng',
            'Cây 50m', 'm', 3, 20.00, 155000, 'Đã xuất kho & ghi nhận khúc dư 0.65m vào Khu chờ hủy', TRUE
        );
        GET DIAGNOSTICS v_rc = ROW_COUNT;
        c_order_items := c_order_items + v_rc;

        INSERT INTO inventory_documents (
            tenant_id, document_no, doc_type, doc_status, outbound_reason, warehouse_id,
            source_order_id, ref_order_code, receiver_name, pickup_address, doc_date,
            is_disposal, note, created_by, approved_by, confirmed_by, approved_at, is_demo
        ) VALUES (
            p_tenant_id, 'DEMO-PX002', 'OUTBOUND', 'CONFIRMED', 'SALE', v_wh_id,
            v_ord_disp, 'DEMO-DH003', 'Studio Kiến Trúc An Phú (Demo)',
            'Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM', CURRENT_DATE,
            FALSE, 'Đã xuất bán 20m DEMO-BA03-2 và đưa khúc dư 0.65m vào Khu chờ hủy.',
            v_u_owner, v_u_mgr, v_u_mgr, NOW() - INTERVAL '1 hour', TRUE
        )
        ON CONFLICT (tenant_id, document_no) DO NOTHING
        RETURNING id INTO v_gin_conf;

        IF v_gin_conf IS NOT NULL THEN
            c_documents := c_documents + 1;
            INSERT INTO inventory_document_items (
                tenant_id, document_id, product_id, location_id, qty, pack_spec, unit, note, is_demo
            ) VALUES (
                p_tenant_id, v_gin_conf, v_p_ba03, v_loc_ba03, 20.00, 'Cây 50m', 'm', 'Giao đủ 20m theo đơn DEMO-DH003', TRUE
            );
            GET DIAGNOSTICS v_rc = ROW_COUNT;
            c_doc_items := c_doc_items + v_rc;

            UPDATE stock_balances
            SET on_hand_qty = GREATEST(0, ROUND(on_hand_qty - 20.65, 2)),
                damaged_qty = ROUND(damaged_qty + 0.65, 2),
                version = version + 1,
                updated_at = NOW()
            WHERE warehouse_id = v_wh_id AND product_id = v_p_ba03 AND location_id = v_loc_ba03;

            INSERT INTO stock_movements (
                tenant_id, warehouse_id, location_id, product_id, document_id, order_id,
                movement_type, bucket, qty_delta, unit_cost, balance_after, created_by, is_demo
            ) VALUES
                (p_tenant_id, v_wh_id, v_loc_ba03, v_p_ba03, v_gin_conf, v_ord_disp, 'OUTBOUND_SALE', 'ON_HAND', -20.00, 115000, 80.00, v_u_mgr, TRUE),
                (p_tenant_id, v_wh_id, v_loc_ba03, v_p_ba03, v_gin_conf, v_ord_disp, 'OUTBOUND_DISPOSAL_HOLD', 'ON_HAND', -0.65, 115000, 79.35, v_u_mgr, TRUE),
                (p_tenant_id, v_wh_id, v_loc_ba03, v_p_ba03, v_gin_conf, v_ord_disp, 'DISPOSAL_HOLD_IN', 'DAMAGED', 0.65, 115000, 0.65, v_u_mgr, TRUE);
            GET DIAGNOSTICS v_rc = ROW_COUNT;
            c_movements := c_movements + v_rc;

            INSERT INTO disposal_hold_lots (
                tenant_id, warehouse_id, source_outbound_id, source_outbound_no,
                product_id, location_id, label_code, qty, reason, note,
                unit_cost_snapshot, status, created_by, is_demo
            ) VALUES (
                p_tenant_id, v_wh_id, v_gin_conf, 'DEMO-PX002',
                v_p_ba03, v_loc_ba03, 'DEMO-HUY001', 0.65, 'SHORT_END_LT_1M',
                'Khúc đầu/cuối cây < 1m phát sinh khi cắt đơn DEMO-DH003 (sẵn sàng duyệt gộp xuất hủy 2 bước).',
                115000, 'PENDING_DISPOSAL', v_u_mgr, TRUE
            )
            ON CONFLICT (tenant_id, label_code) DO NOTHING
            RETURNING id INTO v_hold_1;

            IF v_hold_1 IS NOT NULL THEN
                c_holds := c_holds + 1;
            END IF;
        END IF;
    END IF;

    -- 7. Sample In-App Notifications (/notifications demo — idempotent per tenant + title)
    IF v_u_owner IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM notifications WHERE tenant_id = p_tenant_id AND is_demo = TRUE AND entity_id = 'DEMO-DH001') THEN
            INSERT INTO notifications (tenant_id, recipient_user_id, event_type, title, body, entity_type, entity_id, is_read, is_demo)
            VALUES (
                p_tenant_id, v_u_owner, 'ORDER_CREATED',
                '[DEMO] Đơn hàng mới DEMO-DH001',
                'Khách hàng Công ty Nội Thất Hoàng Gia (Demo) • 3.690.000 đ — sẵn sàng xác nhận đơn.',
                'ORDER', 'DEMO-DH001', FALSE, TRUE
            );
            c_notifications := c_notifications + 1;
        END IF;

        IF NOT EXISTS (SELECT 1 FROM notifications WHERE tenant_id = p_tenant_id AND is_demo = TRUE AND entity_id = 'DEMO-PX001') THEN
            INSERT INTO notifications (tenant_id, recipient_user_id, event_type, title, body, entity_type, entity_id, is_read, is_demo)
            VALUES (
                p_tenant_id, COALESCE(v_u_mgr, v_u_owner), 'ORDER_CONFIRMED',
                '[DEMO] Đơn DEMO-DH002 đã xác nhận & sinh phiếu DEMO-PX001',
                'Phiếu xuất bán DEMO-PX001 (DRAFT) cho Rèm Cửa Minh Khang (Demo) đang chờ kho xác nhận xuất.',
                'OUTBOUND', 'DEMO-PX001', FALSE, TRUE
            );
            c_notifications := c_notifications + 1;
        END IF;

        IF NOT EXISTS (SELECT 1 FROM notifications WHERE tenant_id = p_tenant_id AND is_demo = TRUE AND entity_id = 'DEMO-PN002') THEN
            INSERT INTO notifications (tenant_id, recipient_user_id, event_type, title, body, entity_type, entity_id, is_read, is_demo)
            VALUES (
                p_tenant_id, v_u_owner, 'GRN_CREATED',
                '[DEMO] Phiếu nhập nháp DEMO-PN002 chờ duyệt',
                'Công ty Vải Á Châu (Demo) • 2 dòng hàng — có thể sửa, xóa hoặc xác nhận nhập kho.',
                'INBOUND', 'DEMO-PN002', FALSE, TRUE
            );
            c_notifications := c_notifications + 1;
        END IF;

        IF NOT EXISTS (SELECT 1 FROM notifications WHERE tenant_id = p_tenant_id AND is_demo = TRUE AND entity_id = 'DEMO-HUY001') THEN
            INSERT INTO notifications (tenant_id, recipient_user_id, event_type, title, body, entity_type, entity_id, is_read, is_demo)
            VALUES (
                p_tenant_id, v_u_owner, 'DISPOSAL_REQUESTED',
                '[DEMO] Khúc vải lẻ DEMO-HUY001 (0.65m) vào Khu chờ hủy',
                'Phát sinh từ phiếu xuất DEMO-PX002 (DEMO-BA03-2) — kiểm tra và gộp duyệt tại /disposal.',
                'DISPOSAL', 'DEMO-HUY001', FALSE, TRUE
            );
            c_notifications := c_notifications + 1;
        END IF;
    END IF;

    v_inserted_obj := jsonb_build_object(
        'products', c_products,
        'storage_locations', c_locations,
        'stock_balances', c_balances,
        'orders', c_orders,
        'order_items', c_order_items,
        'inventory_documents', c_documents,
        'inventory_document_items', c_doc_items,
        'stock_movements', c_movements,
        'disposal_hold_lots', c_holds,
        'notifications', c_notifications,
        'daily_inventory_snapshots', 0,
        'refunds', 0
    );

    INSERT INTO inventory_audit_logs (
        tenant_id, user_id, user_role, actor_type, ip_address,
        action_type, entity_table, entity_id, old_values, new_values, reason
    ) VALUES (
        p_tenant_id, NULL, 'SYSADMIN', 'SYSADMIN', p_ip_address,
        'DEMO_DATA_SEEDED', 'demo_data', p_tenant_id,
        NULL,
        jsonb_build_object(
            'actor', COALESCE(p_actor_name, 'sysadmin'),
            'tenant_id', p_tenant_id,
            'inserted_counts', v_inserted_obj
        ),
        COALESCE(NULLIF(trim(p_reason), ''), 'Khởi tạo dữ liệu mẫu Demo (FR-SYS-DEMO)')
    );

    PERFORM set_config('app.inv_rpc_bypass_guard', 'false', true);
    v_preview_after := rpc_preview_demo_data(p_tenant_id);

    RETURN jsonb_build_object(
        'tenant_id', p_tenant_id,
        'seeded', TRUE,
        'inserted_counts', v_inserted_obj,
        'total_inserted', c_products + c_locations + c_balances + c_orders + c_order_items
                          + c_documents + c_doc_items + c_movements + c_holds + c_notifications,
        'current_preview', v_preview_after
    );
END;
$$;

GRANT EXECUTE ON FUNCTION rpc_seed_demo_data(UUID, VARCHAR, VARCHAR, TEXT) TO connector_app;

-- ---------------------------------------------------------------------------
-- 7. Safe Cleanup RPC (`Xóa toàn bộ dữ liệu Demo` — STRICT WHERE is_demo = TRUE)
--    NEVER uses TRUNCATE or date-based deletion; requires exact `XOA-DEMO`.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_cleanup_demo_data(
    p_tenant_id UUID,
    p_confirm_code VARCHAR,
    p_actor_name VARCHAR DEFAULT 'sysadmin',
    p_ip_address VARCHAR DEFAULT NULL,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    d_notifications     INT := 0;
    d_holds             INT := 0;
    d_refunds           INT := 0;
    d_movements         INT := 0;
    d_snapshots         INT := 0;
    d_doc_items         INT := 0;
    d_order_items       INT := 0;
    d_documents         INT := 0;
    d_orders            INT := 0;
    d_balances          INT := 0;
    d_rolls             INT := 0;
    d_conversions       INT := 0;
    d_products          INT := 0;
    d_locations         INT := 0;
    v_deleted_obj       JSONB;
    v_preview_after     JSONB;
BEGIN
    IF inv_is_demo_tools_locked(p_tenant_id) THEN
        RAISE EXCEPTION 'DEMO_TOOLS_LOCKED: Công cụ dữ liệu Demo đang bị khóa (demo_tools_locked = TRUE). Không thể xóa dữ liệu demo khi đã khóa Go-live.';
    END IF;

    IF COALESCE(trim(p_confirm_code), '') <> 'XOA-DEMO' THEN
        RAISE EXCEPTION 'DEMO_CLEANUP_CONFIRM_MISMATCH: Mã xác nhận không khớp. Vui lòng nhập chính xác XOA-DEMO để xóa dữ liệu demo.';
    END IF;

    PERFORM set_config('app.current_tenant_id', p_tenant_id::text, true);
    PERFORM set_config('app.current_user_role', 'OWNER', true);
    PERFORM set_config('app.inv_rpc_bypass_guard', 'true', true);
    PERFORM set_config('app.inv_demo_cleanup_bypass', 'true', true);

    -- Child -> Parent deletion strictly scoped to tenant_id AND is_demo = TRUE
    DELETE FROM notifications WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_notifications = ROW_COUNT;

    DELETE FROM disposal_hold_lots WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_holds = ROW_COUNT;

    DELETE FROM refunds WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_refunds = ROW_COUNT;

    DELETE FROM stock_movements WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_movements = ROW_COUNT;

    DELETE FROM daily_inventory_snapshots WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_snapshots = ROW_COUNT;

    DELETE FROM inventory_document_items WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_doc_items = ROW_COUNT;

    DELETE FROM order_items WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_order_items = ROW_COUNT;

    DELETE FROM inventory_documents WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_documents = ROW_COUNT;

    DELETE FROM orders WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_orders = ROW_COUNT;

    DELETE FROM stock_balances WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_balances = ROW_COUNT;

    DELETE FROM inventory_rolls WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_rolls = ROW_COUNT;

    DELETE FROM unit_conversions WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_conversions = ROW_COUNT;

    DELETE FROM products WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_products = ROW_COUNT;

    DELETE FROM storage_locations WHERE tenant_id = p_tenant_id AND is_demo = TRUE;
    GET DIAGNOSTICS d_locations = ROW_COUNT;

    PERFORM set_config('app.inv_demo_cleanup_bypass', 'false', true);
    PERFORM set_config('app.inv_rpc_bypass_guard', 'false', true);

    v_deleted_obj := jsonb_build_object(
        'products', d_products,
        'storage_locations', d_locations,
        'stock_balances', d_balances,
        'orders', d_orders,
        'order_items', d_order_items,
        'inventory_documents', d_documents,
        'inventory_document_items', d_doc_items,
        'stock_movements', d_movements,
        'disposal_hold_lots', d_holds,
        'notifications', d_notifications,
        'daily_inventory_snapshots', d_snapshots,
        'refunds', d_refunds
    );

    INSERT INTO inventory_audit_logs (
        tenant_id, user_id, user_role, actor_type, ip_address,
        action_type, entity_table, entity_id, old_values, new_values, reason
    ) VALUES (
        p_tenant_id, NULL, 'SYSADMIN', 'SYSADMIN', p_ip_address,
        'DEMO_DATA_CLEANED', 'demo_data', p_tenant_id,
        jsonb_build_object(
            'actor', COALESCE(p_actor_name, 'sysadmin'),
            'tenant_id', p_tenant_id,
            'deleted_counts', v_deleted_obj
        ),
        jsonb_build_object('confirm_code', 'XOA-DEMO', 'cleaned', TRUE),
        COALESCE(NULLIF(trim(p_reason), ''), 'Xóa toàn bộ dữ liệu Demo (FR-SYS-DEMO, xác nhận XOA-DEMO)')
    );

    v_preview_after := rpc_preview_demo_data(p_tenant_id);

    RETURN jsonb_build_object(
        'tenant_id', p_tenant_id,
        'cleaned', TRUE,
        'deleted_counts', v_deleted_obj,
        'total_deleted', d_products + d_locations + d_balances + d_orders + d_order_items
                         + d_documents + d_doc_items + d_movements + d_holds + d_notifications
                         + d_snapshots + d_refunds + d_rolls + d_conversions,
        'current_preview', v_preview_after
    );
END;
$$;

GRANT EXECUTE ON FUNCTION rpc_cleanup_demo_data(UUID, VARCHAR, VARCHAR, VARCHAR, TEXT) TO connector_app;
