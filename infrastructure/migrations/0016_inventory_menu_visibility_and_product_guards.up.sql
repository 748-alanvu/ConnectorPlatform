-- ============================================================================
-- Migration 0016 (UP): Kho Xưởng Bình An — Menu Visibility Config (FR-SYS-MENU)
-- & Product Master Data Conversion Factor / Transaction Guard RPCs (FR-PROD)
-- ============================================================================

-- 1. Add explicit conversion_factor column to products (default 1.0000)
ALTER TABLE products
    ADD COLUMN IF NOT EXISTS conversion_factor NUMERIC(12, 4) NOT NULL DEFAULT 1.0000
    CHECK (conversion_factor > 0);

-- 2. Helper function: counts historical transactions referencing a product
--    across orders, inbound/outbound documents, stock movements, disposal holds,
--    and active stock reservations.
CREATE OR REPLACE FUNCTION inv_product_tx_count(p_product_id UUID)
RETURNS INT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_count INT := 0;
BEGIN
    IF v_tenant_id IS NULL THEN
        RETURN 0;
    END IF;

    SELECT
        (SELECT COUNT(*)::int FROM order_items WHERE product_id = p_product_id AND tenant_id = v_tenant_id)
        + (SELECT COUNT(*)::int FROM inventory_document_items WHERE product_id = p_product_id AND tenant_id = v_tenant_id)
        + (SELECT COUNT(*)::int FROM stock_movements WHERE product_id = p_product_id AND tenant_id = v_tenant_id)
        + (SELECT COUNT(*)::int FROM disposal_hold_lots WHERE product_id = p_product_id AND tenant_id = v_tenant_id)
        + (SELECT COUNT(*)::int FROM stock_balances WHERE product_id = p_product_id AND tenant_id = v_tenant_id AND reserved_qty > 0)
    INTO v_count;

    RETURN COALESCE(v_count, 0);
END;
$$;

GRANT EXECUTE ON FUNCTION inv_product_tx_count(UUID) TO connector_app;

-- 3. Strengthen rpc_delete_product with full tx_count check & BRD FR-PROD message
CREATE OR REPLACE FUNCTION rpc_delete_product(
    p_product_id UUID,
    p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_tx_count INT := 0;
BEGIN
    IF NOT inv_has_permission('products.delete_unused') THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing products.delete_unused permission.';
    END IF;

    v_tx_count := inv_product_tx_count(p_product_id);

    IF v_tx_count > 0 THEN
        RAISE EXCEPTION 'PRODUCT_HAS_TRANSACTIONS: Không thể xóa sản phẩm đã phát sinh giao dịch nhập/xuất/tồn để đảm bảo tính chính xác của báo cáo. Vui lòng chuyển sang trạng thái Ngừng kinh doanh.';
    END IF;

    DELETE FROM stock_balances WHERE product_id = p_product_id AND tenant_id = v_tenant_id;
    DELETE FROM products WHERE id = p_product_id AND tenant_id = v_tenant_id;

    RETURN jsonb_build_object('product_id', p_product_id, 'deleted', true);
END;
$$;

-- 4. Per-tenant left-sidebar menu visibility configuration (FR-SYS-MENU)
CREATE TABLE IF NOT EXISTS menu_visibility_config (
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    menu_key VARCHAR(64) NOT NULL,
    is_visible BOOLEAN NOT NULL DEFAULT TRUE,
    updated_by VARCHAR(128) NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, menu_key),
    CONSTRAINT chk_menu_visibility_key CHECK (
        menu_key IN (
            'nxt',
            'available_stock',
            'orders',
            'products',
            'inbound',
            'outbound',
            'eod',
            'users'
        )
    ),
    -- Safeguard: never allow disabling the sysadmin/users management menu itself
    CONSTRAINT chk_menu_visibility_users_always_on CHECK (
        menu_key <> 'users' OR is_visible = TRUE
    )
);

CREATE INDEX IF NOT EXISTS idx_menu_visibility_tenant
    ON menu_visibility_config (tenant_id);

ALTER TABLE menu_visibility_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_visibility_config FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_menu_visibility_select ON menu_visibility_config;
CREATE POLICY tenant_isolation_menu_visibility_select ON menu_visibility_config
    FOR SELECT
    USING (tenant_id = inv_current_tenant_id() AND inv_is_active_member());

DROP POLICY IF EXISTS tenant_isolation_menu_visibility_write ON menu_visibility_config;
CREATE POLICY tenant_isolation_menu_visibility_write ON menu_visibility_config
    FOR ALL
    USING (
        tenant_id = inv_current_tenant_id()
        AND inv_is_active_member()
        AND inv_has_permission('users.manage')
    )
    WITH CHECK (
        tenant_id = inv_current_tenant_id()
        AND inv_is_active_member()
        AND inv_has_permission('users.manage')
    );

GRANT SELECT, INSERT, UPDATE, DELETE ON menu_visibility_config TO connector_app;

-- 5. Seed default visible menus for Kho Xưởng Bình An tenant (if seeded)
DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-4000-a000-00000000ba01';
BEGIN
    IF EXISTS (SELECT 1 FROM tenants WHERE id = v_tenant_id) THEN
        INSERT INTO menu_visibility_config (tenant_id, menu_key, is_visible, updated_by)
        VALUES
            (v_tenant_id, 'nxt', TRUE, 'migration_0016'),
            (v_tenant_id, 'available_stock', TRUE, 'migration_0016'),
            (v_tenant_id, 'orders', TRUE, 'migration_0016'),
            (v_tenant_id, 'products', TRUE, 'migration_0016'),
            (v_tenant_id, 'inbound', TRUE, 'migration_0016'),
            (v_tenant_id, 'outbound', TRUE, 'migration_0016'),
            (v_tenant_id, 'eod', TRUE, 'migration_0016'),
            (v_tenant_id, 'users', TRUE, 'migration_0016')
        ON CONFLICT (tenant_id, menu_key) DO NOTHING;
    END IF;
END
$$;
