-- Migration 0012: Opt-in "Khu chờ hủy" (DISPOSAL_HOLD) on Outbound Slip Confirmation
-- & Product Flag `supports_odd_lot_disposal` (TRUE for FABRIC, FALSE for ACCESSORY/SERVICE).
--
-- Features:
-- 1. Adds `products.supports_odd_lot_disposal` (backfilled TRUE for FABRIC, FALSE otherwise) and updates `v_products_public`.
-- 2. Adds `disposal_hold_lots` table with FORCE RLS (tenant + warehouse + inv_is_active_member).
-- 3. Extends `rpc_confirm_outbound_slip` with optional `p_disposal_holds JSONB DEFAULT '[]'::jsonb`:
--    - Zero impact when empty/omitted (opt-in OFF).
--    - Rejects `DISPOSAL_HOLD_NOT_SUPPORTED` if product.supports_odd_lot_disposal = FALSE.
--    - Moves measured remnant qty from `on_hand_qty` -> `damaged_qty` (DISPOSAL_HOLD) with immutable ledger & source_outbound_id link.
--    - When confirming a 2-step batch disposal slip (is_disposal = TRUE, item.condition = 'DAMAGED'), deducts `damaged_qty` and marks linked hold lots `DISPOSED`.
-- 4. Adds `rpc_create_batch_disposal_slip_from_holds` & `rpc_get_disposal_hold_report` (respecting `nxt.view_cost` masking).

-- ---------------------------------------------------------------------------
-- 1. Product Flag: supports_odd_lot_disposal
-- ---------------------------------------------------------------------------
ALTER TABLE products
    ADD COLUMN IF NOT EXISTS supports_odd_lot_disposal BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE products
SET supports_odd_lot_disposal = (item_type = 'FABRIC');

-- Append supports_odd_lot_disposal to v_products_public (safe with CREATE OR REPLACE VIEW)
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
    p.updated_at,
    p.supports_odd_lot_disposal
FROM products p
LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id;

GRANT SELECT ON v_products_public TO connector_app;

-- ---------------------------------------------------------------------------
-- 2. Table: disposal_hold_lots (Khu chờ hủy — liên kết phiếu xuất gốc & phiếu hủy gộp)
-- ---------------------------------------------------------------------------
CREATE TABLE disposal_hold_lots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
    source_outbound_id UUID NOT NULL REFERENCES inventory_documents(id) ON DELETE RESTRICT,
    source_outbound_no VARCHAR(50) NOT NULL,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    location_id UUID NOT NULL REFERENCES storage_locations(location_id) ON DELETE RESTRICT,
    label_code VARCHAR(64) NOT NULL,
    qty NUMERIC(12, 2) NOT NULL CHECK (qty > 0),
    reason VARCHAR(32) NOT NULL CHECK (reason IN ('SHORT_END_LT_1M', 'ODD_CUT_1_3M', 'DEFECT', 'OTHER')),
    photo_url TEXT NULL,
    note TEXT NULL,
    unit_cost_snapshot NUMERIC(15, 2) NOT NULL DEFAULT 0 CHECK (unit_cost_snapshot >= 0),
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING_DISPOSAL'
        CHECK (status IN ('PENDING_DISPOSAL', 'IN_DISPOSAL_SLIP', 'DISPOSED', 'CANCELLED')),
    disposal_document_id UUID NULL REFERENCES inventory_documents(id) ON DELETE SET NULL,
    created_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_disposal_hold_lots_tenant_label UNIQUE (tenant_id, label_code)
);

CREATE INDEX idx_disposal_hold_lots_scope
    ON disposal_hold_lots (tenant_id, warehouse_id, status, created_at DESC);

CREATE INDEX idx_disposal_hold_lots_source
    ON disposal_hold_lots (tenant_id, source_outbound_id);

CREATE INDEX idx_disposal_hold_lots_disposal_doc
    ON disposal_hold_lots (tenant_id, disposal_document_id)
    WHERE disposal_document_id IS NOT NULL;

