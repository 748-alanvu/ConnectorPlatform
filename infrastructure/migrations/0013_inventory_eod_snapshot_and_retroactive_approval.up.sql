-- Migration 0013: End-of-Day WAC Recalc & NXT Daily Snapshot Job (22:00-23:59 UTC+7),
-- Inventory Job Runs Audit Table, and <= 1-Month Retroactive Edit/Cancel Approval Workflow (One-Time Email Token).
--
-- Enforces:
-- 1. `daily_inventory_snapshots` (NUMERIC(12,2), FORCE RLS, `is_dirty` flag, `closing(D) == opening(D+1)`).
-- 2. `inventory_job_runs` (FORCE RLS, logs every EOD run with schedule window `22:00-23:59 Asia/Ho_Chi_Minh`).
-- 3. `retroactive_approval_requests` (FORCE RLS, hard block `> 1 month` -> `RETROACTIVE_PERIOD_EXCEEDED`,
--    one-time hashed approval token with expiry, diff `old_values`/`new_values`, reason).
-- 4. Atomic RPCs:
--    - `rpc_run_eod_wac_and_snapshot` (idempotent, `pg_try_advisory_xact_lock`, chronological WAC + daily snapshot chain)
--    - `rpc_create_retroactive_approval_request` (strict <= 1-month enforcement)
--    - `rpc_review_retroactive_approval_request` (authenticated approver + optional 1-time token check,
--      compensating immutable adjustment, marks `is_dirty = TRUE`, writes `inventory_audit_logs`)
--    - `rpc_get_daily_snapshots` (strict `nxt.view_cost` column masking)

-- ---------------------------------------------------------------------------
-- 1. Seed EOD Schedule (22:00-23:59 UTC+7) & Retroactive Limit (1 Month) Config
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);

    IF EXISTS (SELECT 1 FROM tenants WHERE id = v_tenant_id) THEN
        INSERT INTO sys_config (tenant_id, config_key, config_value, description) VALUES
            (v_tenant_id, 'eod_job_window_start', '22:00', 'Giờ bắt đầu khung chạy job chốt tồn & giá vốn cuối ngày (UTC+7)'),
            (v_tenant_id, 'eod_job_window_end', '23:59', 'Giờ kết thúc khung chạy job chốt tồn & giá vốn cuối ngày (UTC+7)'),
            (v_tenant_id, 'eod_job_timezone', 'Asia/Ho_Chi_Minh', 'Múi giờ chạy job cuối ngày (UTC+7)'),
            (v_tenant_id, 'eod_job_cron', '0 22 * * *', 'Lịch cron mặc định 22:00 hằng ngày (Asia/Ho_Chi_Minh)'),
            (v_tenant_id, 'retroactive_edit_max_months', '1', 'Giới hạn tối đa số tháng được gửi yêu cầu sửa/hủy chứng từ quá khứ')
        ON CONFLICT (tenant_id, config_key) DO UPDATE
            SET config_value = EXCLUDED.config_value,
                description = EXCLUDED.description,
                updated_at = NOW();
    END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Table: daily_inventory_snapshots (NXT Daily Opening/Closing Snapshot)
-- ---------------------------------------------------------------------------
CREATE TABLE daily_inventory_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    snapshot_date DATE NOT NULL,
    opening_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    opening_value NUMERIC(15, 2) NOT NULL DEFAULT 0.00,
    inbound_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    inbound_value NUMERIC(15, 2) NOT NULL DEFAULT 0.00,
    outbound_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    outbound_value NUMERIC(15, 2) NOT NULL DEFAULT 0.00,
    closing_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    closing_value NUMERIC(15, 2) NOT NULL DEFAULT 0.00,
    unit_cost NUMERIC(15, 2) NOT NULL DEFAULT 0.00,
    is_dirty BOOLEAN NOT NULL DEFAULT FALSE,
    computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_daily_inventory_snapshots_key
        UNIQUE (tenant_id, warehouse_id, product_id, snapshot_date)
);

CREATE INDEX idx_daily_snapshots_dirty
    ON daily_inventory_snapshots (tenant_id, warehouse_id, snapshot_date ASC)
    WHERE is_dirty = TRUE;

CREATE INDEX idx_daily_snapshots_lookup
    ON daily_inventory_snapshots (tenant_id, warehouse_id, snapshot_date DESC, product_id);

ALTER TABLE daily_inventory_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE daily_inventory_snapshots FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_daily_inventory_snapshots ON daily_inventory_snapshots
    FOR ALL
    USING (
        tenant_id = inv_current_tenant_id()
        AND inv_is_active_member()
        AND (inv_current_warehouse_id() IS NULL OR warehouse_id = inv_current_warehouse_id())
    )
    WITH CHECK (
        tenant_id = inv_current_tenant_id()
        AND inv_is_active_member()
        AND (inv_current_warehouse_id() IS NULL OR warehouse_id = inv_current_warehouse_id())
    );

GRANT SELECT, INSERT, UPDATE, DELETE ON daily_inventory_snapshots TO connector_app;

-- ---------------------------------------------------------------------------
-- 3. Table: inventory_job_runs (EOD Job Execution Logs)
-- ---------------------------------------------------------------------------
CREATE TABLE inventory_job_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    warehouse_id UUID NULL REFERENCES warehouses(id) ON DELETE SET NULL,
    job_name VARCHAR(64) NOT NULL,
    schedule_window_tz VARCHAR(64) NOT NULL DEFAULT 'Asia/Ho_Chi_Minh (22:00-23:59)',
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    status VARCHAR(32) NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED_LOCKED')),
    products_recalculated INT NOT NULL DEFAULT 0,
    snapshots_upserted INT NOT NULL DEFAULT 0,
    triggered_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    error_message TEXT NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ NULL
);

