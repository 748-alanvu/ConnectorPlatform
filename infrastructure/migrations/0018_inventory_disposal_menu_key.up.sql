-- ============================================================================
-- Migration 0018 (UP): Register 'disposal' menu_key in menu_visibility_config
-- for dedicated "Khu chờ hủy & Xuất hủy" left-sidebar screen/report.
-- ============================================================================

ALTER TABLE menu_visibility_config
    DROP CONSTRAINT IF EXISTS chk_menu_visibility_key;

ALTER TABLE menu_visibility_config
    ADD CONSTRAINT chk_menu_visibility_key CHECK (
        menu_key IN (
            'nxt',
            'available_stock',
            'orders',
            'products',
            'inbound',
            'outbound',
            'disposal',
            'eod',
            'users'
        )
    );

DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-4000-a000-00000000ba01';
BEGIN
    IF EXISTS (SELECT 1 FROM tenants WHERE id = v_tenant_id) THEN
        INSERT INTO menu_visibility_config (tenant_id, menu_key, is_visible, updated_by)
        VALUES (v_tenant_id, 'disposal', TRUE, 'migration_0018')
        ON CONFLICT (tenant_id, menu_key) DO NOTHING;
    END IF;
END
$$;
