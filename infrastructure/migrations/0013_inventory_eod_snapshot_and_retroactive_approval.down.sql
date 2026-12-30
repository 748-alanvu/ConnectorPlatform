-- Rollback 0013: Remove EOD WAC/Snapshot job RPCs, retroactive approval workflow & tables

DROP FUNCTION IF EXISTS rpc_get_daily_snapshots(DATE, DATE, TEXT);
DROP FUNCTION IF EXISTS rpc_review_retroactive_approval_request(UUID, VARCHAR, UUID, VARCHAR, TEXT);
DROP FUNCTION IF EXISTS rpc_create_retroactive_approval_request(VARCHAR, UUID, VARCHAR, JSONB, TEXT, VARCHAR, TIMESTAMPTZ, VARCHAR, UUID);
DROP FUNCTION IF EXISTS rpc_run_eod_wac_and_snapshot(DATE, DATE, UUID);

DROP TABLE IF EXISTS retroactive_approval_requests;
DROP TABLE IF EXISTS inventory_job_runs;
DROP TABLE IF EXISTS daily_inventory_snapshots;

DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);
    DELETE FROM sys_config
    WHERE tenant_id = v_tenant_id
      AND config_key IN (
          'eod_job_window_start',
          'eod_job_window_end',
          'eod_job_timezone',
          'eod_job_cron',
          'retroactive_edit_max_months'
      );
END
$$;
