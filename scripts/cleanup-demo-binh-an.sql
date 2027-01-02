-- ============================================================================
-- Kho Xưởng Bình An — Clean Wipe Script for DEMO- Prefixed Data
-- Surgically deletes ONLY records prefixed with 'DEMO-' (products, orders,
-- GRN/GIN documents, disposal hold lots, demo notifications, and their ledger
-- entries) before production go-live. Real operational data is NEVER touched.
-- ============================================================================

DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);
    PERFORM set_config('app.inv_rpc_bypass_guard', 'true', true);

    -- 1. Delete demo in-app notifications
    IF to_regclass('public.notifications') IS NOT NULL THEN
        DELETE FROM notifications
        WHERE tenant_id = v_tenant_id
          AND (title LIKE '[DEMO]%' OR entity_id LIKE 'DEMO-%' OR id::text LIKE 'd0000000-0000-4000-b000-%');
    END IF;

    -- 2. Delete demo disposal hold lots
    DELETE FROM disposal_hold_lots
    WHERE tenant_id = v_tenant_id
      AND (label_code LIKE 'DEMO-%' OR source_outbound_no LIKE 'DEMO-%');

    -- 3. Temporarily disable immutable ledger trigger ONLY inside this tx to wipe DEMO stock_movements
    ALTER TABLE stock_movements DISABLE TRIGGER no_update_delete_stock_movements;
    DELETE FROM stock_movements
    WHERE tenant_id = v_tenant_id
      AND (
          product_id IN (SELECT id FROM products WHERE tenant_id = v_tenant_id AND sku_code LIKE 'DEMO-%')
          OR document_id IN (SELECT id FROM inventory_documents WHERE tenant_id = v_tenant_id AND document_no LIKE 'DEMO-%')
          OR order_id IN (SELECT id FROM orders WHERE tenant_id = v_tenant_id AND order_no LIKE 'DEMO-%')
      );
    ALTER TABLE stock_movements ENABLE TRIGGER no_update_delete_stock_movements;

    -- 4. Delete demo stock balances
    DELETE FROM stock_balances
    WHERE tenant_id = v_tenant_id
      AND product_id IN (SELECT id FROM products WHERE tenant_id = v_tenant_id AND sku_code LIKE 'DEMO-%');

    -- 5. Delete demo outbound/inbound documents (items cascade)
    DELETE FROM inventory_documents
    WHERE tenant_id = v_tenant_id
      AND (
          document_no LIKE 'DEMO-%'
          OR ref_order_code LIKE 'DEMO-%'
          OR source_order_id IN (SELECT id FROM orders WHERE tenant_id = v_tenant_id AND order_no LIKE 'DEMO-%')
      );

    -- 6. Delete demo orders (order_items cascade)
    DELETE FROM orders
    WHERE tenant_id = v_tenant_id
      AND order_no LIKE 'DEMO-%';

    -- 7. Delete demo products
    DELETE FROM products
    WHERE tenant_id = v_tenant_id
      AND sku_code LIKE 'DEMO-%';

    -- 8. Delete demo storage locations
    DELETE FROM storage_locations
    WHERE tenant_id = v_tenant_id
      AND location_code LIKE 'DEMO-%';

    PERFORM set_config('app.inv_rpc_bypass_guard', 'false', true);
END
$$;
