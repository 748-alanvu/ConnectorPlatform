-- Rollback 0011: Remove FLOOR_METER rounding config & odd-lot disposal RPCs

DROP FUNCTION IF EXISTS rpc_get_disposal_summary();
DROP FUNCTION IF EXISTS rpc_get_odd_lot_disposal_suggestions();
DROP INDEX IF EXISTS idx_inventory_documents_disposal;

DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);
    DELETE FROM sys_config
    WHERE tenant_id = v_tenant_id AND config_key = 'sellable_rounding_mode';
END
$$;
