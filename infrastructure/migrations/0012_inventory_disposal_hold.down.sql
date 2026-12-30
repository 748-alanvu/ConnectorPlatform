-- Rollback 0012: Remove disposal_hold_lots, batch disposal RPCs, and supports_odd_lot_disposal

DROP FUNCTION IF EXISTS rpc_get_disposal_hold_report(DATE, DATE, VARCHAR);
DROP FUNCTION IF EXISTS rpc_create_batch_disposal_slip_from_holds(UUID[], UUID, VARCHAR, TEXT);
DROP FUNCTION IF EXISTS rpc_confirm_outbound_slip(UUID, UUID, BOOLEAN, TEXT, JSONB);

-- Restore 4-arg rpc_confirm_outbound_slip from migration 0008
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
            RAISE EXCEPTION 'INSUFFICIENT_STOCK: Product % has insufficient stock.', v_item.product_id;
        END IF;

        v_new_qty := GREATEST(0, ROUND(COALESCE(v_bal.on_hand_qty, 0) - v_item.qty, 2));

        UPDATE stock_balances
        SET on_hand_qty = v_new_qty,
            reserved_qty = GREATEST(0, ROUND(reserved_qty - CASE WHEN v_doc.outbound_reason = 'SALE' THEN v_item.qty ELSE 0 END, 2)),
            version = version + 1,
            updated_at = NOW()
        WHERE id = v_bal.id;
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

    RETURN jsonb_build_object('document_id', v_doc.id, 'status', 'CONFIRMED', 'idempotent_replay', false);
END;
$$;
GRANT EXECUTE ON FUNCTION rpc_confirm_outbound_slip(UUID, UUID, BOOLEAN, TEXT) TO connector_app;

DROP TABLE IF EXISTS disposal_hold_lots;

DROP VIEW IF EXISTS v_products_public;
ALTER TABLE products DROP COLUMN IF EXISTS supports_odd_lot_disposal;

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
