-- Migration 0008: Inventory FORCE RLS, Supabase JWT Fallback, warehouse_id Isolation,
-- RBAC Permission Helpers, Immutability Triggers & Atomic RPCs.
-- Enforces:
-- 1. FORCE ROW LEVEL SECURITY across all 20 inventory tables (compatible with connector_app NOBYPASSRLS)
-- 2. Tenant isolation via COALESCE(app.current_tenant_id, request.jwt.claims ->> 'org_id')
-- 3. Warehouse isolation via inv_current_warehouse_id() on warehouse-scoped tables & RPCs
-- 4. Atomic permission evaluation (inv_has_permission) + real-time session_version revocation check
-- 5. Cost hiding (nxt.view_cost) at DB view & RPC layer for SALES / WAREHOUSE_STAFF
-- 6. State-transition guards (only NEW docs/orders can be edited/deleted directly without *_approve)
-- 7. Deadlock-free locking (ORDER BY product_id ASC) + idempotency in rpc_confirm_inbound_receipt
-- 8. Leftover fabric return pricing (default_cost), hard-delete product guard, refund guard & async recalc queue

-- ---------------------------------------------------------------------------
-- 1. Context Helper Functions (connector-platform session settings + Supabase JWT fallback)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inv_current_tenant_id()
RETURNS UUID
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    v_setting TEXT := NULLIF(current_setting('app.current_tenant_id', true), '');
    v_claims_raw TEXT;
    v_claims JSONB;
    v_org TEXT;
BEGIN
    IF v_setting IS NOT NULL THEN
        RETURN v_setting::uuid;
    END IF;

    v_claims_raw := NULLIF(current_setting('request.jwt.claims', true), '');
    IF v_claims_raw IS NOT NULL THEN
        v_claims := v_claims_raw::jsonb;
        v_org := COALESCE(
            NULLIF(v_claims ->> 'org_id', ''),
            NULLIF(v_claims ->> 'tenant_id', '')
        );
        IF v_org IS NOT NULL THEN
            RETURN v_org::uuid;
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION inv_current_warehouse_id()
RETURNS UUID
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    v_setting TEXT := NULLIF(current_setting('app.current_warehouse_id', true), '');
    v_claims_raw TEXT;
    v_wh TEXT;
BEGIN
    IF v_setting IS NOT NULL THEN
        RETURN v_setting::uuid;
    END IF;

    v_claims_raw := NULLIF(current_setting('request.jwt.claims', true), '');
    IF v_claims_raw IS NOT NULL THEN
        v_wh := NULLIF(v_claims_raw::jsonb ->> 'warehouse_id', '');
        IF v_wh IS NOT NULL THEN
            RETURN v_wh::uuid;
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION inv_current_user_id()
RETURNS UUID
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    v_setting TEXT := NULLIF(current_setting('app.current_user_id', true), '');
    v_claims_raw TEXT;
    v_sub TEXT;
BEGIN
    IF v_setting IS NOT NULL THEN
        RETURN v_setting::uuid;
    END IF;

    v_claims_raw := NULLIF(current_setting('request.jwt.claims', true), '');
    IF v_claims_raw IS NOT NULL THEN
        v_sub := NULLIF(v_claims_raw::jsonb ->> 'sub', '');
        IF v_sub IS NOT NULL THEN
            RETURN v_sub::uuid;
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION inv_current_role_code()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    v_setting TEXT := NULLIF(current_setting('app.current_user_role', true), '');
    v_claims_raw TEXT;
    v_claim_role TEXT;
    v_user_id UUID := inv_current_user_id();
    v_tenant_id UUID := inv_current_tenant_id();
    v_db_role TEXT;
BEGIN
    IF v_setting IS NOT NULL THEN
        RETURN v_setting;
    END IF;

    IF v_user_id IS NOT NULL AND v_tenant_id IS NOT NULL THEN
        SELECT r.code INTO v_db_role
        FROM inventory_users u
        JOIN roles r ON r.id = u.role_id
        WHERE (u.id = v_user_id OR u.auth_user_id = v_user_id)
          AND u.tenant_id = v_tenant_id
          AND u.status = 'ACTIVE'
        LIMIT 1;
        IF v_db_role IS NOT NULL THEN
            RETURN v_db_role;
        END IF;
    END IF;

    v_claims_raw := NULLIF(current_setting('request.jwt.claims', true), '');
    IF v_claims_raw IS NOT NULL THEN
        v_claim_role := NULLIF(v_claims_raw::jsonb ->> 'user_role', '');
        IF v_claim_role IS NOT NULL THEN
            RETURN v_claim_role;
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