CREATE INDEX idx_inventory_job_runs_recent
    ON inventory_job_runs (tenant_id, job_name, started_at DESC);

ALTER TABLE inventory_job_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_job_runs FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_inventory_job_runs ON inventory_job_runs
    FOR ALL
    USING (tenant_id = inv_current_tenant_id() AND inv_is_active_member())
    WITH CHECK (tenant_id = inv_current_tenant_id() AND inv_is_active_member());

GRANT SELECT, INSERT, UPDATE, DELETE ON inventory_job_runs TO connector_app;

-- ---------------------------------------------------------------------------
-- 4. Table: retroactive_approval_requests (<= 1 Month Past Edit/Cancel Queue)
-- ---------------------------------------------------------------------------
CREATE TABLE retroactive_approval_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    warehouse_id UUID NULL REFERENCES warehouses(id) ON DELETE SET NULL,
    entity_type VARCHAR(32) NOT NULL CHECK (entity_type IN ('INBOUND', 'OUTBOUND', 'ORDER')),
    entity_id UUID NOT NULL,
    entity_no VARCHAR(64) NOT NULL,
    document_date DATE NOT NULL,
    action_type VARCHAR(32) NOT NULL CHECK (action_type IN ('EDIT', 'CANCEL')),
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING_APPROVAL'
        CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'EXPIRED')),
    old_values JSONB NOT NULL DEFAULT '{}'::jsonb,
    new_values JSONB NOT NULL DEFAULT '{}'::jsonb,
    reason TEXT NOT NULL,
    approval_token_hash VARCHAR(128) NOT NULL,
    token_expires_at TIMESTAMPTZ NOT NULL,
    token_used_at TIMESTAMPTZ NULL,
    approver_email VARCHAR(255) NULL,
    requested_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    approved_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ NULL,
    rejection_reason TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_retroactive_requests_queue
    ON retroactive_approval_requests (tenant_id, status, created_at DESC);

CREATE INDEX idx_retroactive_requests_entity
    ON retroactive_approval_requests (tenant_id, entity_type, entity_id);

ALTER TABLE retroactive_approval_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE retroactive_approval_requests FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_retroactive_approval_requests ON retroactive_approval_requests
    FOR ALL
    USING (tenant_id = inv_current_tenant_id() AND inv_is_active_member())
    WITH CHECK (tenant_id = inv_current_tenant_id() AND inv_is_active_member());

GRANT SELECT, INSERT, UPDATE, DELETE ON retroactive_approval_requests TO connector_app;