ALTER TABLE disposal_hold_lots ENABLE ROW LEVEL SECURITY;
ALTER TABLE disposal_hold_lots FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_disposal_hold_lots ON disposal_hold_lots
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

GRANT SELECT, INSERT, UPDATE, DELETE ON disposal_hold_lots TO connector_app;

-- ---------------------------------------------------------------------------
-- 3. Update rpc_confirm_outbound_slip: Opt-in DISPOSAL_HOLD + Batch DAMAGED Disposal Confirmation
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS rpc_confirm_outbound_slip(UUID, UUID, BOOLEAN, TEXT);

CREATE OR REPLACE FUNCTION rpc_confirm_outbound_slip(
    p_doc_id UUID,
    p_actor_id UUID DEFAULT NULL,
    p_allow_overdraft BOOLEAN DEFAULT FALSE,
    p_override_reason TEXT DEFAULT NULL,
    p_disposal_holds JSONB DEFAULT '[]'::jsonb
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
    v_new_damaged NUMERIC(12, 2);
    v_hold RECORD;
    v_prod RECORD;
    v_hold_qty NUMERIC(12, 2);
    v_hold_reason TEXT;
    v_hold_label TEXT;
    v_hold_loc UUID;
    v_hold_cost NUMERIC(15, 2);
    v_hold_seq INT := 0;
    v_created_holds JSONB := '[]'::jsonb;
    v_hold_id UUID;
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
        RETURN jsonb_build_object(
            'document_id', v_doc.id,
            'status', 'CONFIRMED',
            'idempotent_replay', true,
            'disposal_holds_created', '[]'::jsonb
        );
    END IF;

    IF p_allow_overdraft THEN
        IF v_role_code NOT IN ('OWNER', 'WAREHOUSE_MANAGER') THEN
            RAISE EXCEPTION 'FORBIDDEN: Only OWNER or WAREHOUSE_MANAGER can approve overdraft outbound.';
        END IF;
        IF p_override_reason IS NULL OR btrim(p_override_reason) = '' THEN
            RAISE EXCEPTION 'VALIDATION_ERROR: Mandatory override reason is required for overdraft outbound.';
        END IF;
    END IF;

    -- 3.1 Process outbound slip line items (strictly ordered by product_id ASC to prevent deadlocks)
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

        IF v_doc.is_disposal AND v_item.condition = 'DAMAGED' THEN
            -- Step 2 confirmation of a batch disposal slip built from Khu chờ hủy (damaged_qty)
            IF v_bal.damaged_qty < v_item.qty AND NOT p_allow_overdraft THEN
                RAISE EXCEPTION 'INSUFFICIENT_STOCK: Product % has insufficient disposal-hold stock (damaged_qty: %, requested: %).',
                    v_item.product_id, COALESCE(v_bal.damaged_qty, 0), v_item.qty;
            END IF;

            v_new_damaged := GREATEST(0, ROUND(COALESCE(v_bal.damaged_qty, 0) - v_item.qty, 2));

            UPDATE stock_balances
            SET damaged_qty = v_new_damaged,
                version = version + 1,
                updated_at = NOW()
            WHERE id = v_bal.id;

            INSERT INTO stock_movements (
                tenant_id, warehouse_id, location_id, product_id, roll_id, document_id,
                movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
            ) VALUES (
                v_tenant_id, v_doc.warehouse_id, v_item.location_id, v_item.product_id, v_item.roll_id, p_doc_id,
                'DISPOSAL_HOLD_CONFIRMED', 'DAMAGED', -v_item.qty, v_item.unit_cost, v_new_damaged, p_actor_id
            );
        ELSE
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
                movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
            ) VALUES (
                v_tenant_id, v_doc.warehouse_id, v_item.location_id, v_item.product_id, v_item.roll_id, p_doc_id,
                'OUTBOUND_' || COALESCE(v_doc.outbound_reason::text, 'SALE'), 'ON_HAND', -v_item.qty, v_item.unit_cost, v_new_qty, p_actor_id
            );
        END IF;
    END LOOP;

    -- 3.2 Mark linked disposal_hold_lots as DISPOSED when confirming a batch disposal slip
    IF v_doc.is_disposal THEN
        UPDATE disposal_hold_lots
        SET status = 'DISPOSED',
            updated_at = NOW()
        WHERE tenant_id = v_tenant_id
          AND disposal_document_id = p_doc_id
          AND status = 'IN_DISPOSAL_SLIP';
    END IF;

    -- 3.3 Opt-in "Khu chờ hủy" (DISPOSAL_HOLD): ONLY runs if p_disposal_holds is non-empty
    IF p_disposal_holds IS NOT NULL AND jsonb_typeof(p_disposal_holds) = 'array' AND jsonb_array_length(p_disposal_holds) > 0 THEN
        FOR v_hold IN
            SELECT elem
            FROM jsonb_array_elements(p_disposal_holds) AS elem
            ORDER BY (elem ->> 'product_id') ASC
        LOOP
            SELECT p.id, p.sku_code, p.item_type, p.supports_odd_lot_disposal,
                   COALESCE(NULLIF(p.avg_cost_price, 0), p.default_cost, 0) AS eff_cost,
                   p.default_location_id
            INTO v_prod
            FROM products p
            WHERE p.id = (v_hold.elem ->> 'product_id')::uuid
              AND p.tenant_id = v_tenant_id;

            IF v_prod.id IS NULL THEN
                RAISE EXCEPTION 'NOT_FOUND: Disposal hold product % not found.', (v_hold.elem ->> 'product_id');
            END IF;

            IF NOT v_prod.supports_odd_lot_disposal THEN
                RAISE EXCEPTION 'DISPOSAL_HOLD_NOT_SUPPORTED: Product % (%) does not support odd-lot disposal hold.',
                    v_prod.sku_code, v_prod.item_type;
            END IF;

            v_hold_qty := ROUND((v_hold.elem ->> 'qty')::numeric, 2);
            IF v_hold_qty IS NULL OR v_hold_qty <= 0 THEN
                RAISE EXCEPTION 'VALIDATION_ERROR: Disposal hold qty must be > 0 for product %.', v_prod.sku_code;
            END IF;

            v_hold_reason := COALESCE(NULLIF(btrim(v_hold.elem ->> 'reason'), ''), 'SHORT_END_LT_1M');
            IF v_hold_reason NOT IN ('SHORT_END_LT_1M', 'ODD_CUT_1_3M', 'DEFECT', 'OTHER') THEN
                RAISE EXCEPTION 'VALIDATION_ERROR: Invalid disposal hold reason %.', v_hold_reason;
            END IF;

            -- Resolve location (prefer outbound item's location for that product, else product default)
            SELECT di.location_id INTO v_hold_loc
            FROM inventory_document_items di
            WHERE di.document_id = p_doc_id AND di.product_id = v_prod.id
            LIMIT 1;
            IF v_hold_loc IS NULL THEN
                v_hold_loc := v_prod.default_location_id;
            END IF;
            IF v_hold_loc IS NULL THEN
                SELECT location_id INTO v_hold_loc
                FROM storage_locations
                WHERE tenant_id = v_tenant_id AND warehouse_id = v_doc.warehouse_id
                ORDER BY (location_type = 'DEFAULT') DESC
                LIMIT 1;
            END IF;

            INSERT INTO stock_balances (tenant_id, warehouse_id, product_id, location_id, on_hand_qty, reserved_qty, damaged_qty)
            VALUES (v_tenant_id, v_doc.warehouse_id, v_prod.id, v_hold_loc, 0, 0, 0)
            ON CONFLICT (warehouse_id, product_id, location_id) DO NOTHING;

            SELECT * INTO v_bal
            FROM stock_balances
            WHERE warehouse_id = v_doc.warehouse_id
              AND product_id = v_prod.id
              AND location_id = v_hold_loc
            FOR UPDATE;

            IF v_bal.on_hand_qty < v_hold_qty AND NOT p_allow_overdraft THEN
                RAISE EXCEPTION 'INSUFFICIENT_STOCK: Product % has insufficient remaining stock for disposal hold (on_hand: %, hold_qty: %).',
                    v_prod.sku_code, COALESCE(v_bal.on_hand_qty, 0), v_hold_qty;
            END IF;

            v_new_qty := GREATEST(0, ROUND(COALESCE(v_bal.on_hand_qty, 0) - v_hold_qty, 2));
            v_new_damaged := ROUND(COALESCE(v_bal.damaged_qty, 0) + v_hold_qty, 2);

            UPDATE stock_balances
            SET on_hand_qty = v_new_qty,
                damaged_qty = v_new_damaged,
                version = version + 1,
                updated_at = NOW()
            WHERE id = v_bal.id;

            v_hold_cost := ROUND(v_prod.eff_cost, 2);

            INSERT INTO stock_movements (
                tenant_id, warehouse_id, location_id, product_id, document_id,
                movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
            ) VALUES (
                v_tenant_id, v_doc.warehouse_id, v_hold_loc, v_prod.id, p_doc_id,
                'OUTBOUND_DISPOSAL_HOLD', 'ON_HAND', -v_hold_qty, v_hold_cost, v_new_qty, p_actor_id
            ), (
                v_tenant_id, v_doc.warehouse_id, v_hold_loc, v_prod.id, p_doc_id,
                'DISPOSAL_HOLD_IN', 'DAMAGED', v_hold_qty, v_hold_cost, v_new_damaged, p_actor_id
            );

            v_hold_label := NULLIF(btrim(v_hold.elem ->> 'label_code'), '');
            IF v_hold_label IS NULL THEN
                v_hold_seq := v_hold_seq + 1;
                v_hold_label := 'HUY-' || to_char(CURRENT_DATE, 'YYMMDD') || '-' ||
                    LPAD(((SELECT COUNT(*) FROM disposal_hold_lots WHERE tenant_id = v_tenant_id AND created_at::date = CURRENT_DATE) + v_hold_seq)::text, 3, '0');
            END IF;

            INSERT INTO disposal_hold_lots (
                tenant_id, warehouse_id, source_outbound_id, source_outbound_no,
                product_id, location_id, label_code, qty, reason, photo_url, note,
                unit_cost_snapshot, status, created_by
            ) VALUES (
                v_tenant_id, v_doc.warehouse_id, p_doc_id, v_doc.document_no,
                v_prod.id, v_hold_loc, v_hold_label, v_hold_qty, v_hold_reason,
                NULLIF(btrim(v_hold.elem ->> 'photo_url'), ''),
                NULLIF(btrim(v_hold.elem ->> 'note'), ''),
                v_hold_cost, 'PENDING_DISPOSAL', p_actor_id
            )
            RETURNING id INTO v_hold_id;

            INSERT INTO inventory_audit_logs (
                tenant_id, user_id, user_role, action_type, entity_table, entity_id,
                new_values, reason
            ) VALUES (
                v_tenant_id, p_actor_id, COALESCE(v_role_code, 'WAREHOUSE_MANAGER'), 'DISPOSAL_HOLD_CREATED',
                'disposal_hold_lots', v_hold_id,
                jsonb_build_object(
                    'label_code', v_hold_label,
                    'source_outbound_no', v_doc.document_no,
                    'product_id', v_prod.id,
                    'qty', v_hold_qty,
                    'reason', v_hold_reason
                ),
                COALESCE(NULLIF(btrim(v_hold.elem ->> 'note'), ''), 'Đưa khúc dư vào khu chờ hủy từ phiếu xuất ' || v_doc.document_no)
            );

            v_created_holds := v_created_holds || jsonb_build_array(
                jsonb_build_object(
                    'id', v_hold_id,
                    'label_code', v_hold_label,
                    'product_id', v_prod.id,
                    'qty', v_hold_qty,
                    'reason', v_hold_reason,
                    'status', 'PENDING_DISPOSAL'
                )
            );
        END LOOP;
    END IF;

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

    RETURN jsonb_build_object(
        'document_id', v_doc.id,
        'status', 'CONFIRMED',
        'idempotent_replay', false,
        'disposal_holds_created', v_created_holds
    );
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. RPC: Create Batch 2-Step Disposal Slip from Selected Disposal Hold Lots
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_create_batch_disposal_slip_from_holds(
    p_hold_ids UUID[],
    p_actor_id UUID DEFAULT NULL,
    p_receiver_name VARCHAR DEFAULT 'Hội đồng xuất hủy — Kho Xưởng Bình An',
    p_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_warehouse_id UUID := inv_current_warehouse_id();
    v_role_code TEXT := COALESCE(inv_current_role_code(), 'WAREHOUSE_MANAGER');
    v_doc_id UUID;
    v_doc_no VARCHAR(50);
    v_doc_wh UUID;
    v_locked_count INT := 0;
    v_grp RECORD;
    v_labels TEXT;
BEGIN
    IF NOT (inv_has_permission('outbound.create') OR (inv_has_permission('outbound.view') AND inv_has_permission('nxt.view_cost'))) THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing permission to create batch disposal slip.';
    END IF;

    IF p_hold_ids IS NULL OR array_length(p_hold_ids, 1) IS NULL THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: At least one disposal hold lot is required.';
    END IF;

    SELECT COUNT(*), MIN(warehouse_id::text)::uuid, string_agg(label_code, ', ' ORDER BY label_code)
    INTO v_locked_count, v_doc_wh, v_labels
    FROM (
        SELECT id, warehouse_id, label_code
        FROM disposal_hold_lots
        WHERE tenant_id = v_tenant_id
          AND id = ANY(p_hold_ids)
          AND status = 'PENDING_DISPOSAL'
          AND (v_warehouse_id IS NULL OR warehouse_id = v_warehouse_id)
        FOR UPDATE
    ) locked_lots;

    IF v_locked_count = 0 THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: No eligible PENDING_DISPOSAL lots found for batch disposal.';
    END IF;

    v_doc_no := 'PXH-' || to_char(CURRENT_DATE, 'YYYYMMDD') || '-' || LPAD(((SELECT COUNT(*) FROM inventory_documents WHERE tenant_id = v_tenant_id AND is_disposal = TRUE) + 1)::text, 3, '0');

    INSERT INTO inventory_documents (
        tenant_id, document_no, doc_type, doc_status, outbound_reason, warehouse_id,
        receiver_name, pickup_address, doc_date, is_disposal, note, created_by
    ) VALUES (
        v_tenant_id, v_doc_no, 'OUTBOUND', 'NEW', 'DISPOSAL', v_doc_wh,
        COALESCE(NULLIF(btrim(p_receiver_name), ''), 'Hội đồng xuất hủy — Kho Xưởng Bình An'),
        'Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM',
        CURRENT_DATE, TRUE,
        COALESCE(NULLIF(btrim(p_note), ''), 'Gộp duyệt xuất hủy từ khu chờ hủy: ' || v_labels),
        p_actor_id
    )
    RETURNING id INTO v_doc_id;

    -- Aggregate selected lots by (product_id, location_id) with condition = 'DAMAGED' so Step 2 deducts damaged_qty
    FOR v_grp IN
        SELECT
            h.product_id,
            h.location_id,
            SUM(h.qty)::numeric(12,2) AS total_qty,
            ROUND(SUM(h.qty * h.unit_cost_snapshot) / NULLIF(SUM(h.qty), 0), 2)::numeric(15,2) AS avg_unit_cost,
            p.pack_spec,
            p.unit,
            string_agg(h.label_code, ', ' ORDER BY h.label_code) AS lot_labels
        FROM disposal_hold_lots h
        JOIN products p ON p.id = h.product_id
        WHERE h.tenant_id = v_tenant_id
          AND h.id = ANY(p_hold_ids)
          AND h.status = 'PENDING_DISPOSAL'
        GROUP BY h.product_id, h.location_id, p.pack_spec, p.unit
        ORDER BY h.product_id ASC
    LOOP
        INSERT INTO inventory_document_items (
            tenant_id, document_id, product_id, location_id, qty, unit_cost, condition, pack_spec, unit, note
        ) VALUES (
            v_tenant_id, v_doc_id, v_grp.product_id, v_grp.location_id,
            v_grp.total_qty, COALESCE(v_grp.avg_unit_cost, 0), 'DAMAGED',
            v_grp.pack_spec, v_grp.unit, 'Khu chờ hủy: ' || v_grp.lot_labels
        );
    END LOOP;

    UPDATE disposal_hold_lots
    SET status = 'IN_DISPOSAL_SLIP',
        disposal_document_id = v_doc_id,
        updated_at = NOW()
    WHERE tenant_id = v_tenant_id
      AND id = ANY(p_hold_ids)
      AND status = 'PENDING_DISPOSAL';

    INSERT INTO inventory_audit_logs (
        tenant_id, user_id, user_role, action_type, entity_table, entity_id,
        new_values, reason
    ) VALUES (
        v_tenant_id, p_actor_id, v_role_code, 'DISPOSAL_BATCH_SLIP_CREATED',
        'inventory_documents', v_doc_id,
        jsonb_build_object('document_no', v_doc_no, 'lot_count', v_locked_count, 'labels', v_labels),
        COALESCE(NULLIF(btrim(p_note), ''), 'Gộp duyệt xuất hủy 2 bước (Bước 1)')
    );

    RETURN jsonb_build_object(
        'document_id', v_doc_id,
        'document_no', v_doc_no,
        'lot_count', v_locked_count,
        'status', 'NEW'
    );
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. RPC: Disposal Hold Report (Filter by Date/Week + Cost Masking for nxt.view_cost)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_get_disposal_hold_report(
    p_from DATE DEFAULT NULL,
    p_to DATE DEFAULT NULL,
    p_status VARCHAR DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_warehouse_id UUID := inv_current_warehouse_id();
    v_can_view_cost BOOLEAN := inv_has_permission('nxt.view_cost');
    v_items JSONB := '[]'::jsonb;
    v_pending_cnt INT := 0;
    v_pending_qty NUMERIC(12,2) := 0;
    v_pending_val NUMERIC(15,2) := 0;
    v_inslip_cnt INT := 0;
    v_inslip_qty NUMERIC(12,2) := 0;
    v_inslip_val NUMERIC(15,2) := 0;
    v_disposed_cnt INT := 0;
    v_disposed_qty NUMERIC(12,2) := 0;
    v_disposed_val NUMERIC(15,2) := 0;
BEGIN
    IF NOT (inv_has_permission('outbound.view') OR inv_has_permission('products.view')) THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing outbound.view or products.view permission.';
    END IF;

    SELECT COALESCE(jsonb_agg(row_json ORDER BY created_at DESC), '[]'::jsonb)
    INTO v_items
    FROM (
        SELECT
            h.created_at,
            jsonb_build_object(
                'id', h.id,
                'label_code', h.label_code,
                'source_outbound_id', h.source_outbound_id,
                'source_outbound_no', h.source_outbound_no,
                'product_id', h.product_id,
                'sku_code', p.sku_code,
                'width_cm', p.width_cm,
                'product_name', p.name,
                'color_hex', p.color_hex,
                'unit', p.unit,
                'location_code', COALESCE(sl.location_code, 'DEFAULT'),
                'qty', h.qty,
                'reason', h.reason,
                'photo_url', h.photo_url,
                'note', h.note,
                'status', h.status,
                'disposal_document_id', h.disposal_document_id,
                'disposal_document_no', d.document_no,
                'created_at', h.created_at,
                'unit_cost', CASE WHEN v_can_view_cost THEN h.unit_cost_snapshot ELSE NULL END,
                'hold_value', CASE WHEN v_can_view_cost THEN ROUND(h.qty * h.unit_cost_snapshot, 0) ELSE NULL END
            ) AS row_json
        FROM disposal_hold_lots h
        JOIN products p ON p.id = h.product_id
        LEFT JOIN storage_locations sl ON sl.location_id = h.location_id
        LEFT JOIN inventory_documents d ON d.id = h.disposal_document_id
        WHERE h.tenant_id = v_tenant_id
          AND (v_warehouse_id IS NULL OR h.warehouse_id = v_warehouse_id)
          AND (p_from IS NULL OR h.created_at::date >= p_from)
          AND (p_to IS NULL OR h.created_at::date <= p_to)
          AND (p_status IS NULL OR p_status = '' OR h.status = p_status)
    ) sub;

    SELECT
        COUNT(*) FILTER (WHERE h.status = 'PENDING_DISPOSAL'),
        COALESCE(SUM(h.qty) FILTER (WHERE h.status = 'PENDING_DISPOSAL'), 0)::numeric(12,2),
        COALESCE(SUM(ROUND(h.qty * h.unit_cost_snapshot, 0)) FILTER (WHERE h.status = 'PENDING_DISPOSAL'), 0)::numeric(15,2),
        COUNT(*) FILTER (WHERE h.status = 'IN_DISPOSAL_SLIP'),
        COALESCE(SUM(h.qty) FILTER (WHERE h.status = 'IN_DISPOSAL_SLIP'), 0)::numeric(12,2),
        COALESCE(SUM(ROUND(h.qty * h.unit_cost_snapshot, 0)) FILTER (WHERE h.status = 'IN_DISPOSAL_SLIP'), 0)::numeric(15,2),
        COUNT(*) FILTER (WHERE h.status = 'DISPOSED'),
        COALESCE(SUM(h.qty) FILTER (WHERE h.status = 'DISPOSED'), 0)::numeric(12,2),
        COALESCE(SUM(ROUND(h.qty * h.unit_cost_snapshot, 0)) FILTER (WHERE h.status = 'DISPOSED'), 0)::numeric(15,2)
    INTO
        v_pending_cnt, v_pending_qty, v_pending_val,
        v_inslip_cnt, v_inslip_qty, v_inslip_val,
        v_disposed_cnt, v_disposed_qty, v_disposed_val
    FROM disposal_hold_lots h
    WHERE h.tenant_id = v_tenant_id
      AND (v_warehouse_id IS NULL OR h.warehouse_id = v_warehouse_id)
      AND (p_from IS NULL OR h.created_at::date >= p_from)
      AND (p_to IS NULL OR h.created_at::date <= p_to);

    RETURN jsonb_build_object(
        'items', v_items,
        'summary', jsonb_build_object(
            'pending_hold_count', v_pending_cnt,
            'pending_hold_qty', v_pending_qty,
            'pending_hold_value', CASE WHEN v_can_view_cost THEN v_pending_val ELSE NULL END,
            'in_slip_count', v_inslip_cnt,
            'in_slip_qty', v_inslip_qty,
            'in_slip_value', CASE WHEN v_can_view_cost THEN v_inslip_val ELSE NULL END,
            'disposed_count', v_disposed_cnt,
            'disposed_qty', v_disposed_qty,
            'disposed_value', CASE WHEN v_can_view_cost THEN v_disposed_val ELSE NULL END
        )
    );
END;
$$;

GRANT EXECUTE ON FUNCTION rpc_confirm_outbound_slip(UUID, UUID, BOOLEAN, TEXT, JSONB) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_create_batch_disposal_slip_from_holds(UUID[], UUID, VARCHAR, TEXT) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_get_disposal_hold_report(DATE, DATE, VARCHAR) TO connector_app;
