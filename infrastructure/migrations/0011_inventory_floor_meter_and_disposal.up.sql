-- Migration 0011: FLOOR_METER Sellable Rounding Config, Brand Name Sync & Odd-Lot (< 1m) Disposal RPCs
-- Keeps stock_balances & document quantities at NUMERIC(12,2) for NCC / MISA reconciliation accuracy.
-- Adds sys_config key `sellable_rounding_mode = 'FLOOR_METER'` (e.g. 0.5m -> 0m sellable, 1.5m -> 1m sellable),
-- ensures `is_disposal = TRUE` on disposal slips, and exposes RLS-safe RPCs for odd-lot (< 1m) disposal
-- suggestions and disposal value tracking (strictly enforcing nxt.view_cost masking).

-- ---------------------------------------------------------------------------
-- 1. Seed FLOOR_METER config & sync tenant brand name ("Kho Xưởng Bình An")
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);

    UPDATE tenants
    SET name = 'Kho Xưởng Bình An'
    WHERE id = v_tenant_id AND name = 'Xưởng Kho Bình An';

    IF EXISTS (SELECT 1 FROM tenants WHERE id = v_tenant_id) THEN
        INSERT INTO sys_config (tenant_id, config_key, config_value, description)
        VALUES (
            v_tenant_id,
            'sellable_rounding_mode',
            'FLOOR_METER',
            'Làm tròn xuống mét nguyên (FLOOR) khi hiển thị/bán vải; DB vẫn giữ NUMERIC(12,2) để đối soát NCC/MISA'
        )
        ON CONFLICT (tenant_id, config_key) DO UPDATE
            SET config_value = EXCLUDED.config_value,
                description = EXCLUDED.description,
                updated_at = NOW();
    END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Enforce is_disposal flag consistency & add disposal tracking index
-- ---------------------------------------------------------------------------
UPDATE inventory_documents
SET is_disposal = TRUE
WHERE (outbound_reason = 'DISPOSAL' OR doc_type = 'DISPOSAL')
  AND is_disposal = FALSE;

CREATE INDEX IF NOT EXISTS idx_inventory_documents_disposal
    ON inventory_documents (tenant_id, warehouse_id, is_disposal, doc_status)
    WHERE is_disposal = TRUE;

