-- Rollback 0010: Revert Google OAuth Approval Workflow changes on inventory_users & RLS

DROP FUNCTION IF EXISTS rpc_update_inventory_user_access(UUID, VARCHAR, VARCHAR, UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS rpc_reject_inventory_user(UUID, TEXT, UUID);
DROP FUNCTION IF EXISTS rpc_approve_inventory_user(UUID, VARCHAR, UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS rpc_upsert_oauth_pending_user(UUID, VARCHAR, VARCHAR, TEXT);

DROP POLICY IF EXISTS tenant_isolation_inventory_users_write ON inventory_users;
DROP POLICY IF EXISTS tenant_isolation_inventory_users_select ON inventory_users;
CREATE POLICY tenant_isolation_inventory_users ON inventory_users
    FOR ALL
    USING (tenant_id = inv_current_tenant_id())
    WITH CHECK (tenant_id = inv_current_tenant_id());

DO $$
DECLARE
    tbl TEXT;
    inv_tenant_only_tables TEXT[] := ARRAY[
        'sys_config',
        'roles',
        'role_permissions',
        'warehouses',
        'suppliers',
        'products',
        'unit_conversions',
        'inventory_document_items',
        'orders',
        'order_items',
        'refunds',
        'inventory_audit_logs',
        'cost_recalc_jobs'
    ];
    inv_warehouse_scoped_tables TEXT[] := ARRAY[
        'storage_locations',
        'inventory_rolls',
        'stock_balances',
        'inventory_documents',
        'stock_movements'
    ];
BEGIN
    FOREACH tbl IN ARRAY inv_tenant_only_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'tenant_isolation_' || tbl, tbl);
        EXECUTE format(
            'CREATE POLICY %I ON %I FOR ALL
             USING (tenant_id = inv_current_tenant_id())
             WITH CHECK (tenant_id = inv_current_tenant_id())',
            'tenant_isolation_' || tbl,
            tbl
        );
    END LOOP;

    FOREACH tbl IN ARRAY inv_warehouse_scoped_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'tenant_isolation_' || tbl, tbl);
        EXECUTE format(
            'CREATE POLICY %I ON %I FOR ALL
             USING (
                 tenant_id = inv_current_tenant_id()
                 AND (inv_current_warehouse_id() IS NULL OR warehouse_id = inv_current_warehouse_id())
             )
             WITH CHECK (
                 tenant_id = inv_current_tenant_id()
                 AND (inv_current_warehouse_id() IS NULL OR warehouse_id = inv_current_warehouse_id())
             )',
            'tenant_isolation_' || tbl,
            tbl
        );
    END LOOP;
END
$$;

DROP FUNCTION IF EXISTS inv_is_active_member();

DROP INDEX IF EXISTS uq_inventory_users_tenant_auth_uid;
DROP INDEX IF EXISTS uq_inventory_users_tenant_email;

ALTER TABLE inventory_users
    DROP CONSTRAINT IF EXISTS chk_inventory_users_active_requires_role,
    DROP CONSTRAINT IF EXISTS chk_inventory_users_status;

-- Assign fallback role_id + SUSPENDED to rows with role_id IS NULL before restoring NOT NULL + enum type
-- (avoids deleting inventory_users rows referenced by immutable inventory_audit_logs)
ALTER TABLE inventory_users DISABLE TRIGGER trg_inventory_users_lifecycle;
UPDATE inventory_users u
SET role_id = (
        SELECT r.id FROM roles r
        WHERE r.tenant_id = u.tenant_id
        ORDER BY (r.code = 'SALES') DESC
        LIMIT 1
    ),
    status = 'SUSPENDED'
WHERE u.role_id IS NULL;
ALTER TABLE inventory_users ENABLE TRIGGER trg_inventory_users_lifecycle;

ALTER TABLE inventory_users
    ALTER COLUMN status DROP DEFAULT;

ALTER TABLE inventory_users
    ALTER COLUMN status TYPE inv_user_status
    USING (
        CASE
            WHEN status IN ('SUSPENDED', 'REJECTED', 'PENDING_APPROVAL') THEN 'LOCKED'::inv_user_status
            ELSE 'ACTIVE'::inv_user_status
        END
    );

ALTER TABLE inventory_users
    ALTER COLUMN status SET DEFAULT 'ACTIVE';

ALTER TABLE inventory_users
    ALTER COLUMN role_id SET NOT NULL;

ALTER TABLE inventory_users
    DROP COLUMN IF EXISTS rejection_reason,
    DROP COLUMN IF EXISTS approved_at,
    DROP COLUMN IF EXISTS approved_by,
    DROP COLUMN IF EXISTS default_warehouse_id,
    DROP COLUMN IF EXISTS avatar_url,
    DROP COLUMN IF EXISTS email;
