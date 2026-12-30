-- Rollback Migration 0015: Custom Roles, Default ADMIN Role & SysAdmin Audit Actor Tracking

DROP INDEX IF EXISTS idx_inv_audit_actor_type;
ALTER TABLE inventory_audit_logs DROP COLUMN IF EXISTS actor_type;

DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
    v_role_admin UUID;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);

    SELECT id INTO v_role_admin
    FROM roles
    WHERE tenant_id = v_tenant_id AND code = 'ADMIN';

    IF v_role_admin IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM inventory_users WHERE role_id = v_role_admin
    ) THEN
        DELETE FROM role_permissions WHERE role_id = v_role_admin;
        DELETE FROM roles WHERE id = v_role_admin;
    END IF;
END
$$;

ALTER TABLE roles DROP COLUMN IF EXISTS description;
