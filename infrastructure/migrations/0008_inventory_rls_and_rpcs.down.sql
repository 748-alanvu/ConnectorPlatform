-- Rollback 0008: Drop Inventory RLS Policies, Views, Triggers & RPCs

DROP FUNCTION IF EXISTS rpc_get_nxt_report(DATE, DATE, TEXT);
DROP FUNCTION IF EXISTS rpc_enqueue_retroactive_recalc(UUID, DATE, UUID, TEXT);
DROP FUNCTION IF EXISTS rpc_delete_product(UUID, UUID);
DROP FUNCTION IF EXISTS rpc_execute_refund(UUID, NUMERIC, VARCHAR, VARCHAR, TEXT, UUID, TEXT);
DROP FUNCTION IF EXISTS rpc_confirm_outbound_slip(UUID, UUID, BOOLEAN, TEXT);
DROP FUNCTION IF EXISTS rpc_confirm_inbound_receipt(UUID, UUID);

DROP TRIGGER IF EXISTS trg_orders_state_guard ON orders;
DROP FUNCTION IF EXISTS trg_order_state_guard();
DROP TRIGGER IF EXISTS trg_inventory_documents_state_guard ON inventory_documents;
DROP FUNCTION IF EXISTS trg_inventory_doc_state_guard();
DROP TRIGGER IF EXISTS trg_inventory_users_lifecycle ON inventory_users;
DROP FUNCTION IF EXISTS trg_inventory_user_guard();
DROP TRIGGER IF EXISTS no_update_delete_inventory_audit_logs ON inventory_audit_logs;
DROP TRIGGER IF EXISTS no_update_delete_stock_movements ON stock_movements;
DROP FUNCTION IF EXISTS trg_prevent_ledger_mutation();

DROP VIEW IF EXISTS v_products_public;

DROP POLICY IF EXISTS permissions_read_all ON permissions;
ALTER TABLE permissions DISABLE ROW LEVEL SECURITY;

DO $$
DECLARE
    tbl TEXT;
    inv_tenant_tables TEXT[] := ARRAY[
        'sys_config',
        'roles',
        'role_permissions',
        'inventory_users',
        'warehouses',
        'storage_locations',
        'suppliers',
        'products',
        'unit_conversions',
        'inventory_rolls',
        'stock_balances',
        'inventory_documents',
        'inventory_document_items',
        'orders',
        'order_items',
        'stock_movements',
        'refunds',
        'inventory_audit_logs',
        'cost_recalc_jobs'
    ];
BEGIN
    FOREACH tbl IN ARRAY inv_tenant_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'tenant_isolation_' || tbl, tbl);
        EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', tbl);
    END LOOP;
END
$$;

DROP FUNCTION IF EXISTS inv_has_permission(TEXT);
DROP FUNCTION IF EXISTS inv_current_role_code();
DROP FUNCTION IF EXISTS inv_current_user_id();
DROP FUNCTION IF EXISTS inv_current_warehouse_id();
DROP FUNCTION IF EXISTS inv_current_tenant_id();