-- Checks whether current user holds an atomic permission code AND their session_version is still current.
CREATE OR REPLACE FUNCTION inv_has_permission(p_perm_code TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_user_id UUID := inv_current_user_id();
    v_role_code TEXT := NULLIF(current_setting('app.current_user_role', true), '');
    v_claimed_session_ver INT := NULLIF(current_setting('app.current_session_version', true), '')::int;
    v_user RECORD;
    v_allowed BOOLEAN := FALSE;
BEGIN
    IF v_tenant_id IS NULL THEN
        RETURN FALSE;
    END IF;

    IF v_user_id IS NOT NULL THEN
        SELECT u.id, u.role_id, u.status, u.session_version, r.code AS role_code
        INTO v_user
        FROM inventory_users u
        JOIN roles r ON r.id = u.role_id
        WHERE (u.id = v_user_id OR u.auth_user_id = v_user_id)
          AND u.tenant_id = v_tenant_id
        LIMIT 1;

        IF v_user.id IS NOT NULL THEN
            IF v_user.status <> 'ACTIVE' THEN
                RETURN FALSE;
            END IF;

            IF v_claimed_session_ver IS NOT NULL AND v_user.session_version <> v_claimed_session_ver THEN
                RETURN FALSE; -- Real-time session revocation when role/status changes
            END IF;

            SELECT EXISTS (
                SELECT 1 FROM role_permissions rp
                WHERE rp.tenant_id = v_tenant_id
                  AND rp.role_id = v_user.role_id
                  AND rp.permission_code = p_perm_code
            ) INTO v_allowed;
            RETURN v_allowed;
        END IF;
    END IF;

    v_role_code := COALESCE(v_role_code, inv_current_role_code());
    IF v_role_code IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1
            FROM roles r
            JOIN role_permissions rp ON rp.role_id = r.id
            WHERE r.tenant_id = v_tenant_id
              AND r.code = v_role_code
              AND rp.permission_code = p_perm_code
        ) INTO v_allowed;
        RETURN v_allowed;
    END IF;

    RETURN FALSE;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Enable & FORCE RLS on all 20 inventory tables + GRANT to connector_app
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    tbl TEXT;
    inv_tenant_only_tables TEXT[] := ARRAY[
        'sys_config',
        'roles',
        'role_permissions',
        'inventory_users',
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
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format(
            'CREATE POLICY %I ON %I FOR ALL
             USING (tenant_id = inv_current_tenant_id())
             WITH CHECK (tenant_id = inv_current_tenant_id())',
            'tenant_isolation_' || tbl,
            tbl
        );
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO connector_app', tbl);
    END LOOP;

    FOREACH tbl IN ARRAY inv_warehouse_scoped_tables LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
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
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO connector_app', tbl);
    END LOOP;
END
$$;

-- permissions catalog is shared read-only across tenants
ALTER TABLE permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE permissions FORCE ROW LEVEL SECURITY;
CREATE POLICY permissions_read_all ON permissions FOR SELECT USING (true);
GRANT SELECT ON permissions TO connector_app;

-- ---------------------------------------------------------------------------
-- 3. Views Hiding Cost Columns (Defense-in-Depth for SALES & WAREHOUSE_STAFF)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW v_products_public AS
SELECT
    p.id,
    p.tenant_id,
    p.sku_code,
    p.width_cm,
    p.raw_spec_label,
    p.name,
    p.item_type,
    p.category,
    p.fabric_group,
    p.color_code,
    p.color_name,
    p.color_hex,
    p.composition,
    p.description,
    p.pack_spec,
    p.unit,
    p.default_location_id,
    sl.location_code,
    p.min_stock_qty,
    p.sale_price,
    p.attributes,
    p.status,
    p.version,
    p.created_at,
    p.updated_at
FROM products p
LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id;

GRANT SELECT ON v_products_public TO connector_app;

-- ---------------------------------------------------------------------------
-- 4. Triggers: Immutability, User Soft-Lock & Session Bump, State Guards
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_prevent_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'Immutable ledger table % forbids % operations.', TG_TABLE_NAME, TG_OP;
END;
$$;

CREATE TRIGGER no_update_delete_stock_movements
    BEFORE UPDATE OR DELETE ON stock_movements
    FOR EACH ROW EXECUTE FUNCTION trg_prevent_ledger_mutation();

CREATE TRIGGER no_update_delete_inventory_audit_logs
    BEFORE UPDATE OR DELETE ON inventory_audit_logs
    FOR EACH ROW EXECUTE FUNCTION trg_prevent_ledger_mutation();

-- Never hard-delete staff users (preserves order/document history); bump session_version on role/status change
CREATE OR REPLACE FUNCTION trg_inventory_user_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'USER_HARD_DELETE_FORBIDDEN: Lock user account instead of deleting.';
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF NEW.role_id IS DISTINCT FROM OLD.role_id OR NEW.status IS DISTINCT FROM OLD.status THEN
            NEW.session_version := OLD.session_version + 1;
        END IF;
        NEW.version := OLD.version + 1;
        NEW.updated_at := NOW();
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_inventory_users_lifecycle
    BEFORE UPDATE OR DELETE ON inventory_users
    FOR EACH ROW EXECUTE FUNCTION trg_inventory_user_guard();

-- State transition guard for inventory_documents:
-- Direct UPDATE/DELETE allowed only when doc_status = 'NEW' unless caller holds *_cancel_approve / RPC internal flag.
CREATE OR REPLACE FUNCTION trg_inventory_doc_state_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_bypass TEXT := current_setting('app.inv_rpc_bypass_guard', true);
    v_approve_perm TEXT;
BEGIN
    IF v_bypass = 'true' THEN
        IF TG_OP = 'UPDATE' THEN
            NEW.version := OLD.version + 1;
            NEW.updated_at := NOW();
        END IF;
        RETURN COALESCE(NEW, OLD);
    END IF;

    IF OLD.doc_status <> 'NEW' THEN
        v_approve_perm := CASE
            WHEN OLD.doc_type IN ('INBOUND', 'RETURN_IN') THEN 'inbound.cancel_approve'
            ELSE 'outbound.cancel_approve'
        END;

        IF NOT inv_has_permission(v_approve_perm) THEN
            RAISE EXCEPTION 'STATE_GUARD_VIOLATION: Document % in status % cannot be directly % without % permission.',
                OLD.document_no, OLD.doc_status, TG_OP, v_approve_perm;
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        NEW.version := OLD.version + 1;
        NEW.updated_at := NOW();
        RETURN NEW;
    END IF;
    RETURN OLD;
END;
$$;

CREATE TRIGGER trg_inventory_documents_state_guard
    BEFORE UPDATE OR DELETE ON inventory_documents
    FOR EACH ROW EXECUTE FUNCTION trg_inventory_doc_state_guard();

-- State transition guard for orders
CREATE OR REPLACE FUNCTION trg_order_state_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_bypass TEXT := current_setting('app.inv_rpc_bypass_guard', true);
BEGIN
    IF v_bypass = 'true' THEN
        IF TG_OP = 'UPDATE' THEN
            NEW.version := OLD.version + 1;
            NEW.updated_at := NOW();
        END IF;
        RETURN COALESCE(NEW, OLD);
    END IF;

    IF OLD.order_status <> 'NEW' THEN
        IF NOT inv_has_permission('orders.cancel_approve') THEN
            RAISE EXCEPTION 'STATE_GUARD_VIOLATION: Order % in status % cannot be directly % without orders.cancel_approve.',
                OLD.order_no, OLD.order_status, TG_OP;
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        NEW.version := OLD.version + 1;
        NEW.updated_at := NOW();
        RETURN NEW;
    END IF;
    RETURN OLD;
END;
$$;

CREATE TRIGGER trg_orders_state_guard
    BEFORE UPDATE OR DELETE ON orders
    FOR EACH ROW EXECUTE FUNCTION trg_order_state_guard();

-- ---------------------------------------------------------------------------
-- 5. Atomic Stored Procedures (RPCs) with tenant_id + warehouse_id enforcement
-- ---------------------------------------------------------------------------

-- 5.1. Confirm Inbound Receipt (Idempotent + Deadlock-Free ORDER BY product_id ASC + 100% supplier qty + WAC)
CREATE OR REPLACE FUNCTION rpc_confirm_inbound_receipt(
    p_doc_id UUID,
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
    v_doc RECORD;
    v_item RECORD;
    v_prod RECORD;
    v_bal RECORD;
    v_old_qty NUMERIC(12, 2);
    v_old_cost NUMERIC(15, 2);
    v_eff_cost NUMERIC(15, 2);
    v_new_qty NUMERIC(12, 2);
    v_new_avg NUMERIC(15, 2);
BEGIN
    IF NOT inv_has_permission('inbound.confirm') THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing inbound.confirm permission.';
    END IF;

    SELECT * INTO v_doc
    FROM inventory_documents
    WHERE id = p_doc_id AND tenant_id = v_tenant_id
    FOR UPDATE;

    IF v_doc.id IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND: Inbound receipt % not found.', p_doc_id;
    END IF;

    IF v_warehouse_id IS NOT NULL AND v_doc.warehouse_id <> v_warehouse_id THEN
        RAISE EXCEPTION 'FORBIDDEN_WAREHOUSE: Document % belongs to another warehouse.', p_doc_id;
    END IF;

    IF v_doc.doc_type NOT IN ('INBOUND', 'RETURN_IN') THEN
        RAISE EXCEPTION 'INVALID_DOC_TYPE: Expected INBOUND or RETURN_IN.';
    END IF;

    -- Idempotency guarantee (UT-TX-02): if already CONFIRMED, return without double-posting
    IF v_doc.doc_status = 'CONFIRMED' THEN
        RETURN jsonb_build_object(
            'document_id', v_doc.id,
            'status', 'CONFIRMED',
            'idempotent_replay', true
        );
    END IF;

    IF v_doc.doc_status NOT IN ('NEW', 'PENDING') THEN
        RAISE EXCEPTION 'INVALID_STATUS: Cannot confirm receipt in status %.', v_doc.doc_status;
    END IF;

    -- Lock products and stock_balances strictly in ORDER BY product_id ASC to prevent deadlocks (UT-TX-01)
    FOR v_item IN
        SELECT *
        FROM inventory_document_items
        WHERE document_id = p_doc_id AND tenant_id = v_tenant_id
        ORDER BY product_id ASC, id ASC
    LOOP
        SELECT * INTO v_prod
        FROM products
        WHERE id = v_item.product_id AND tenant_id = v_tenant_id
        FOR UPDATE;

        -- Ensure stock_balances row exists and lock it
        INSERT INTO stock_balances (tenant_id, warehouse_id, product_id, location_id, on_hand_qty, reserved_qty, damaged_qty)
        VALUES (v_tenant_id, v_doc.warehouse_id, v_item.product_id, v_item.location_id, 0, 0, 0)
        ON CONFLICT (warehouse_id, product_id, location_id) DO NOTHING;

        SELECT * INTO v_bal
        FROM stock_balances
        WHERE warehouse_id = v_doc.warehouse_id
          AND product_id = v_item.product_id
          AND location_id = v_item.location_id
        FOR UPDATE;

        -- Leftover fabric return ALWAYS uses SKU default_cost (Decision 29/12/2026 / UT-COST-02)
        IF v_doc.doc_type = 'RETURN_IN' OR v_doc.is_leftover_return THEN
            v_eff_cost := v_prod.default_cost;
        ELSE
            v_eff_cost := COALESCE(v_item.unit_cost, v_prod.default_cost);
        END IF;

        IF v_item.condition = 'DAMAGED' THEN
            UPDATE stock_balances
            SET damaged_qty = ROUND(damaged_qty + v_item.qty, 2),
                version = version + 1,
                updated_at = NOW()
            WHERE id = v_bal.id;

            INSERT INTO stock_movements (
                tenant_id, warehouse_id, location_id, product_id, roll_id, document_id,
                movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
            ) VALUES (
                v_tenant_id, v_doc.warehouse_id, v_item.location_id, v_item.product_id, v_item.roll_id, p_doc_id,
                v_doc.doc_type::text, 'DAMAGED', v_item.qty, v_eff_cost, ROUND(v_bal.damaged_qty + v_item.qty, 2), p_actor_id
            );
        ELSE
            -- Weighted Average Cost (100% of supplier qty, zero automatic 3% deduction)
            v_old_qty := v_bal.on_hand_qty;
            v_old_cost := COALESCE(NULLIF(v_prod.avg_cost_price, 0), v_prod.default_cost);
            v_new_qty := ROUND(v_old_qty + v_item.qty, 2);

            IF v_new_qty > 0 THEN
                v_new_avg := ROUND(((v_old_qty * v_old_cost) + (v_item.qty * v_eff_cost)) / v_new_qty, 0);
            ELSE
                v_new_avg := v_eff_cost;
            END IF;

            UPDATE stock_balances
            SET on_hand_qty = v_new_qty,
                version = version + 1,
                updated_at = NOW()
            WHERE id = v_bal.id;

            UPDATE products
            SET avg_cost_price = v_new_avg,
                version = version + 1,
                updated_at = NOW()
            WHERE id = v_prod.id;

            INSERT INTO stock_movements (
                tenant_id, warehouse_id, location_id, product_id, roll_id, document_id,
                movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
            ) VALUES (
                v_tenant_id, v_doc.warehouse_id, v_item.location_id, v_item.product_id, v_item.roll_id, p_doc_id,
                v_doc.doc_type::text, 'ON_HAND', v_item.qty, v_eff_cost, v_new_qty, p_actor_id
            );
        END IF;
    END LOOP;

    PERFORM set_config('app.inv_rpc_bypass_guard', 'true', true);
    UPDATE inventory_documents
    SET doc_status = 'CONFIRMED',
        approved_by = p_actor_id,
        approved_at = NOW()
    WHERE id = p_doc_id;
    PERFORM set_config('app.inv_rpc_bypass_guard', 'false', true);

    RETURN jsonb_build_object(
        'document_id', v_doc.id,
        'status', 'CONFIRMED',
        'idempotent_replay', false
    );
END;
$$;

-- 5.2. Confirm Outbound Slip (Blocks overdraft unless Manager/Owner with mandatory reason + warehouse check)
CREATE OR REPLACE FUNCTION rpc_confirm_outbound_slip(
    p_doc_id UUID,
    p_actor_id UUID DEFAULT NULL,
    p_allow_overdraft BOOLEAN DEFAULT FALSE,
    p_override_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_warehouse_id UUID := inv_current_warehouse_id();
    v_role_code TEXT := inv_current_role_code();
    v_doc RECORD;
    v_item RECORD;
    v_bal RECORD;
    v_new_qty NUMERIC(12, 2);
BEGIN
    IF NOT inv_has_permission('outbound.confirm') THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing outbound.confirm permission.';
    END IF;

    SELECT * INTO v_doc
    FROM inventory_documents
    WHERE id = p_doc_id AND tenant_id = v_tenant_id
    FOR UPDATE;

    IF v_doc.id IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND: Outbound slip % not found.', p_doc_id;
    END IF;

    IF v_warehouse_id IS NOT NULL AND v_doc.warehouse_id <> v_warehouse_id THEN
        RAISE EXCEPTION 'FORBIDDEN_WAREHOUSE: Document % belongs to another warehouse.', p_doc_id;
    END IF;

    IF v_doc.doc_status = 'CONFIRMED' THEN
        RETURN jsonb_build_object('document_id', v_doc.id, 'status', 'CONFIRMED', 'idempotent_replay', true);
    END IF;

    IF p_allow_overdraft THEN
        IF v_role_code NOT IN ('OWNER', 'WAREHOUSE_MANAGER') THEN
            RAISE EXCEPTION 'FORBIDDEN: Only OWNER or WAREHOUSE_MANAGER can approve overdraft outbound.';
        END IF;
        IF p_override_reason IS NULL OR btrim(p_override_reason) = '' THEN
            RAISE EXCEPTION 'VALIDATION_ERROR: Mandatory override reason is required for overdraft outbound.';
        END IF;
    END IF;

    FOR v_item IN
        SELECT *
        FROM inventory_document_items
        WHERE document_id = p_doc_id AND tenant_id = v_tenant_id
        ORDER BY product_id ASC, id ASC
    LOOP
        INSERT INTO stock_balances (tenant_id, warehouse_id, product_id, location_id, on_hand_qty, reserved_qty, damaged_qty)
        VALUES (v_tenant_id, v_doc.warehouse_id, v_item.product_id, v_item.location_id, 0, 0, 0)
        ON CONFLICT (warehouse_id, product_id, location_id) DO NOTHING;

        SELECT * INTO v_bal
        FROM stock_balances
        WHERE warehouse_id = v_doc.warehouse_id
          AND product_id = v_item.product_id
          AND location_id = v_item.location_id
        FOR UPDATE;

        IF v_bal.on_hand_qty < v_item.qty AND NOT p_allow_overdraft THEN
            RAISE EXCEPTION 'INSUFFICIENT_STOCK: Product % has insufficient stock (on_hand: %, requested: %).',
                v_item.product_id, COALESCE(v_bal.on_hand_qty, 0), v_item.qty;
        END IF;

        v_new_qty := GREATEST(0, ROUND(COALESCE(v_bal.on_hand_qty, 0) - v_item.qty, 2));

        UPDATE stock_balances
        SET on_hand_qty = v_new_qty,
            reserved_qty = GREATEST(0, ROUND(reserved_qty - CASE WHEN v_doc.outbound_reason = 'SALE' THEN v_item.qty ELSE 0 END, 2)),
            version = version + 1,
            updated_at = NOW()
        WHERE id = v_bal.id;

        INSERT INTO stock_movements (
            tenant_id, warehouse_id, location_id, product_id, roll_id, document_id,
            movement_type, bucket, qty_delta, balance_after, created_by
        ) VALUES (
            v_tenant_id, v_doc.warehouse_id, v_item.location_id, v_item.product_id, v_item.roll_id, p_doc_id,
            'OUTBOUND_' || COALESCE(v_doc.outbound_reason::text, 'SALE'), 'ON_HAND', -v_item.qty, v_new_qty, p_actor_id
        );
    END LOOP;

    PERFORM set_config('app.inv_rpc_bypass_guard', 'true', true);
    UPDATE inventory_documents
    SET doc_status = 'CONFIRMED',
        allow_overdraft = p_allow_overdraft,
        override_reason = p_override_reason,
        approved_by = p_actor_id,
        approved_at = NOW()
    WHERE id = p_doc_id;
    PERFORM set_config('app.inv_rpc_bypass_guard', 'false', true);

    IF p_allow_overdraft THEN
        INSERT INTO inventory_audit_logs (
            tenant_id, user_id, user_role, action_type, entity_table, entity_id, new_values, reason
        ) VALUES (
            v_tenant_id, p_actor_id, v_role_code, 'OUTBOUND_OVERDRAFT_APPROVED',
            'inventory_documents', p_doc_id, jsonb_build_object('document_no', v_doc.document_no), p_override_reason
        );
    END IF;

    RETURN jsonb_build_object('document_id', v_doc.id, 'status', 'CONFIRMED', 'idempotent_replay', false);
END;
$$;

-- 5.3. Execute Independent Refund (Strict orders.refund + CANCELLED & PAID check)
CREATE OR REPLACE FUNCTION rpc_execute_refund(
    p_order_id UUID,
    p_amount NUMERIC,
    p_method VARCHAR,
    p_tx_ref VARCHAR,
    p_proof_url TEXT,
    p_actor_id UUID DEFAULT NULL,
    p_note TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_role_code TEXT := inv_current_role_code();
    v_order RECORD;
    v_refund_id UUID;
BEGIN
    IF NOT inv_has_permission('orders.refund') THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing orders.refund permission.';
    END IF;

    SELECT * INTO v_order
    FROM orders
    WHERE id = p_order_id AND tenant_id = v_tenant_id
    FOR UPDATE;

    IF v_order.id IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND: Order % not found.', p_order_id;
    END IF;

    IF NOT (
        (v_order.order_status = 'CANCELLED' AND v_order.payment_status IN ('PAID', 'REFUND_PENDING'))
        OR (v_order.fulfillment_status IN ('RETURNED', 'RETURNED_TO_STOCK') AND v_order.payment_status IN ('PAID', 'REFUND_PENDING'))
    ) THEN
        RAISE EXCEPTION 'REFUND_NOT_ELIGIBLE: Order must be CANCELLED (or RETURNED) and PAID before refunding.';
    END IF;

    INSERT INTO refunds (tenant_id, order_id, amount, method, transaction_ref, proof_url, note, refunded_by)
    VALUES (v_tenant_id, p_order_id, p_amount, p_method, p_tx_ref, p_proof_url, p_note, p_actor_id)
    RETURNING id INTO v_refund_id;

    PERFORM set_config('app.inv_rpc_bypass_guard', 'true', true);
    UPDATE orders
    SET payment_status = 'REFUNDED'
    WHERE id = p_order_id;
    PERFORM set_config('app.inv_rpc_bypass_guard', 'false', true);

    INSERT INTO inventory_audit_logs (
        tenant_id, user_id, user_role, action_type, entity_table, entity_id,
        old_values, new_values, reason
    ) VALUES (
        v_tenant_id, p_actor_id, v_role_code, 'ORDER_REFUNDED', 'orders', p_order_id,
        jsonb_build_object('payment_status', v_order.payment_status),
        jsonb_build_object('payment_status', 'REFUNDED', 'refund_id', v_refund_id, 'amount', p_amount, 'method', p_method, 'tx_ref', p_tx_ref),
        COALESCE(p_note, 'Independent order refund')
    );

    RETURN v_refund_id;
END;
$$;

-- 5.4. Delete Product Guard (Hard delete ONLY if zero transactions; otherwise reject -> Archive)
CREATE OR REPLACE FUNCTION rpc_delete_product(
    p_product_id UUID,
    p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_has_tx BOOLEAN := FALSE;
BEGIN
    IF NOT inv_has_permission('products.delete_unused') THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing products.delete_unused permission.';
    END IF;

    SELECT (
        EXISTS (SELECT 1 FROM order_items WHERE product_id = p_product_id AND tenant_id = v_tenant_id)
        OR EXISTS (SELECT 1 FROM inventory_document_items WHERE product_id = p_product_id AND tenant_id = v_tenant_id)
        OR EXISTS (SELECT 1 FROM stock_movements WHERE product_id = p_product_id AND tenant_id = v_tenant_id)
    ) INTO v_has_tx;

    IF v_has_tx THEN
        RAISE EXCEPTION 'PRODUCT_HAS_TRANSACTIONS: Cannot hard-delete product % because transactions exist. Archive it instead.', p_product_id;
    END IF;

    DELETE FROM stock_balances WHERE product_id = p_product_id AND tenant_id = v_tenant_id;
    DELETE FROM products WHERE id = p_product_id AND tenant_id = v_tenant_id;

    RETURN jsonb_build_object('product_id', p_product_id, 'deleted', true);
END;
$$;

-- 5.5. Enqueue Retroactive Recalculation Background Job (UT-TX-03)
CREATE OR REPLACE FUNCTION rpc_enqueue_retroactive_recalc(
    p_doc_id UUID,
    p_effective_date DATE,
    p_actor_id UUID DEFAULT NULL,
    p_reason TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_job_id UUID;
BEGIN
    IF NOT inv_has_permission('inbound.cancel_approve') THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing inbound.cancel_approve permission.';
    END IF;

    INSERT INTO cost_recalc_jobs (tenant_id, trigger_document_id, effective_from_date, status, requested_by, reason)
    VALUES (v_tenant_id, p_doc_id, p_effective_date, 'QUEUED', p_actor_id, p_reason)
    RETURNING id INTO v_job_id;

    RETURN v_job_id;
END;
$$;

-- 5.6. NXT 13-Column Report RPC with DB-Layer Cost Masking (UT-RBAC-01) & warehouse_id scope
CREATE OR REPLACE FUNCTION rpc_get_nxt_report(
    p_from DATE DEFAULT NULL,
    p_to DATE DEFAULT NULL,
    p_sku_q TEXT DEFAULT NULL
)
RETURNS TABLE (
    product_id UUID,
    sku_code VARCHAR,
    width_cm NUMERIC,
    product_name VARCHAR,
    pack_spec VARCHAR,
    unit VARCHAR,
    unit_cost NUMERIC,
    opening_qty NUMERIC,
    opening_val NUMERIC,
    inbound_qty NUMERIC,
    inbound_val NUMERIC,
    outbound_qty NUMERIC,
    outbound_val NUMERIC,
    closing_qty NUMERIC,
    closing_val NUMERIC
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
    WITH prod AS (
        SELECT p.id, p.sku_code, p.width_cm, p.name, p.pack_spec, p.unit,
               COALESCE(NULLIF(p.avg_cost_price, 0), p.default_cost) AS eff_cost
        FROM products p
        WHERE p.tenant_id = v_tenant_id
          AND (
              p_sku_q IS NULL OR btrim(p_sku_q) = ''
              OR p.sku_code ILIKE '%' || btrim(p_sku_q) || '%'
              OR p.name ILIKE '%' || btrim(p_sku_q) || '%'
          )
    ),
    bal AS (
        SELECT sb.product_id, COALESCE(SUM(sb.on_hand_qty), 0)::numeric(12,2) AS on_hand
        FROM stock_balances sb
        WHERE sb.tenant_id = v_tenant_id
          AND (v_warehouse_id IS NULL OR sb.warehouse_id = v_warehouse_id)
        GROUP BY sb.product_id
    ),
    inb AS (
        SELECT di.product_id,
               COALESCE(SUM(di.qty), 0)::numeric(12,2) AS in_qty,
               COALESCE(SUM(di.qty * COALESCE(di.unit_cost, pr.eff_cost)), 0)::numeric(15,2) AS in_val
        FROM inventory_document_items di
        JOIN inventory_documents d ON d.id = di.document_id
        JOIN prod pr ON pr.id = di.product_id
        WHERE d.tenant_id = v_tenant_id
          AND (v_warehouse_id IS NULL OR d.warehouse_id = v_warehouse_id)
          AND d.doc_type IN ('INBOUND', 'RETURN_IN')
          AND d.doc_status = 'CONFIRMED'
          AND di.condition = 'GOOD'
          AND (p_from IS NULL OR d.doc_date >= p_from)
          AND (p_to IS NULL OR d.doc_date <= p_to)
        GROUP BY di.product_id
    ),
    outb AS (
        SELECT di.product_id,
               COALESCE(SUM(di.qty), 0)::numeric(12,2) AS out_qty
        FROM inventory_document_items di
        JOIN inventory_documents d ON d.id = di.document_id
        WHERE d.tenant_id = v_tenant_id
          AND (v_warehouse_id IS NULL OR d.warehouse_id = v_warehouse_id)
          AND d.doc_type = 'OUTBOUND'
          AND d.doc_status = 'CONFIRMED'
          AND (p_from IS NULL OR d.doc_date >= p_from)
          AND (p_to IS NULL OR d.doc_date <= p_to)
        GROUP BY di.product_id
    )
    SELECT
        pr.id,
        pr.sku_code,
        pr.width_cm,
        pr.name,
        pr.pack_spec,
        pr.unit,
        CASE WHEN v_can_view_cost THEN pr.eff_cost ELSE NULL END AS unit_cost,
        GREATEST(0, COALESCE(b.on_hand, 0) - COALESCE(i.in_qty, 0) + COALESCE(o.out_qty, 0))::numeric(12,2) AS opening_qty,
        CASE WHEN v_can_view_cost THEN ROUND(GREATEST(0, COALESCE(b.on_hand, 0) - COALESCE(i.in_qty, 0) + COALESCE(o.out_qty, 0)) * pr.eff_cost, 0) ELSE NULL END AS opening_val,
        COALESCE(i.in_qty, 0)::numeric(12,2) AS inbound_qty,
        CASE WHEN v_can_view_cost THEN ROUND(COALESCE(i.in_val, 0), 0) ELSE NULL END AS inbound_val,
        COALESCE(o.out_qty, 0)::numeric(12,2) AS outbound_qty,
        CASE WHEN v_can_view_cost THEN ROUND(COALESCE(o.out_qty, 0) * pr.eff_cost, 0) ELSE NULL END AS outbound_val,
        COALESCE(b.on_hand, 0)::numeric(12,2) AS closing_qty,
        CASE WHEN v_can_view_cost THEN ROUND(COALESCE(b.on_hand, 0) * pr.eff_cost, 0) ELSE NULL END AS closing_val
    FROM prod pr
    LEFT JOIN bal b ON b.product_id = pr.id
    LEFT JOIN inb i ON i.product_id = pr.id
    LEFT JOIN outb o ON o.product_id = pr.id
    ORDER BY pr.sku_code ASC, COALESCE(pr.width_cm, 0) ASC;
END;
$$;

GRANT EXECUTE ON FUNCTION inv_current_tenant_id() TO connector_app;
GRANT EXECUTE ON FUNCTION inv_current_warehouse_id() TO connector_app;
GRANT EXECUTE ON FUNCTION inv_current_user_id() TO connector_app;
GRANT EXECUTE ON FUNCTION inv_current_role_code() TO connector_app;
GRANT EXECUTE ON FUNCTION inv_has_permission(TEXT) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_confirm_inbound_receipt(UUID, UUID) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_confirm_outbound_slip(UUID, UUID, BOOLEAN, TEXT) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_execute_refund(UUID, NUMERIC, VARCHAR, VARCHAR, TEXT, UUID, TEXT) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_delete_product(UUID, UUID) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_enqueue_retroactive_recalc(UUID, DATE, UUID, TEXT) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_get_nxt_report(DATE, DATE, TEXT) TO connector_app;
