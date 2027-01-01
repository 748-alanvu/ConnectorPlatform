-- ============================================================================
-- Migration 0016 (DOWN): Rollback Menu Visibility Config & Product Guards
-- ============================================================================

DROP POLICY IF EXISTS tenant_isolation_menu_visibility_write ON menu_visibility_config;
DROP POLICY IF EXISTS tenant_isolation_menu_visibility_select ON menu_visibility_config;
DROP TABLE IF EXISTS menu_visibility_config;

DROP FUNCTION IF EXISTS inv_product_tx_count(UUID);

ALTER TABLE products
    DROP COLUMN IF EXISTS conversion_factor;
