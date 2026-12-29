-- Rollback 0009: Remove seeded Binh An RBAC & Catalog rows

DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);
    DELETE FROM stock_balances WHERE tenant_id = v_tenant_id;
    DELETE FROM products WHERE tenant_id = v_tenant_id;
    DELETE FROM storage_locations WHERE tenant_id = v_tenant_id;
    DELETE FROM warehouses WHERE tenant_id = v_tenant_id;
    -- Temporarily drop user delete trigger or only delete via migration rollback:
    ALTER TABLE inventory_users DISABLE TRIGGER trg_inventory_users_lifecycle;
    DELETE FROM inventory_users WHERE tenant_id = v_tenant_id;
    ALTER TABLE inventory_users ENABLE TRIGGER trg_inventory_users_lifecycle;
    DELETE FROM role_permissions WHERE tenant_id = v_tenant_id;
    DELETE FROM roles WHERE tenant_id = v_tenant_id;
    DELETE FROM sys_config WHERE tenant_id = v_tenant_id;
END
$$;

DELETE FROM permissions WHERE code IN (
    'orders.view', 'orders.create', 'orders.cancel_approve', 'orders.refund', 'orders.slip_export', 'orders.data_export',
    'products.view', 'products.create', 'products.delete_unused', 'products.manage_approve',
    'inbound.view', 'inbound.create', 'inbound.confirm', 'inbound.cancel_approve', 'inbound.slip_export', 'inbound.data_export',
    'outbound.view', 'outbound.create', 'outbound.confirm', 'outbound.cancel_approve', 'outbound.slip_export', 'outbound.data_export',
    'nxt.view_qty', 'nxt.view_cost', 'nxt.data_export',
    'users.manage'
);