-- ---------------------------------------------------------------------------
-- 5. RPC: End-of-Day WAC Recalculation & Daily NXT Snapshot (Idempotent + Advisory Lock)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_run_eod_wac_and_snapshot(
    p_target_date DATE DEFAULT NULL,
    p_from_date DATE DEFAULT NULL,
    p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_warehouse_id UUID := inv_current_warehouse_id();
    v_eff_wh_id UUID;
    v_end_date DATE := COALESCE(p_target_date, (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
    v_dirty_min_date DATE;
    v_start_date DATE;
    v_lock_acquired BOOLEAN;
    v_job_id UUID;
    v_prod RECORD;
    v_prev_snap RECORD;
    v_day DATE;
    v_running_qty NUMERIC(12, 2);
    v_running_cost NUMERIC(15, 2);
    v_open_qty NUMERIC(12, 2);
    v_open_val NUMERIC(15, 2);
    v_in_qty NUMERIC(12, 2);
    v_in_val NUMERIC(15, 2);
    v_out_qty NUMERIC(12, 2);
    v_out_val NUMERIC(15, 2);
    v_adj_qty NUMERIC(12, 2);
    v_close_qty NUMERIC(12, 2);
    v_close_val NUMERIC(15, 2);
    v_line RECORD;
    v_total_on_hand NUMERIC(12, 2);
    v_future_in NUMERIC(12, 2);
    v_future_out NUMERIC(12, 2);
    v_future_adj NUMERIC(12, 2);
    v_prod_count INT := 0;
    v_snap_count INT := 0;
BEGIN
    IF v_tenant_id IS NULL THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing tenant context.';
    END IF;

    IF NOT (
        inv_has_permission('inbound.confirm')
        OR inv_has_permission('nxt.view_cost')
        OR inv_has_permission('users.manage')
    ) THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing permission to run EOD WAC & NXT snapshot job.';
    END IF;

    -- Resolve target warehouse (default warehouse if session did not pin one)
    IF v_warehouse_id IS NOT NULL THEN
        v_eff_wh_id := v_warehouse_id;
    ELSE
        SELECT id INTO v_eff_wh_id
        FROM warehouses
        WHERE tenant_id = v_tenant_id AND is_active = TRUE
        ORDER BY is_default DESC, code ASC
        LIMIT 1;
    END IF;

    IF v_eff_wh_id IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND: No active warehouse found for tenant.';
    END IF;

    -- Advisory lock prevents duplicate/overlapping EOD runs for the same tenant & warehouse
    v_lock_acquired := pg_try_advisory_xact_lock(
        hashtext('binh_an_eod_wac_snapshot:' || v_tenant_id::text || ':' || v_eff_wh_id::text)
    );
    IF NOT v_lock_acquired THEN
        INSERT INTO inventory_job_runs (
            tenant_id, warehouse_id, job_name, start_date, end_date, status, triggered_by,
            details, finished_at
        ) VALUES (
            v_tenant_id, v_eff_wh_id, 'EOD_WAC_AND_NXT_SNAPSHOT', v_end_date, v_end_date,
            'SKIPPED_LOCKED', p_actor_id,
            jsonb_build_object('reason', 'Another EOD snapshot run holds the advisory lock'),
            NOW()
        )
        RETURNING id INTO v_job_id;

        RETURN jsonb_build_object(
            'job_run_id', v_job_id,
            'status', 'SKIPPED_LOCKED',
            'start_date', v_end_date,
            'end_date', v_end_date,
            'products_recalculated', 0,
            'snapshots_upserted', 0
        );
    END IF;

    -- Determine start date: earliest dirty snapshot date (or p_from_date), bounded by v_end_date
    SELECT MIN(snapshot_date) INTO v_dirty_min_date
    FROM daily_inventory_snapshots
    WHERE tenant_id = v_tenant_id
      AND warehouse_id = v_eff_wh_id
      AND is_dirty = TRUE
      AND snapshot_date <= v_end_date;

    v_start_date := COALESCE(
        LEAST(COALESCE(v_dirty_min_date, v_end_date), COALESCE(p_from_date, v_end_date)),
        v_end_date
    );
    IF v_start_date > v_end_date THEN
        v_start_date := v_end_date;
    END IF;

    INSERT INTO inventory_job_runs (
        tenant_id, warehouse_id, job_name, start_date, end_date, status, triggered_by
    ) VALUES (
        v_tenant_id, v_eff_wh_id, 'EOD_WAC_AND_NXT_SNAPSHOT', v_start_date, v_end_date, 'RUNNING', p_actor_id
    )
    RETURNING id INTO v_job_id;

    -- Step 1 & Step 2: Process products in deterministic product_id ASC order
    FOR v_prod IN
        SELECT p.id, p.default_cost, p.avg_cost_price
        FROM products p
        WHERE p.tenant_id = v_tenant_id
        ORDER BY p.id ASC
    LOOP
        v_prod_count := v_prod_count + 1;

        -- Find latest clean snapshot strictly BEFORE v_start_date
        SELECT closing_qty, closing_value, unit_cost
        INTO v_prev_snap
        FROM daily_inventory_snapshots
        WHERE tenant_id = v_tenant_id
          AND warehouse_id = v_eff_wh_id
          AND product_id = v_prod.id
          AND snapshot_date < v_start_date
          AND is_dirty = FALSE
        ORDER BY snapshot_date DESC
        LIMIT 1;

        IF FOUND THEN
            v_running_qty := COALESCE(v_prev_snap.closing_qty, 0);
            v_running_cost := COALESCE(NULLIF(v_prev_snap.unit_cost, 0), v_prod.default_cost, 0);
            v_open_val := COALESCE(v_prev_snap.closing_value, ROUND(v_running_qty * v_running_cost, 0));
        ELSE
            -- Derive baseline opening balance before v_start_date from current stock_balances minus confirmed movements >= v_start_date
            SELECT COALESCE(SUM(sb.on_hand_qty), 0)::numeric(12,2) INTO v_total_on_hand
            FROM stock_balances sb
            WHERE sb.tenant_id = v_tenant_id
              AND sb.warehouse_id = v_eff_wh_id
              AND sb.product_id = v_prod.id;

            SELECT COALESCE(SUM(di.qty), 0)::numeric(12,2) INTO v_future_in
            FROM inventory_documents d
            JOIN inventory_document_items di ON di.document_id = d.id
            WHERE d.tenant_id = v_tenant_id
              AND d.warehouse_id = v_eff_wh_id
              AND d.doc_status = 'CONFIRMED'
              AND d.doc_type IN ('INBOUND', 'RETURN_IN')
              AND di.condition = 'GOOD'
              AND di.product_id = v_prod.id
              AND d.doc_date >= v_start_date;

            SELECT COALESCE(SUM(di.qty), 0)::numeric(12,2) INTO v_future_out
            FROM inventory_documents d
            JOIN inventory_document_items di ON di.document_id = d.id
            WHERE d.tenant_id = v_tenant_id
              AND d.warehouse_id = v_eff_wh_id
              AND d.doc_status = 'CONFIRMED'
              AND d.doc_type IN ('OUTBOUND', 'DISPOSAL')
              AND di.condition = 'GOOD'
              AND di.product_id = v_prod.id
              AND d.doc_date >= v_start_date;

            SELECT COALESCE(SUM(
                CASE WHEN sm.movement_type = 'RETROACTIVE_COMPENSATION_EDIT' THEN sm.qty_delta ELSE 0 END
            ), 0)::numeric(12,2) INTO v_future_adj
            FROM stock_movements sm
            JOIN inventory_documents d ON d.id = sm.document_id
            WHERE sm.tenant_id = v_tenant_id
              AND sm.warehouse_id = v_eff_wh_id
              AND sm.product_id = v_prod.id
              AND sm.bucket = 'ON_HAND'
              AND d.doc_type = 'ADJUSTMENT'
              AND d.doc_date >= v_start_date;

            v_running_qty := GREATEST(0, ROUND(v_total_on_hand - v_future_in + v_future_out - v_future_adj, 2));
            v_running_cost := COALESCE(NULLIF(v_prod.avg_cost_price, 0), v_prod.default_cost, 0);
            v_open_val := ROUND(v_running_qty * v_running_cost, 0);
        END IF;

        -- Iterate day by day from v_start_date through v_end_date so closing(D) == opening(D+1)
        v_day := v_start_date;
        WHILE v_day <= v_end_date LOOP
            v_open_qty := v_running_qty;
            -- Preserve exact carried-forward opening_value from previous day's closing_value
            v_in_qty := 0;
            v_in_val := 0;
            v_out_qty := 0;
            v_adj_qty := 0;

            -- Step 1: Chronological inbound WAC recalculation for day v_day
            FOR v_line IN
                SELECT di.qty, COALESCE(di.unit_cost, v_prod.default_cost, 0) AS eff_cost
                FROM inventory_documents d
                JOIN inventory_document_items di ON di.document_id = d.id
                WHERE d.tenant_id = v_tenant_id
                  AND d.warehouse_id = v_eff_wh_id
                  AND d.doc_status = 'CONFIRMED'
                  AND d.doc_type IN ('INBOUND', 'RETURN_IN')
                  AND di.condition = 'GOOD'
                  AND di.product_id = v_prod.id
                  AND d.doc_date = v_day
                ORDER BY d.created_at ASC, di.id ASC
            LOOP
                IF (v_running_qty + v_line.qty) > 0 THEN
                    IF v_running_qty = 0 THEN
                        v_running_cost := ROUND(v_line.eff_cost, 0);
                    ELSE
                        v_running_cost := ROUND(
                            ((v_running_qty * v_running_cost) + (v_line.qty * v_line.eff_cost))
                            / (v_running_qty + v_line.qty),
                            0
                        );
                    END IF;
                END IF;
                v_running_qty := ROUND(v_running_qty + v_line.qty, 2);
                v_in_qty := ROUND(v_in_qty + v_line.qty, 2);
                v_in_val := ROUND(v_in_val + (v_line.qty * v_line.eff_cost), 0);
            END LOOP;

            -- Confirmed outbound for day v_day
            SELECT COALESCE(SUM(di.qty), 0)::numeric(12,2) INTO v_out_qty
            FROM inventory_documents d
            JOIN inventory_document_items di ON di.document_id = d.id
            WHERE d.tenant_id = v_tenant_id
              AND d.warehouse_id = v_eff_wh_id
              AND d.doc_status = 'CONFIRMED'
              AND d.doc_type IN ('OUTBOUND', 'DISPOSAL')
              AND di.condition = 'GOOD'
              AND di.product_id = v_prod.id
              AND d.doc_date = v_day;

            -- Compensating retroactive EDIT adjustment movements for day v_day
            -- (CANCEL adjustments offset already-cancelled original docs so they are not double-counted)
            SELECT COALESCE(SUM(sm.qty_delta), 0)::numeric(12,2) INTO v_adj_qty
            FROM stock_movements sm
            JOIN inventory_documents d ON d.id = sm.document_id
            WHERE sm.tenant_id = v_tenant_id
              AND sm.warehouse_id = v_eff_wh_id
              AND sm.product_id = v_prod.id
              AND sm.bucket = 'ON_HAND'
              AND sm.movement_type = 'RETROACTIVE_COMPENSATION_EDIT'
              AND d.doc_type = 'ADJUSTMENT'
              AND d.doc_status = 'CONFIRMED'
              AND d.doc_date = v_day;

            v_out_val := ROUND(v_out_qty * v_running_cost, 0);
            v_close_qty := GREATEST(0, ROUND(v_running_qty - v_out_qty + v_adj_qty, 2));
            v_close_val := ROUND(v_close_qty * v_running_cost, 0);

            -- Step 2: Idempotent snapshot upsert for day D (clears is_dirty = FALSE)
            INSERT INTO daily_inventory_snapshots (
                tenant_id, warehouse_id, product_id, snapshot_date,
                opening_qty, opening_value,
                inbound_qty, inbound_value,
                outbound_qty, outbound_value,
                closing_qty, closing_value,
                unit_cost, is_dirty, computed_at
            ) VALUES (
                v_tenant_id, v_eff_wh_id, v_prod.id, v_day,
                v_open_qty, v_open_val,
                v_in_qty, v_in_val,
                v_out_qty, v_out_val,
                v_close_qty, v_close_val,
                v_running_cost, FALSE, NOW()
            )
            ON CONFLICT (tenant_id, warehouse_id, product_id, snapshot_date)
            DO UPDATE SET
                opening_qty = EXCLUDED.opening_qty,
                opening_value = EXCLUDED.opening_value,
                inbound_qty = EXCLUDED.inbound_qty,
                inbound_value = EXCLUDED.inbound_value,
                outbound_qty = EXCLUDED.outbound_qty,
                outbound_value = EXCLUDED.outbound_value,
                closing_qty = EXCLUDED.closing_qty,
                closing_value = EXCLUDED.closing_value,
                unit_cost = EXCLUDED.unit_cost,
                is_dirty = FALSE,
                computed_at = NOW();

            v_snap_count := v_snap_count + 1;

            -- Carry closing(D) directly into opening(D+1)
            v_running_qty := v_close_qty;
            v_open_val := v_close_val;
            v_day := v_day + 1;
        END LOOP;

        -- Sync updated WAC back to products master
        UPDATE products
        SET avg_cost_price = v_running_cost,
            updated_at = NOW()
        WHERE id = v_prod.id AND tenant_id = v_tenant_id
          AND avg_cost_price IS DISTINCT FROM v_running_cost;
    END LOOP;

    -- Mark pending retroactive recalc jobs up to v_end_date as COMPLETED
    UPDATE cost_recalc_jobs
    SET status = 'COMPLETED',
        completed_at = NOW()
    WHERE tenant_id = v_tenant_id
      AND status IN ('QUEUED', 'RUNNING')
      AND effective_from_date >= v_start_date
      AND effective_from_date <= v_end_date;

    UPDATE inventory_job_runs
    SET status = 'COMPLETED',
        products_recalculated = v_prod_count,
        snapshots_upserted = v_snap_count,
        details = jsonb_build_object(
            'warehouse_id', v_eff_wh_id,
            'dirty_min_date', v_dirty_min_date,
            'recalculated_days', (v_end_date - v_start_date) + 1
        ),
        finished_at = NOW()
    WHERE id = v_job_id;

    RETURN jsonb_build_object(
        'job_run_id', v_job_id,
        'status', 'COMPLETED',
        'warehouse_id', v_eff_wh_id,
        'start_date', v_start_date,
        'end_date', v_end_date,
        'products_recalculated', v_prod_count,
        'snapshots_upserted', v_snap_count,
        'schedule_window_tz', 'Asia/Ho_Chi_Minh (22:00-23:59)'
    );
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. RPC: Create Retroactive Edit/Cancel Approval Request (Hard Block > 1 Month)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_create_retroactive_approval_request(
    p_entity_type VARCHAR,
    p_entity_id UUID,
    p_action_type VARCHAR,
    p_new_values JSONB,
    p_reason TEXT,
    p_token_hash VARCHAR,
    p_token_expires_at TIMESTAMPTZ,
    p_approver_email VARCHAR DEFAULT NULL,
    p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_role_code TEXT := COALESCE(inv_current_role_code(), 'WAREHOUSE_MANAGER');
    v_today_vn DATE := (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
    v_cutoff_date DATE := ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - INTERVAL '1 month')::date;
    v_doc RECORD;
    v_ord RECORD;
    v_entity_no VARCHAR(64);
    v_doc_date DATE;
    v_wh_id UUID;
    v_old_values JSONB;
    v_req_id UUID;
BEGIN
    IF v_tenant_id IS NULL THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing tenant context.';
    END IF;

    IF p_reason IS NULL OR btrim(p_reason) = '' THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Bắt buộc nhập lý do khi gửi yêu cầu sửa/hủy hồi tố.';
    END IF;

    IF p_entity_type NOT IN ('INBOUND', 'OUTBOUND', 'ORDER') THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Invalid entity_type %.', p_entity_type;
    END IF;

    IF p_action_type NOT IN ('EDIT', 'CANCEL') THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Invalid action_type %.', p_action_type;
    END IF;

    IF p_entity_type IN ('INBOUND', 'OUTBOUND') THEN
        SELECT d.*,
               COALESCE((
                   SELECT jsonb_agg(jsonb_build_object(
                       'id', di.id,
                       'product_id', di.product_id,
                       'qty', di.qty,
                       'unit_cost', di.unit_cost
                   ) ORDER BY di.id)
                   FROM inventory_document_items di WHERE di.document_id = d.id
               ), '[]'::jsonb) AS items_json
        INTO v_doc
        FROM inventory_documents d
        WHERE d.id = p_entity_id AND d.tenant_id = v_tenant_id;

        IF v_doc.id IS NULL THEN
            RAISE EXCEPTION 'NOT_FOUND: Chứng từ % không tồn tại.', p_entity_id;
        END IF;
        v_entity_no := v_doc.document_no;
        v_doc_date := v_doc.doc_date;
        v_wh_id := v_doc.warehouse_id;
        v_old_values := jsonb_build_object(
            'document_no', v_doc.document_no,
            'doc_type', v_doc.doc_type,
            'doc_status', v_doc.doc_status,
            'doc_date', v_doc.doc_date,
            'note', v_doc.note,
            'items', v_doc.items_json
        );
    ELSE
        SELECT o.* INTO v_ord
        FROM orders o
        WHERE o.id = p_entity_id AND o.tenant_id = v_tenant_id;

        IF v_ord.id IS NULL THEN
            RAISE EXCEPTION 'NOT_FOUND: Đơn hàng % không tồn tại.', p_entity_id;
        END IF;
        v_entity_no := v_ord.order_no;
        v_doc_date := v_ord.order_date;
        SELECT id INTO v_wh_id FROM warehouses WHERE tenant_id = v_tenant_id AND is_active = TRUE ORDER BY is_default DESC LIMIT 1;
        v_old_values := jsonb_build_object(
            'order_no', v_ord.order_no,
            'order_status', v_ord.order_status,
            'order_date', v_ord.order_date,
            'total_amount', v_ord.total_amount
        );
    END IF;

    -- HARD 1-MONTH GUARD: Reject any past transaction older than 1 month
    IF v_doc_date < v_cutoff_date THEN
        RAISE EXCEPTION 'RETROACTIVE_PERIOD_EXCEEDED: Không thể sửa/hủy chứng từ % ngày % vì đã quá thời hạn 1 tháng (giới hạn từ % đến %).',
            v_entity_no, v_doc_date, v_cutoff_date, v_today_vn;
    END IF;

    INSERT INTO retroactive_approval_requests (
        tenant_id, warehouse_id, entity_type, entity_id, entity_no, document_date,
        action_type, status, old_values, new_values, reason,
        approval_token_hash, token_expires_at, approver_email, requested_by
    ) VALUES (
        v_tenant_id, v_wh_id, p_entity_type, p_entity_id, v_entity_no, v_doc_date,
        p_action_type, 'PENDING_APPROVAL', v_old_values, COALESCE(p_new_values, '{}'::jsonb), btrim(p_reason),
        p_token_hash, p_token_expires_at, NULLIF(btrim(p_approver_email), ''), p_actor_id
    )
    RETURNING id INTO v_req_id;

    INSERT INTO inventory_audit_logs (
        tenant_id, user_id, user_role, action_type, entity_table, entity_id,
        old_values, new_values, reason
    ) VALUES (
        v_tenant_id, p_actor_id, v_role_code, 'RETROACTIVE_REQUEST_CREATED',
        'retroactive_approval_requests', v_req_id,
        v_old_values, COALESCE(p_new_values, '{}'::jsonb),
        btrim(p_reason)
    );

    RETURN jsonb_build_object(
        'id', v_req_id,
        'entity_type', p_entity_type,
        'entity_id', p_entity_id,
        'entity_no', v_entity_no,
        'document_date', v_doc_date,
        'action_type', p_action_type,
        'status', 'PENDING_APPROVAL',
        'old_values', v_old_values,
        'new_values', COALESCE(p_new_values, '{}'::jsonb),
        'reason', btrim(p_reason),
        'approver_email', NULLIF(btrim(p_approver_email), ''),
        'token_expires_at', p_token_expires_at
    );
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. RPC: Review (Approve/Reject) Retroactive Request -> Compensating Entry + Mark is_dirty
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_review_retroactive_approval_request(
    p_request_id UUID,
    p_decision VARCHAR,
    p_actor_id UUID DEFAULT NULL,
    p_token_hash VARCHAR DEFAULT NULL,
    p_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_role_code TEXT := COALESCE(inv_current_role_code(), 'OWNER');
    v_cutoff_date DATE := ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - INTERVAL '1 month')::date;
    v_req RECORD;
    v_required_perm TEXT;
    v_comp_doc_id UUID;
    v_comp_doc_no VARCHAR(50);
    v_item RECORD;
    v_bal RECORD;
    v_delta NUMERIC(12, 2);
    v_new_qty NUMERIC(12, 2);
    v_affected_prods UUID[] := ARRAY[]::UUID[];
    v_pid UUID;
    v_dirty_marked INT := 0;
BEGIN
    SELECT * INTO v_req
    FROM retroactive_approval_requests
    WHERE id = p_request_id AND tenant_id = v_tenant_id
    FOR UPDATE;

    IF v_req.id IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND: Yêu cầu duyệt hồi tố % không tồn tại.', p_request_id;
    END IF;

    v_required_perm := CASE v_req.entity_type
        WHEN 'INBOUND' THEN 'inbound.cancel_approve'
        WHEN 'OUTBOUND' THEN 'outbound.cancel_approve'
        ELSE 'orders.cancel_approve'
    END;

    IF NOT inv_has_permission(v_required_perm) THEN
        RAISE EXCEPTION 'FORBIDDEN: Thiếu quyền % để duyệt yêu cầu sửa/hủy hồi tố.', v_required_perm;
    END IF;

    IF v_req.status <> 'PENDING_APPROVAL' THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Yêu cầu % đã được xử lý ở trạng thái %.', p_request_id, v_req.status;
    END IF;

    -- Verify one-time token when reviewing via email approval link
    IF p_token_hash IS NOT NULL AND btrim(p_token_hash) <> '' THEN
        IF v_req.token_used_at IS NOT NULL OR v_req.approval_token_hash <> p_token_hash THEN
            RAISE EXCEPTION 'APPROVAL_TOKEN_INVALID: Token phê duyệt 1 lần không hợp lệ hoặc đã sử dụng.';
        END IF;
        IF v_req.token_expires_at < NOW() THEN
            UPDATE retroactive_approval_requests SET status = 'EXPIRED', updated_at = NOW() WHERE id = v_req.id;
            RAISE EXCEPTION 'APPROVAL_TOKEN_EXPIRED: Liên kết phê duyệt đã hết hạn.';
        END IF;
    END IF;

    IF upper(p_decision) = 'REJECT' THEN
        UPDATE retroactive_approval_requests
        SET status = 'REJECTED',
            rejection_reason = COALESCE(NULLIF(btrim(p_note), ''), 'Người duyệt từ chối yêu cầu hồi tố'),
            approved_by = p_actor_id,
            approved_at = NOW(),
            token_used_at = NOW(),
            updated_at = NOW()
        WHERE id = v_req.id;

        INSERT INTO inventory_audit_logs (
            tenant_id, user_id, user_role, action_type, entity_table, entity_id,
            old_values, new_values, reason
        ) VALUES (
            v_tenant_id, p_actor_id, v_role_code, 'RETROACTIVE_REQUEST_REJECTED',
            'retroactive_approval_requests', v_req.id,
            jsonb_build_object('status', 'PENDING_APPROVAL'),
            jsonb_build_object('status', 'REJECTED'),
            COALESCE(NULLIF(btrim(p_note), ''), 'Từ chối yêu cầu hồi tố')
        );

        RETURN jsonb_build_object(
            'id', v_req.id,
            'status', 'REJECTED',
            'entity_no', v_req.entity_no,
            'dirty_from_date', NULL
        );
    END IF;

    IF upper(p_decision) <> 'APPROVE' THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Decision must be APPROVE or REJECT.';
    END IF;

    -- Re-check <= 1-month guard at approval time
    IF v_req.document_date < v_cutoff_date THEN
        RAISE EXCEPTION 'RETROACTIVE_PERIOD_EXCEEDED: Chứng từ % ngày % đã vượt quá giới hạn 1 tháng.',
            v_req.entity_no, v_req.document_date;
    END IF;

    -- Apply immutable compensating entry for INBOUND / OUTBOUND documents
    IF v_req.entity_type IN ('INBOUND', 'OUTBOUND') THEN
        v_comp_doc_no := 'DC-' || to_char(CURRENT_DATE, 'YYYYMMDD') || '-' || SUBSTRING(v_req.id::text FROM 1 FOR 6);

        INSERT INTO inventory_documents (
            tenant_id, document_no, doc_type, doc_status, warehouse_id,
            ref_document_id, doc_date, note, created_by, approved_by, approved_at
        ) VALUES (
            v_tenant_id, v_comp_doc_no, 'ADJUSTMENT', 'CONFIRMED', v_req.warehouse_id,
            v_req.entity_id, v_req.document_date,
            'Bút toán bù trừ bất biến cho yêu cầu ' || v_req.action_type || ' chứng từ ' || v_req.entity_no || ': ' || v_req.reason,
            p_actor_id, p_actor_id, NOW()
        )
        RETURNING id INTO v_comp_doc_id;

        FOR v_item IN
            SELECT di.*
            FROM inventory_document_items di
            WHERE di.document_id = v_req.entity_id AND di.tenant_id = v_tenant_id
            ORDER BY di.product_id ASC, di.id ASC
        LOOP
            v_affected_prods := array_append(v_affected_prods, v_item.product_id);

            -- Determine compensating delta on ON_HAND:
            -- CANCEL INBOUND -> -qty; CANCEL OUTBOUND -> +qty;
            -- EDIT qty (optional new_values->>'qty') -> (new_qty - old_qty) for INBOUND, (old_qty - new_qty) for OUTBOUND
            IF v_req.action_type = 'CANCEL' THEN
                v_delta := CASE WHEN v_req.entity_type = 'INBOUND' THEN -v_item.qty ELSE v_item.qty END;
            ELSIF (v_req.new_values ? 'qty') AND NULLIF(v_req.new_values ->> 'qty', '') IS NOT NULL THEN
                v_delta := CASE
                    WHEN v_req.entity_type = 'INBOUND' THEN ROUND((v_req.new_values ->> 'qty')::numeric - v_item.qty, 2)
                    ELSE ROUND(v_item.qty - (v_req.new_values ->> 'qty')::numeric, 2)
                END;
            ELSE
                v_delta := 0;
            END IF;

            IF v_delta <> 0 THEN
                INSERT INTO stock_balances (tenant_id, warehouse_id, product_id, location_id, on_hand_qty, reserved_qty, damaged_qty)
                VALUES (v_tenant_id, v_req.warehouse_id, v_item.product_id, v_item.location_id, 0, 0, 0)
                ON CONFLICT (warehouse_id, product_id, location_id) DO NOTHING;

                SELECT * INTO v_bal
                FROM stock_balances
                WHERE warehouse_id = v_req.warehouse_id
                  AND product_id = v_item.product_id
                  AND location_id = v_item.location_id
                FOR UPDATE;

                v_new_qty := GREATEST(0, ROUND(COALESCE(v_bal.on_hand_qty, 0) + v_delta, 2));

                UPDATE stock_balances
                SET on_hand_qty = v_new_qty,
                    version = version + 1,
                    updated_at = NOW()
                WHERE id = v_bal.id;

                INSERT INTO stock_movements (
                    tenant_id, warehouse_id, location_id, product_id, document_id,
                    movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
                ) VALUES (
                    v_tenant_id, v_req.warehouse_id, v_item.location_id, v_item.product_id, v_comp_doc_id,
                    'RETROACTIVE_COMPENSATION_' || v_req.action_type, 'ON_HAND',
                    v_delta, v_item.unit_cost, v_new_qty, p_actor_id
                );
            END IF;
        END LOOP;

        IF v_req.action_type = 'CANCEL' THEN
            PERFORM set_config('app.inv_rpc_bypass_guard', 'true', true);
            UPDATE inventory_documents
            SET doc_status = 'CANCELLED',
                note = COALESCE(note, '') || ' [Hủy hồi tố đã duyệt: ' || v_comp_doc_no || ']'
            WHERE id = v_req.entity_id AND tenant_id = v_tenant_id;
            PERFORM set_config('app.inv_rpc_bypass_guard', 'false', true);
        ELSIF (v_req.new_values ? 'unit_cost') AND NULLIF(v_req.new_values ->> 'unit_cost', '') IS NOT NULL THEN
            -- Update unit_cost on inbound document item for chronological EOD WAC recalculation
            UPDATE inventory_document_items
            SET unit_cost = ROUND((v_req.new_values ->> 'unit_cost')::numeric, 2)
            WHERE document_id = v_req.entity_id AND tenant_id = v_tenant_id;
        END IF;
    ELSE
        -- ORDER retroactive cancel/edit
        SELECT array_agg(DISTINCT oi.product_id) INTO v_affected_prods
        FROM order_items oi
        WHERE oi.order_id = v_req.entity_id AND oi.tenant_id = v_tenant_id;

        IF v_req.action_type = 'CANCEL' THEN
            PERFORM set_config('app.inv_rpc_bypass_guard', 'true', true);
            UPDATE orders
            SET order_status = 'CANCELLED',
                cancel_reason = v_req.reason
            WHERE id = v_req.entity_id AND tenant_id = v_tenant_id;
            PERFORM set_config('app.inv_rpc_bypass_guard', 'false', true);
        END IF;
    END IF;

    -- Mark daily_inventory_snapshots is_dirty = TRUE from v_req.document_date onward for affected products
    IF v_req.warehouse_id IS NOT NULL THEN
        UPDATE daily_inventory_snapshots
        SET is_dirty = TRUE
        WHERE tenant_id = v_tenant_id
          AND warehouse_id = v_req.warehouse_id
          AND snapshot_date >= v_req.document_date;
        GET DIAGNOSTICS v_dirty_marked = ROW_COUNT;

        -- Ensure at least one dirty snapshot marker exists on v_req.document_date so EOD job starts there
        IF v_affected_prods IS NOT NULL THEN
            FOREACH v_pid IN ARRAY v_affected_prods LOOP
                INSERT INTO daily_inventory_snapshots (
                    tenant_id, warehouse_id, product_id, snapshot_date, is_dirty
                ) VALUES (
                    v_tenant_id, v_req.warehouse_id, v_pid, v_req.document_date, TRUE
                )
                ON CONFLICT (tenant_id, warehouse_id, product_id, snapshot_date)
                DO UPDATE SET is_dirty = TRUE;
                v_dirty_marked := v_dirty_marked + 1;
            END LOOP;
        END IF;
    END IF;

    -- Queue retroactive recalculation job for 22:00-23:59 EOD execution
    INSERT INTO cost_recalc_jobs (tenant_id, trigger_document_id, effective_from_date, status, requested_by, reason)
    VALUES (
        v_tenant_id,
        CASE WHEN v_req.entity_type IN ('INBOUND', 'OUTBOUND') THEN v_req.entity_id ELSE NULL END,
        v_req.document_date,
        'QUEUED',
        p_actor_id,
        'Đã duyệt yêu cầu hồi tố ' || v_req.entity_no || ' — chờ job cuối ngày 22:00-23:59 UTC+7'
    );

    UPDATE retroactive_approval_requests
    SET status = 'APPROVED',
        approved_by = p_actor_id,
        approved_at = NOW(),
        token_used_at = NOW(),
        updated_at = NOW()
    WHERE id = v_req.id;

    INSERT INTO inventory_audit_logs (
        tenant_id, user_id, user_role, action_type, entity_table, entity_id,
        old_values, new_values, reason
    ) VALUES (
        v_tenant_id, p_actor_id, v_role_code, 'RETROACTIVE_REQUEST_APPROVED',
        'retroactive_approval_requests', v_req.id,
        v_req.old_values,
        jsonb_build_object(
            'status', 'APPROVED',
            'compensating_document_id', v_comp_doc_id,
            'compensating_document_no', v_comp_doc_no,
            'dirty_from_date', v_req.document_date,
            'new_values', v_req.new_values
        ),
        COALESCE(NULLIF(btrim(p_note), ''), v_req.reason)
    );

    RETURN jsonb_build_object(
        'id', v_req.id,
        'status', 'APPROVED',
        'entity_no', v_req.entity_no,
        'compensating_document_id', v_comp_doc_id,
        'compensating_document_no', v_comp_doc_no,
        'dirty_from_date', v_req.document_date,
        'dirty_snapshots_marked', v_dirty_marked
    );
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. RPC: Read Daily NXT Snapshots (Strictly masks cost/value columns without nxt.view_cost)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_get_daily_snapshots(
    p_from DATE DEFAULT NULL,
    p_to DATE DEFAULT NULL,
    p_sku_q TEXT DEFAULT NULL
)
RETURNS TABLE (
    id UUID,
    snapshot_date DATE,
    warehouse_id UUID,
    product_id UUID,
    sku_code VARCHAR,
    width_cm NUMERIC,
    product_name VARCHAR,
    unit VARCHAR,
    opening_qty NUMERIC,
    opening_value NUMERIC,
    inbound_qty NUMERIC,
    inbound_value NUMERIC,
    outbound_qty NUMERIC,
    outbound_value NUMERIC,
    closing_qty NUMERIC,
    closing_value NUMERIC,
    unit_cost NUMERIC,
    is_dirty BOOLEAN,
    computed_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_warehouse_id UUID := inv_current_warehouse_id();
    v_can_view_cost BOOLEAN := inv_has_permission('nxt.view_cost');
BEGIN
    IF NOT inv_has_permission('nxt.view_qty') THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing nxt.view_qty permission.';
    END IF;

    RETURN QUERY
    SELECT
        s.id,
        s.snapshot_date,
        s.warehouse_id,
        s.product_id,
        p.sku_code,
        p.width_cm,
        p.name AS product_name,
        p.unit,
        s.opening_qty,
        CASE WHEN v_can_view_cost THEN s.opening_value ELSE NULL END AS opening_value,
        s.inbound_qty,
        CASE WHEN v_can_view_cost THEN s.inbound_value ELSE NULL END AS inbound_value,
        s.outbound_qty,
        CASE WHEN v_can_view_cost THEN s.outbound_value ELSE NULL END AS outbound_value,
        s.closing_qty,
        CASE WHEN v_can_view_cost THEN s.closing_value ELSE NULL END AS closing_value,
        CASE WHEN v_can_view_cost THEN s.unit_cost ELSE NULL END AS unit_cost,
        s.is_dirty,
        s.computed_at
    FROM daily_inventory_snapshots s
    JOIN products p ON p.id = s.product_id
    WHERE s.tenant_id = v_tenant_id
      AND (v_warehouse_id IS NULL OR s.warehouse_id = v_warehouse_id)
      AND (p_from IS NULL OR s.snapshot_date >= p_from)
      AND (p_to IS NULL OR s.snapshot_date <= p_to)
      AND (
          p_sku_q IS NULL OR btrim(p_sku_q) = ''
          OR p.sku_code ILIKE '%' || btrim(p_sku_q) || '%'
          OR p.name ILIKE '%' || btrim(p_sku_q) || '%'
      )
    ORDER BY s.snapshot_date DESC, p.sku_code ASC, COALESCE(p.width_cm, 0) ASC;
END;
$$;

GRANT EXECUTE ON FUNCTION rpc_run_eod_wac_and_snapshot(DATE, DATE, UUID) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_create_retroactive_approval_request(VARCHAR, UUID, VARCHAR, JSONB, TEXT, VARCHAR, TIMESTAMPTZ, VARCHAR, UUID) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_review_retroactive_approval_request(UUID, VARCHAR, UUID, VARCHAR, TEXT) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_get_daily_snapshots(DATE, DATE, TEXT) TO connector_app;
