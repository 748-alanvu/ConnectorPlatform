-- ============================================================================
-- Migration 0020 (DOWN): Rollback BRD Section 14.2 (FR-SYS-DEMO)
-- ============================================================================

DROP FUNCTION IF EXISTS rpc_cleanup_demo_data(UUID, VARCHAR, VARCHAR, VARCHAR, TEXT);
DROP FUNCTION IF EXISTS rpc_seed_demo_data(UUID, VARCHAR, VARCHAR, TEXT);
DROP FUNCTION IF EXISTS rpc_preview_demo_data(UUID);
DROP FUNCTION IF EXISTS inv_is_demo_tools_locked(UUID);

-- Restore strict stock_movements immutability trigger from Migration 0008
DROP TRIGGER IF EXISTS no_update_delete_stock_movements ON stock_movements;
CREATE TRIGGER no_update_delete_stock_movements
    BEFORE UPDATE OR DELETE ON stock_movements
    FOR EACH ROW EXECUTE FUNCTION trg_prevent_ledger_mutation();
DROP FUNCTION IF EXISTS trg_prevent_stock_movements_mutation();

-- Drop demo flag propagation triggers
DROP TRIGGER IF EXISTS trg_demo_flag_notifications ON notifications;
DROP TRIGGER IF EXISTS trg_demo_flag_daily_snapshots ON daily_inventory_snapshots;
DROP TRIGGER IF EXISTS trg_demo_flag_refunds ON refunds;
DROP TRIGGER IF EXISTS trg_demo_flag_disposal_hold_lots ON disposal_hold_lots;
DROP TRIGGER IF EXISTS trg_demo_flag_stock_movements ON stock_movements;
DROP TRIGGER IF EXISTS trg_demo_flag_stock_balances ON stock_balances;
DROP TRIGGER IF EXISTS trg_demo_flag_inventory_document_items ON inventory_document_items;
DROP TRIGGER IF EXISTS trg_demo_flag_inventory_documents ON inventory_documents;
DROP TRIGGER IF EXISTS trg_demo_flag_order_items ON order_items;
DROP FUNCTION IF EXISTS trg_propagate_demo_flag();

DELETE FROM sys_config WHERE config_key = 'demo_tools_locked';

-- Drop partial indexes and `is_demo` columns
DROP INDEX IF EXISTS idx_notifications_tenant_is_demo;
ALTER TABLE notifications DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_daily_inventory_snapshots_tenant_is_demo;
ALTER TABLE daily_inventory_snapshots DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_refunds_tenant_is_demo;
ALTER TABLE refunds DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_disposal_hold_lots_tenant_is_demo;
ALTER TABLE disposal_hold_lots DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_stock_movements_tenant_is_demo;
ALTER TABLE stock_movements DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_inventory_document_items_tenant_is_demo;
ALTER TABLE inventory_document_items DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_inventory_documents_tenant_is_demo;
ALTER TABLE inventory_documents DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_order_items_tenant_is_demo;
ALTER TABLE order_items DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_orders_tenant_is_demo;
ALTER TABLE orders DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_stock_balances_tenant_is_demo;
ALTER TABLE stock_balances DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_inventory_rolls_tenant_is_demo;
ALTER TABLE inventory_rolls DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_unit_conversions_tenant_is_demo;
ALTER TABLE unit_conversions DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_storage_locations_tenant_is_demo;
ALTER TABLE storage_locations DROP COLUMN IF EXISTS is_demo;

DROP INDEX IF EXISTS idx_products_tenant_is_demo;
ALTER TABLE products DROP COLUMN IF EXISTS is_demo;