-- ---------------------------------------------------------------------------
-- 3. RPC: Odd-Lot (< 1m) Fabric Disposal Suggestions (respects nxt.view_cost & RLS)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_get_odd_lot_disposal_suggestions()
RETURNS TABLE (
    product_id UUID,
    sku_code VARCHAR,
    width_cm NUMERIC,
    product_name VARCHAR,
    color_hex VARCHAR,
    pack_spec VARCHAR,
    unit VARCHAR,
    location_code VARCHAR,
    on_hand_qty NUMERIC,
    reserved_qty NUMERIC,
    sellable_floor_qty NUMERIC,
    odd_lot_qty NUMERIC,
    unit_cost NUMERIC,
    estimated_disposal_value NUMERIC,
    has_pending_disposal_slip BOOLEAN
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
    IF NOT (inv_has_permission('outbound.view') OR inv_has_permission('products.view')) THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing outbound.view or products.view permission.';
    END IF;

    RETURN QUERY
    WITH bal AS (
        SELECT
            sb.product_id,
            COALESCE(SUM(sb.on_hand_qty), 0)::numeric(12,2) AS on_hand,
            COALESCE(SUM(sb.reserved_qty), 0)::numeric(12,2) AS reserved
        FROM stock_balances sb
        WHERE sb.tenant_id = v_tenant_id
          AND (v_warehouse_id IS NULL OR sb.warehouse_id = v_warehouse_id)
        GROUP BY sb.product_id
    ),
    pending_disp AS (
        SELECT DISTINCT di.product_id
        FROM inventory_documents d
        JOIN inventory_document_items di ON di.document_id = d.id
        WHERE d.tenant_id = v_tenant_id
          AND (v_warehouse_id IS NULL OR d.warehouse_id = v_warehouse_id)
          AND (d.is_disposal = TRUE OR d.outbound_reason = 'DISPOSAL')
          AND d.doc_status IN ('NEW', 'PENDING')
    )
    SELECT
        p.id AS product_id,
        p.sku_code,
        p.width_cm,
        p.name AS product_name,
        p.color_hex,
        p.pack_spec,
        p.unit,
        sl.location_code,
        b.on_hand AS on_hand_qty,
        b.reserved AS reserved_qty,
        FLOOR(GREATEST(0, b.on_hand - b.reserved))::numeric(12,2) AS sellable_floor_qty,
        ROUND(b.on_hand - FLOOR(b.on_hand), 2)::numeric(12,2) AS odd_lot_qty,
        CASE WHEN v_can_view_cost THEN COALESCE(NULLIF(p.avg_cost_price, 0), p.default_cost) ELSE NULL END AS unit_cost,
        CASE
            WHEN v_can_view_cost THEN ROUND(
                (b.on_hand - FLOOR(b.on_hand)) * COALESCE(NULLIF(p.avg_cost_price, 0), p.default_cost),
                0
            )
            ELSE NULL
        END AS estimated_disposal_value,
        (pd.product_id IS NOT NULL) AS has_pending_disposal_slip
    FROM products p
    JOIN bal b ON b.product_id = p.id
    LEFT JOIN storage_locations sl ON sl.location_id = p.default_location_id
    LEFT JOIN pending_disp pd ON pd.product_id = p.id
    WHERE p.tenant_id = v_tenant_id
      AND p.status = 'ACTIVE'
      AND p.item_type = 'FABRIC'
      AND (b.on_hand - FLOOR(b.on_hand)) > 0
    ORDER BY (b.on_hand - FLOOR(b.on_hand)) DESC, p.sku_code ASC;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. RPC: Disposal Summary Tracker (total qty & value of confirmed/pending disposals)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_get_disposal_summary()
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
    v_rounding_mode TEXT := 'FLOOR_METER';
    v_confirmed_count INT := 0;
    v_pending_count INT := 0;
    v_total_qty NUMERIC(12,2) := 0;
    v_total_val NUMERIC(15,2) := 0;
BEGIN
    IF NOT (inv_has_permission('outbound.view') OR inv_has_permission('products.view')) THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing outbound.view or products.view permission.';
    END IF;

    SELECT COALESCE(sc.config_value, 'FLOOR_METER') INTO v_rounding_mode
    FROM sys_config sc
    WHERE sc.tenant_id = v_tenant_id AND sc.config_key = 'sellable_rounding_mode'
    LIMIT 1;

    SELECT
        COUNT(*) FILTER (WHERE d.doc_status = 'CONFIRMED'),
        COUNT(*) FILTER (WHERE d.doc_status IN ('NEW', 'PENDING'))
    INTO v_confirmed_count, v_pending_count
    FROM inventory_documents d
    WHERE d.tenant_id = v_tenant_id
      AND (v_warehouse_id IS NULL OR d.warehouse_id = v_warehouse_id)
      AND (d.is_disposal = TRUE OR d.outbound_reason = 'DISPOSAL');

    SELECT
        COALESCE(SUM(di.qty), 0)::numeric(12,2),
        COALESCE(SUM(ROUND(di.qty * COALESCE(di.unit_cost, NULLIF(p.avg_cost_price, 0), p.default_cost, 0), 0)), 0)::numeric(15,2)
    INTO v_total_qty, v_total_val
    FROM inventory_documents d
    JOIN inventory_document_items di ON di.document_id = d.id
    JOIN products p ON p.id = di.product_id
    WHERE d.tenant_id = v_tenant_id
      AND (v_warehouse_id IS NULL OR d.warehouse_id = v_warehouse_id)
      AND (d.is_disposal = TRUE OR d.outbound_reason = 'DISPOSAL')
      AND d.doc_status = 'CONFIRMED';

    RETURN jsonb_build_object(
        'rounding_mode', COALESCE(v_rounding_mode, 'FLOOR_METER'),
        'confirmed_slip_count', v_confirmed_count,
        'pending_slip_count', v_pending_count,
        'total_disposed_qty', v_total_qty,
        'total_disposed_value', CASE WHEN v_can_view_cost THEN v_total_val ELSE NULL END
    );
END;
$$;

GRANT EXECUTE ON FUNCTION rpc_get_odd_lot_disposal_suggestions() TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_get_disposal_summary() TO connector_app;
