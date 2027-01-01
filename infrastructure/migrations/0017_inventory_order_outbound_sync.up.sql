-- Migration 0017: FR-ORD-GIN Order Lifecycle (DRAFT -> CONFIRMED -> Auto Outbound DRAFT -> DISPATCHED),
-- Pre-dispatch Cancellation Sync, Order Cloning Notes, and Idempotent source_order_id Linking.
--
-- Changes:
-- 1. Adds 'DRAFT' value to inv_order_status and inv_doc_status enums (keeping 'NEW' for backward compatibility).
-- 2. Adds inventory_documents.source_order_id (FK -> orders.id) + lookup index + partial UNIQUE index
--    guaranteeing at most ONE active (non-CANCELLED) SALE outbound slip per source_order_id.
-- 3. Adds order_items.note (TEXT NULL) so line-item notes are persisted and copied on Order Cloning.
-- 4. Updates state-guard triggers to treat both 'DRAFT' and 'NEW' as initial editable states.
-- 5. Updates rpc_confirm_outbound_slip to atomically sync linked Order fulfillment_status = 'DISPATCHED'
--    when confirming dispatch on an outbound slip linked via source_order_id (or ref_order_code),
--    while preserving all opt-in DISPOSAL_HOLD & batch disposal behaviors from Migration 0012.

-- ---------------------------------------------------------------------------
-- 1. Extend Status Enums with 'DRAFT'
-- ---------------------------------------------------------------------------
ALTER TYPE inv_order_status ADD VALUE IF NOT EXISTS 'DRAFT';
ALTER TYPE inv_doc_status ADD VALUE IF NOT EXISTS 'DRAFT';

-- ---------------------------------------------------------------------------
-- 2. Link Outbound Slips to Source Orders (Idempotent Unique Active SALE Link)
-- ---------------------------------------------------------------------------
ALTER TABLE inventory_documents
    ADD COLUMN IF NOT EXISTS source_order_id UUID NULL REFERENCES orders(id) ON DELETE SET NULL;

UPDATE inventory_documents d
SET source_order_id = o.id
FROM orders o
WHERE d.source_order_id IS NULL
  AND d.ref_order_code IS NOT NULL
  AND d.tenant_id = o.tenant_id
  AND d.ref_order_code = o.order_no
  AND d.doc_type = 'OUTBOUND';

CREATE INDEX IF NOT EXISTS idx_inv_docs_source_order
    ON inventory_documents (tenant_id, source_order_id)
    WHERE source_order_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_inv_docs_active_sale_source_order
    ON inventory_documents (tenant_id, source_order_id)
    WHERE source_order_id IS NOT NULL
      AND doc_type = 'OUTBOUND'
      AND outbound_reason = 'SALE'
      AND doc_status <> 'CANCELLED';

-- ---------------------------------------------------------------------------
-- 3. Order Item Notes (Preserved on Order Cloning)
-- ---------------------------------------------------------------------------
ALTER TABLE order_items
    ADD COLUMN IF NOT EXISTS note TEXT NULL;

-- ---------------------------------------------------------------------------
-- 4. Update State-Guard Triggers to Recognize Both 'DRAFT' and 'NEW'
-- ---------------------------------------------------------------------------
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

    IF OLD.doc_status::text NOT IN ('NEW', 'DRAFT') THEN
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

    IF OLD.order_status::text NOT IN ('NEW', 'DRAFT') THEN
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

-- ---------------------------------------------------------------------------
-- 5. Update rpc_confirm_outbound_slip: Sync Linked Order -> DISPATCHED
-- ---------------------------------------------------------------------------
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
    v_linked_order_id UUID := NULL;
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
            'disposal_holds_created', '[]'::jsonb,
            'linked_order_id', v_doc.source_order_id
        );
    END IF;

    IF v_doc.doc_status = 'CANCELLED' THEN
        RAISE EXCEPTION 'INVALID_STATUS: Cannot confirm cancelled outbound slip %.', v_doc.document_no;
    END IF;

    IF p_allow_overdraft THEN
        IF v_role_code NOT IN ('OWNER', 'ADMIN', 'WAREHOUSE_MANAGER', 'SYSADMIN') AND NOT inv_has_permission('outbound.cancel_approve') THEN
            RAISE EXCEPTION 'FORBIDDEN: Only OWNER, ADMIN, or WAREHOUSE_MANAGER can approve overdraft outbound.';
        END IF;
        IF p_override_reason IS NULL OR btrim(p_override_reason) = '' THEN
            RAISE EXCEPTION 'VALIDATION_ERROR: Mandatory override reason is required for overdraft outbound.';
        END IF;
    END IF;

    -- Resolve linked source order (by source_order_id first, then ref_order_code)
    v_linked_order_id := v_doc.source_order_id;
    IF v_linked_order_id IS NULL AND v_doc.ref_order_code IS NOT NULL AND btrim(v_doc.ref_order_code) <> '' THEN
        SELECT id INTO v_linked_order_id
        FROM orders
        WHERE tenant_id = v_tenant_id
          AND order_no = v_doc.ref_order_code
        LIMIT 1;
    END IF;

    -- 5.1 Process outbound slip line items (strictly ordered by product_id ASC to prevent deadlocks)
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
                tenant_id, warehouse_id, location_id, product_id, roll_id, document_id, order_id,
                movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
            ) VALUES (
                v_tenant_id, v_doc.warehouse_id, v_item.location_id, v_item.product_id, v_item.roll_id, p_doc_id, v_linked_order_id,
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
                tenant_id, warehouse_id, location_id, product_id, roll_id, document_id, order_id,
                movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
            ) VALUES (
                v_tenant_id, v_doc.warehouse_id, v_item.location_id, v_item.product_id, v_item.roll_id, p_doc_id, v_linked_order_id,
                'OUTBOUND_' || COALESCE(v_doc.outbound_reason::text, 'SALE'), 'ON_HAND', -v_item.qty, v_item.unit_cost, v_new_qty, p_actor_id
            );
        END IF;
    END LOOP;

    -- 5.2 Mark linked disposal_hold_lots as DISPOSED when confirming a batch disposal slip
    IF v_doc.is_disposal THEN
        UPDATE disposal_hold_lots
        SET status = 'DISPOSED',
            updated_at = NOW()
        WHERE tenant_id = v_tenant_id
          AND disposal_document_id = p_doc_id
          AND status = 'IN_DISPOSAL_SLIP';
    END IF;

    -- 5.3 Opt-in "Khu chờ hủy" (DISPOSAL_HOLD): ONLY runs if p_disposal_holds is non-empty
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
        source_order_id = COALESCE(source_order_id, v_linked_order_id),
        allow_overdraft = p_allow_overdraft,
        override_reason = p_override_reason,
        approved_by = p_actor_id,
        approved_at = NOW()
    WHERE id = p_doc_id;

    -- 5.4 Sync linked Order fulfillment_status -> DISPATCHED atomically (FR-ORD-GIN Step 3)
    IF v_linked_order_id IS NOT NULL AND v_doc.outbound_reason = 'SALE' THEN
        UPDATE orders
        SET fulfillment_status = 'DISPATCHED',
            delivery_date = COALESCE(delivery_date, CURRENT_DATE)
        WHERE id = v_linked_order_id
          AND tenant_id = v_tenant_id
          AND order_status <> 'CANCELLED';
    END IF;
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
        'disposal_holds_created', v_created_holds,
        'linked_order_id', v_linked_order_id
    );
END;
$$;

GRANT EXECUTE ON FUNCTION rpc_confirm_outbound_slip(UUID, UUID, BOOLEAN, TEXT, JSONB) TO connector_app;
