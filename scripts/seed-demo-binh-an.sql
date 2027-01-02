-- ============================================================================
-- Kho Xưởng Bình An — Idempotent Demo Seed Script (5 Realistic Scenarios)
-- Safe to run multiple times (deterministic UUIDs + ON CONFLICT DO NOTHING).
-- All demo entities use the 'DEMO-' prefix for clean surgical removal via
-- scripts/cleanup-demo-binh-an.sql before production go-live.
-- ============================================================================

DO $$
DECLARE
    v_tenant_id     UUID := '00000000-0000-0000-0000-000000000001'::uuid;
    v_wh_id         UUID := '00000000-0000-0000-0000-000000000101'::uuid;
    v_loc_default   UUID := '00000000-0000-0000-0000-000000000201'::uuid;

    -- Deterministic Demo Product UUIDs
    v_p_va01        UUID := 'd0000000-0000-4000-b000-000000000001'::uuid;
    v_p_va02        UUID := 'd0000000-0000-4000-b000-000000000002'::uuid;
    v_p_va03        UUID := 'd0000000-0000-4000-b000-000000000003'::uuid;
    v_p_va04        UUID := 'd0000000-0000-4000-b000-000000000004'::uuid;
    v_p_pk01        UUID := 'd0000000-0000-4000-b000-000000000005'::uuid;

    -- Deterministic Demo Location UUIDs
    v_loc_va01      UUID := 'd0000000-0000-4000-b000-000000000101'::uuid;
    v_loc_va02      UUID := 'd0000000-0000-4000-b000-000000000102'::uuid;
    v_loc_va03      UUID := 'd0000000-0000-4000-b000-000000000103'::uuid;
    v_loc_va04      UUID := 'd0000000-0000-4000-b000-000000000104'::uuid;

    -- Deterministic Demo Document UUIDs (GRN & GIN)
    v_grn_conf      UUID := 'd0000000-0000-4000-b000-000000000201'::uuid;
    v_grn_draft     UUID := 'd0000000-0000-4000-b000-000000000202'::uuid;
    v_gin_draft     UUID := 'd0000000-0000-4000-b000-000000000203'::uuid;
    v_gin_conf      UUID := 'd0000000-0000-4000-b000-000000000204'::uuid;

    -- Deterministic Demo Order UUIDs
    v_ord_draft     UUID := 'd0000000-0000-4000-b000-000000000301'::uuid;
    v_ord_conf      UUID := 'd0000000-0000-4000-b000-000000000302'::uuid;
    v_ord_disp      UUID := 'd0000000-0000-4000-b000-000000000303'::uuid;

    -- Deterministic Disposal Hold UUID
    v_hold_1        UUID := 'd0000000-0000-4000-b000-000000000401'::uuid;

    -- Resolved Staff Actor UUIDs from existing inventory_users
    v_u_owner       UUID;
    v_u_mgr         UUID;
    v_u_staff       UUID;
    v_u_sales       UUID;
    v_u_fallback    UUID;

    v_inserted      INT;
BEGIN
    -- Set tenant & bypass guard context for clean transactional seeding under FORCE RLS
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);
    PERFORM set_config('app.current_warehouse_id', v_wh_id::text, true);
    PERFORM set_config('app.inv_rpc_bypass_guard', 'true', true);

    -- Ensure base tenant & default warehouse exist
    INSERT INTO tenants (id, name, status)
    VALUES (v_tenant_id, 'Kho Xưởng Bình An', 'active')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO warehouses (id, tenant_id, code, name, address, is_default, is_active)
    VALUES (
        v_wh_id, v_tenant_id, 'KHO_BINH_AN', 'Kho Bình An',
        '199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM', TRUE, TRUE
    )
    ON CONFLICT (tenant_id, code) DO NOTHING;

    -- Resolve actual warehouse_id & default location_id in case DB used different UUIDs
    SELECT id INTO v_wh_id
    FROM warehouses
    WHERE tenant_id = v_tenant_id
    ORDER BY is_default DESC, created_at ASC
    LIMIT 1;

    INSERT INTO storage_locations (location_id, tenant_id, warehouse_id, location_code, location_type, name)
    VALUES (v_loc_default, v_tenant_id, v_wh_id, 'DEFAULT', 'DEFAULT', 'Vị trí mặc định Kho Bình An')
    ON CONFLICT (warehouse_id, location_code) DO NOTHING;

    SELECT location_id INTO v_loc_default
    FROM storage_locations
    WHERE tenant_id = v_tenant_id AND warehouse_id = v_wh_id AND location_code = 'DEFAULT'
    LIMIT 1;

    -- Ensure menu_visibility_config & notification_role_rules exist for the real Binh An tenant_id
    IF to_regclass('public.menu_visibility_config') IS NOT NULL THEN
        INSERT INTO menu_visibility_config (tenant_id, menu_key, is_visible, updated_by)
        VALUES
            (v_tenant_id, 'nxt', TRUE, 'seed_demo'),
            (v_tenant_id, 'available_stock', TRUE, 'seed_demo'),
            (v_tenant_id, 'orders', TRUE, 'seed_demo'),
            (v_tenant_id, 'products', TRUE, 'seed_demo'),
            (v_tenant_id, 'inbound', TRUE, 'seed_demo'),
            (v_tenant_id, 'outbound', TRUE, 'seed_demo'),
            (v_tenant_id, 'disposal', TRUE, 'seed_demo'),
            (v_tenant_id, 'notifications', TRUE, 'seed_demo'),
            (v_tenant_id, 'eod', TRUE, 'seed_demo'),
            (v_tenant_id, 'users', TRUE, 'seed_demo')
        ON CONFLICT (tenant_id, menu_key) DO NOTHING;
    END IF;

    IF to_regclass('public.notification_role_rules') IS NOT NULL THEN
        INSERT INTO notification_role_rules (tenant_id, event_type, role_code, enabled, updated_by)
        VALUES
            (v_tenant_id, 'USER_PENDING_APPROVAL', 'OWNER', TRUE, 'seed_demo'),
            (v_tenant_id, 'USER_PENDING_APPROVAL', 'ADMIN', TRUE, 'seed_demo'),
            (v_tenant_id, 'ORDER_CREATED', 'OWNER', TRUE, 'seed_demo'),
            (v_tenant_id, 'ORDER_CREATED', 'ADMIN', TRUE, 'seed_demo'),
            (v_tenant_id, 'ORDER_CREATED', 'WAREHOUSE_MANAGER', TRUE, 'seed_demo'),
            (v_tenant_id, 'ORDER_CONFIRMED', 'OWNER', TRUE, 'seed_demo'),
            (v_tenant_id, 'ORDER_CONFIRMED', 'ADMIN', TRUE, 'seed_demo'),
            (v_tenant_id, 'ORDER_CONFIRMED', 'WAREHOUSE_MANAGER', TRUE, 'seed_demo'),
            (v_tenant_id, 'ORDER_CONFIRMED', 'WAREHOUSE_STAFF', TRUE, 'seed_demo'),
            (v_tenant_id, 'GRN_CREATED', 'OWNER', TRUE, 'seed_demo'),
            (v_tenant_id, 'GRN_CREATED', 'ADMIN', TRUE, 'seed_demo'),
            (v_tenant_id, 'GRN_CREATED', 'WAREHOUSE_MANAGER', TRUE, 'seed_demo'),
            (v_tenant_id, 'GRN_CREATED', 'ACCOUNTANT', TRUE, 'seed_demo'),
            (v_tenant_id, 'GIN_CREATED', 'OWNER', TRUE, 'seed_demo'),
            (v_tenant_id, 'GIN_CREATED', 'ADMIN', TRUE, 'seed_demo'),
            (v_tenant_id, 'GIN_CREATED', 'WAREHOUSE_MANAGER', TRUE, 'seed_demo'),
            (v_tenant_id, 'DISPOSAL_REQUESTED', 'OWNER', TRUE, 'seed_demo'),
            (v_tenant_id, 'DISPOSAL_REQUESTED', 'ADMIN', TRUE, 'seed_demo'),
            (v_tenant_id, 'DISPOSAL_REQUESTED', 'WAREHOUSE_MANAGER', TRUE, 'seed_demo'),
            (v_tenant_id, 'DISPOSAL_REQUESTED', 'ACCOUNTANT', TRUE, 'seed_demo'),
            (v_tenant_id, 'RETROACTIVE_APPROVAL_REQUESTED', 'OWNER', TRUE, 'seed_demo'),
            (v_tenant_id, 'RETROACTIVE_APPROVAL_REQUESTED', 'ADMIN', TRUE, 'seed_demo'),
            (v_tenant_id, 'RETROACTIVE_APPROVAL_REQUESTED', 'ACCOUNTANT', TRUE, 'seed_demo')
        ON CONFLICT (tenant_id, event_type, role_code) DO NOTHING;
    END IF;

    -- Resolve active business users for created_by / confirmed_by (FR-ORD-AUDIT)
    SELECT u.id INTO v_u_owner
    FROM inventory_users u JOIN roles r ON r.id = u.role_id
    WHERE u.tenant_id = v_tenant_id AND r.code IN ('OWNER', 'ADMIN') AND u.status = 'ACTIVE'
    ORDER BY (r.code = 'OWNER') DESC, u.created_at ASC LIMIT 1;

    SELECT u.id INTO v_u_mgr
    FROM inventory_users u JOIN roles r ON r.id = u.role_id
    WHERE u.tenant_id = v_tenant_id AND r.code = 'WAREHOUSE_MANAGER' AND u.status = 'ACTIVE'
    ORDER BY u.created_at ASC LIMIT 1;

    SELECT u.id INTO v_u_staff
    FROM inventory_users u JOIN roles r ON r.id = u.role_id
    WHERE u.tenant_id = v_tenant_id AND r.code = 'WAREHOUSE_STAFF' AND u.status = 'ACTIVE'
    ORDER BY u.created_at ASC LIMIT 1;

    SELECT u.id INTO v_u_sales
    FROM inventory_users u JOIN roles r ON r.id = u.role_id
    WHERE u.tenant_id = v_tenant_id AND r.code = 'SALES' AND u.status = 'ACTIVE'
    ORDER BY u.created_at ASC LIMIT 1;

    SELECT u.id INTO v_u_fallback
    FROM inventory_users u
    WHERE u.tenant_id = v_tenant_id AND u.status = 'ACTIVE'
    ORDER BY u.created_at ASC LIMIT 1;

    v_u_owner := COALESCE(v_u_owner, v_u_fallback);
    v_u_mgr   := COALESCE(v_u_mgr, v_u_owner);
    v_u_staff := COALESCE(v_u_staff, v_u_mgr);
    v_u_sales := COALESCE(v_u_sales, v_u_owner);

    -- -------------------------------------------------------------------------
    -- 1. Storage Locations for Demo Fabrics (SKU_LOCATION)
    -- -------------------------------------------------------------------------
    INSERT INTO storage_locations (location_id, tenant_id, warehouse_id, location_code, location_type, name)
    VALUES
        (v_loc_va01, v_tenant_id, v_wh_id, 'DEMO-VA01-280', 'SKU_LOCATION', 'Vị trí tem kho DEMO-VA01-280'),
        (v_loc_va02, v_tenant_id, v_wh_id, 'DEMO-VA02-320', 'SKU_LOCATION', 'Vị trí tem kho DEMO-VA02-320'),
        (v_loc_va03, v_tenant_id, v_wh_id, 'DEMO-VA03-280', 'SKU_LOCATION', 'Vị trí tem kho DEMO-VA03-280'),
        (v_loc_va04, v_tenant_id, v_wh_id, 'DEMO-VA04-320', 'SKU_LOCATION', 'Vị trí tem kho DEMO-VA04-320')
    ON CONFLICT (warehouse_id, location_code) DO NOTHING;

    SELECT location_id INTO v_loc_va01 FROM storage_locations WHERE warehouse_id = v_wh_id AND location_code = 'DEMO-VA01-280' LIMIT 1;
    SELECT location_id INTO v_loc_va02 FROM storage_locations WHERE warehouse_id = v_wh_id AND location_code = 'DEMO-VA02-320' LIMIT 1;
    SELECT location_id INTO v_loc_va03 FROM storage_locations WHERE warehouse_id = v_wh_id AND location_code = 'DEMO-VA03-280' LIMIT 1;
    SELECT location_id INTO v_loc_va04 FROM storage_locations WHERE warehouse_id = v_wh_id AND location_code = 'DEMO-VA04-320' LIMIT 1;

    -- -------------------------------------------------------------------------
    -- 2. Products (5 Demo SKUs: 4 FABRIC w/ odd-lot disposal + 1 ACCESSORY w/o)
    -- -------------------------------------------------------------------------
    INSERT INTO products (
        id, tenant_id, sku_code, width_cm, raw_spec_label, name, item_type, category,
        fabric_group, color_code, color_name, color_hex, composition, description,
        pack_spec, unit, conversion_factor, default_location_id, min_stock_qty,
        default_cost, avg_cost_price, sale_price, attributes, supports_odd_lot_disposal, status
    ) VALUES
        (
            v_p_va01, v_tenant_id, 'DEMO-VA01-280', 280, 'DEMO-VA01-280cm',
            'Vải Cotton Cản Sáng Demo – Trắng Kem', 'FABRIC', 'Vải rèm cản sáng',
            'DEMO-VA01', '01', 'Trắng kem', '#f5f0e6', '100% Polyester',
            'Mẫu vải rèm cản sáng 85% khổ 280cm dùng cho kịch bản demo.',
            'Cây 50m', 'm', 1, v_loc_va01, 20, 85000, 85000, 120000, '{}'::jsonb, TRUE, 'ACTIVE'
        ),
        (
            v_p_va02, v_tenant_id, 'DEMO-VA02-320', 320, 'DEMO-VA02-320+-5cm',
            'Vải Gấm Rèm Demo – Xám Ghi', 'FABRIC', 'Vải gấm cao cấp',
            'DEMO-VA02', '02', 'Xám ghi', '#64748b', '100% Polyester dệt 3 lớp',
            'Mẫu vải gấm khổ 320cm ±5cm dùng cho kịch bản xác nhận xuất kho.',
            'Cây 40m', 'm', 1, v_loc_va02, 20, 130000, 130000, 175000, '{"tolerance_note":"±5cm"}'::jsonb, TRUE, 'ACTIVE'
        ),
        (
            v_p_va03, v_tenant_id, 'DEMO-VA03-280', 280, 'DEMO-VA03-280cm',
            'Vải Linen Chống Nắng Demo – Be Sáng', 'FABRIC', 'Vải Linen tự nhiên',
            'DEMO-VA03', '03', 'Be sáng', '#e7dcc8', 'Linen pha Polyester',
            'Mẫu vải linen khổ 280cm có tồn lẻ (<1m) và khúc chờ hủy demo.',
            'Cây 50m', 'm', 1, v_loc_va03, 15, 115000, 115000, 155000, '{}'::jsonb, TRUE, 'ACTIVE'
        ),
        (
            v_p_va04, v_tenant_id, 'DEMO-VA04-320', 320, 'DEMO-VA04-320cm',
            'Vải Voan Mịn Demo – Trắng Sữa', 'FABRIC', 'Vải voan trang trí',
            'DEMO-VA04', '04', 'Trắng sữa', '#f8fafc', '100% Voan mềm',
            'Mẫu vải voan khổ 320cm cho phiếu nhập nháp và tạo đơn mới.',
            'Cây 50m', 'm', 1, v_loc_va04, 15, 65000, 65000, 95000, '{}'::jsonb, TRUE, 'ACTIVE'
        ),
        (
            v_p_pk01, v_tenant_id, 'DEMO-PK01', NULL, NULL,
            'Thanh Ray Nhôm Trắng 2.4m (Demo)', 'ACCESSORY', 'Thanh ray & phụ kiện treo',
            NULL, NULL, 'Trắng sơn tĩnh điện', '#cbd5e1', 'Nhôm định hình',
            'Phụ kiện thanh ray (supports_odd_lot_disposal = FALSE — không hiển thị checkbox khúc dư hủy).',
            'Hộp 10 cây', 'cây', 10, v_loc_default, 10, 110000, 110000, 160000, '{"length_m":2.4,"box_qty":10}'::jsonb, FALSE, 'ACTIVE'
        )
    ON CONFLICT DO NOTHING;

    -- Resolve actual product UUIDs if already present
    SELECT id INTO v_p_va01 FROM products WHERE tenant_id = v_tenant_id AND sku_code = 'DEMO-VA01-280' LIMIT 1;
    SELECT id INTO v_p_va02 FROM products WHERE tenant_id = v_tenant_id AND sku_code = 'DEMO-VA02-320' LIMIT 1;
    SELECT id INTO v_p_va03 FROM products WHERE tenant_id = v_tenant_id AND sku_code = 'DEMO-VA03-280' LIMIT 1;
    SELECT id INTO v_p_va04 FROM products WHERE tenant_id = v_tenant_id AND sku_code = 'DEMO-VA04-320' LIMIT 1;
    SELECT id INTO v_p_pk01 FROM products WHERE tenant_id = v_tenant_id AND sku_code = 'DEMO-PK01' LIMIT 1;

    -- -------------------------------------------------------------------------
    -- 3. GRN 1 (CONFIRMED — Opening Stock) & GRN 2 (DRAFT — Editable/Deletable)
    -- -------------------------------------------------------------------------
    INSERT INTO inventory_documents (
        id, tenant_id, document_no, doc_type, doc_status, warehouse_id,
        supplier_code, supplier_name, external_doc_no, doc_date,
        is_disposal, is_leftover_return, note,
        created_by, approved_by, confirmed_by, approved_at
    ) VALUES (
        v_grn_conf, v_tenant_id, 'DEMO-PN-001', 'INBOUND', 'CONFIRMED', v_wh_id,
        'NCC-01', 'Nhà máy Dệt Minh Khai (Demo)', 'DEMO-HD-001', CURRENT_DATE - INTERVAL '3 days',
        FALSE, FALSE, 'Phiếu nhập đầu kỳ demo (100% chứng từ NCC, tạo tồn kho cho 5 SKU DEMO).',
        v_u_staff, v_u_mgr, v_u_mgr, NOW() - INTERVAL '3 days'
    )
    ON CONFLICT (tenant_id, document_no) DO NOTHING;

    GET DIAGNOSTICS v_inserted = ROW_COUNT;

    -- Only insert items, stock_balances, and opening INBOUND ledger rows on first seed run!
    IF v_inserted > 0 THEN
        INSERT INTO inventory_document_items (
            tenant_id, document_id, product_id, location_id, qty, unit_cost, condition, pack_spec, unit, note
        ) VALUES
            (v_tenant_id, v_grn_conf, v_p_va01, v_loc_va01, 150.00, 85000, 'GOOD', 'Cây 50m', 'm', '3 cây nguyên'),
            (v_tenant_id, v_grn_conf, v_p_va02, v_loc_va02, 120.00, 130000, 'GOOD', 'Cây 40m', 'm', '3 cây nguyên'),
            (v_tenant_id, v_grn_conf, v_p_va03, v_loc_va03, 100.00, 115000, 'GOOD', 'Cây 50m', 'm', '2 cây nguyên'),
            (v_tenant_id, v_grn_conf, v_p_va04, v_loc_va04, 80.00, 65000, 'GOOD', 'Cây 50m', 'm', 'Nhập đầu kỳ'),
            (v_tenant_id, v_grn_conf, v_p_pk01, v_loc_default, 60.00, 110000, 'GOOD', 'Hộp 10 cây', 'cây', '6 hộp');

        -- Opening stock balances (before Order 2 reservation & Order 3 dispatch)
        INSERT INTO stock_balances (tenant_id, warehouse_id, product_id, location_id, on_hand_qty, reserved_qty, damaged_qty)
        VALUES
            (v_tenant_id, v_wh_id, v_p_va01, v_loc_va01, 150.00, 0.00, 0.00),
            (v_tenant_id, v_wh_id, v_p_va02, v_loc_va02, 120.00, 0.00, 0.00),
            (v_tenant_id, v_wh_id, v_p_va03, v_loc_va03, 100.00, 0.00, 0.00),
            (v_tenant_id, v_wh_id, v_p_va04, v_loc_va04, 80.00, 0.00, 0.00),
            (v_tenant_id, v_wh_id, v_p_pk01, v_loc_default, 60.00, 0.00, 0.00)
        ON CONFLICT (warehouse_id, product_id, location_id) DO NOTHING;

        -- Immutable INBOUND ledger entries
        INSERT INTO stock_movements (
            tenant_id, warehouse_id, location_id, product_id, document_id,
            movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
        ) VALUES
            (v_tenant_id, v_wh_id, v_loc_va01, v_p_va01, v_grn_conf, 'INBOUND', 'ON_HAND', 150.00, 85000, 150.00, v_u_mgr),
            (v_tenant_id, v_wh_id, v_loc_va02, v_p_va02, v_grn_conf, 'INBOUND', 'ON_HAND', 120.00, 130000, 120.00, v_u_mgr),
            (v_tenant_id, v_wh_id, v_loc_va03, v_p_va03, v_grn_conf, 'INBOUND', 'ON_HAND', 100.00, 115000, 100.00, v_u_mgr),
            (v_tenant_id, v_wh_id, v_loc_va04, v_p_va04, v_grn_conf, 'INBOUND', 'ON_HAND', 80.00, 65000, 80.00, v_u_mgr),
            (v_tenant_id, v_wh_id, v_loc_default, v_p_pk01, v_grn_conf, 'INBOUND', 'ON_HAND', 60.00, 110000, 60.00, v_u_mgr);
    END IF;

    -- GRN 2 (DRAFT — ready to edit/delete/confirm)
    INSERT INTO inventory_documents (
        id, tenant_id, document_no, doc_type, doc_status, warehouse_id,
        supplier_code, supplier_name, external_doc_no, doc_date,
        is_disposal, is_leftover_return, note, created_by
    ) VALUES (
        v_grn_draft, v_tenant_id, 'DEMO-PN-002', 'INBOUND', 'DRAFT', v_wh_id,
        'NCC-02', 'Công ty Vải Á Châu (Demo)', 'DEMO-HD-002', CURRENT_DATE,
        FALSE, FALSE, 'Phiếu nhập nháp (DRAFT) — sẵn sàng để demo sửa, xóa hoặc xác nhận nhập kho.',
        v_u_staff
    )
    ON CONFLICT (tenant_id, document_no) DO NOTHING;

    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    IF v_inserted > 0 THEN
        INSERT INTO inventory_document_items (
            tenant_id, document_id, product_id, location_id, qty, unit_cost, condition, pack_spec, unit, note
        ) VALUES
            (v_tenant_id, v_grn_draft, v_p_va04, v_loc_va04, 40.00, 68000, 'GOOD', 'Cây 50m', 'm', 'Lô nhập bổ sung'),
            (v_tenant_id, v_grn_draft, v_p_pk01, v_loc_default, 20.00, 112000, 'GOOD', 'Hộp 10 cây', 'cây', '2 hộp phụ kiện');
    END IF;

    -- -------------------------------------------------------------------------
    -- 4. Scenario 1: Order DRAFT (DEMO-DH-001) — Ready for "Xác nhận đơn"
    -- -------------------------------------------------------------------------
    INSERT INTO orders (
        id, tenant_id, order_no, order_date, order_status, fulfillment_status, payment_status,
        customer_name, customer_phone, customer_email, delivery_address, pickup_address,
        salesperson_name, bank_account_info, payment_method,
        discount_pct, vat_pct, shipping_fee, subtotal_amount, discount_amount, vat_amount, total_amount,
        created_by
    ) VALUES (
        v_ord_draft, v_tenant_id, 'DEMO-DH-001', CURRENT_DATE, 'DRAFT', 'UNFULFILLED', 'UNPAID',
        'Công ty Nội Thất Hoàng Gia (Demo)', '0908 100 201', 'demo.hoanggia@example.com',
        '18 Thảo Điền, TP. Thủ Đức, TP.HCM', '199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM',
        'Nguyễn Ngọc Anh Tuấn', '5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng', 'BANK_TRANSFER',
        0, 0, 50000, 3640000, 0, 0, 3690000,
        v_u_sales
    )
    ON CONFLICT (tenant_id, order_no) DO NOTHING;

    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    IF v_inserted > 0 THEN
        INSERT INTO order_items (
            tenant_id, order_id, product_id, sku_code, product_name, color_name,
            pack_spec, unit, sets_qty, qty, unit_price, note
        ) VALUES
            (v_tenant_id, v_ord_draft, v_p_va01, 'DEMO-VA01-280', 'Vải Cotton Cản Sáng Demo – Trắng Kem', 'Trắng kem',
             'Cây 50m', 'm', 4, 25.00, 120000, 'Cắt rèm phòng khách 2 lớp — sẵn sàng bấm Xác nhận đơn'),
            (v_tenant_id, v_ord_draft, v_p_pk01, 'DEMO-PK01', 'Thanh Ray Nhôm Trắng 2.4m (Demo)', 'Trắng sơn tĩnh điện',
             'Hộp 10 cây', 'cây', 0, 4.00, 160000, 'Kèm bát treo tiêu chuẩn');
    END IF;

    -- -------------------------------------------------------------------------
    -- 5. Scenario 2: Order CONFIRMED (DEMO-DH-002) + Linked DRAFT SALE Outbound (DEMO-PX-001)
    -- -------------------------------------------------------------------------
    INSERT INTO orders (
        id, tenant_id, order_no, order_date, order_status, fulfillment_status, payment_status,
        customer_name, customer_phone, customer_email, delivery_address, pickup_address,
        salesperson_name, bank_account_info, payment_method,
        discount_pct, vat_pct, shipping_fee, subtotal_amount, discount_amount, vat_amount, total_amount,
        created_by, confirmed_by, confirmed_at
    ) VALUES (
        v_ord_conf, v_tenant_id, 'DEMO-DH-002', CURRENT_DATE, 'CONFIRMED', 'UNFULFILLED', 'UNPAID',
        'Rèm Cửa Minh Khang (Demo)', '0912 200 302', 'demo.minhkhang@example.com',
        '45 Nguyễn Văn Trỗi, Phú Nhuận, TP.HCM', '199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM',
        'Nguyễn Ngọc Anh Tuấn', '5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng', 'BANK_TRANSFER',
        0, 0, 0, 6210000, 0, 0, 6210000,
        v_u_sales, v_u_owner, NOW() - INTERVAL '2 hours'
    )
    ON CONFLICT (tenant_id, order_no) DO NOTHING;

    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    IF v_inserted > 0 THEN
        INSERT INTO order_items (
            tenant_id, order_id, product_id, sku_code, product_name, color_name,
            pack_spec, unit, sets_qty, qty, unit_price, note
        ) VALUES
            (v_tenant_id, v_ord_conf, v_p_va02, 'DEMO-VA02-320', 'Vải Gấm Rèm Demo – Xám Ghi', 'Xám ghi',
             'Cây 40m', 'm', 5, 30.00, 175000, 'Có thể tick checkbox khúc dư chờ hủy khi xác nhận xuất'),
            (v_tenant_id, v_ord_conf, v_p_pk01, 'DEMO-PK01', 'Thanh Ray Nhôm Trắng 2.4m (Demo)', 'Trắng sơn tĩnh điện',
             'Hộp 10 cây', 'cây', 0, 6.00, 160000, 'Phụ kiện không hiển thị checkbox khúc dư hủy');

        -- Reserve stock matching CONFIRMED order
        UPDATE stock_balances
        SET reserved_qty = ROUND(reserved_qty + 30.00, 2), version = version + 1, updated_at = NOW()
        WHERE warehouse_id = v_wh_id AND product_id = v_p_va02 AND location_id = v_loc_va02;

        UPDATE stock_balances
        SET reserved_qty = ROUND(reserved_qty + 6.00, 2), version = version + 1, updated_at = NOW()
        WHERE warehouse_id = v_wh_id AND product_id = v_p_pk01 AND location_id = v_loc_default;

        INSERT INTO stock_movements (
            tenant_id, warehouse_id, location_id, product_id, order_id,
            movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
        ) VALUES
            (v_tenant_id, v_wh_id, v_loc_va02, v_p_va02, v_ord_conf, 'ORDER_CONFIRMED_RESERVE', 'RESERVED', 30.00, 130000, 30.00, v_u_owner),
            (v_tenant_id, v_wh_id, v_loc_default, v_p_pk01, v_ord_conf, 'ORDER_CONFIRMED_RESERVE', 'RESERVED', 6.00, 110000, 6.00, v_u_owner);

        -- Auto-linked DRAFT SALE Outbound Slip ready for Warehouse confirmation
        INSERT INTO inventory_documents (
            id, tenant_id, document_no, doc_type, doc_status, outbound_reason, warehouse_id,
            source_order_id, ref_order_code, receiver_name, pickup_address, doc_date,
            is_disposal, note, created_by
        ) VALUES (
            v_gin_draft, v_tenant_id, 'DEMO-PX-001', 'OUTBOUND', 'DRAFT', 'SALE', v_wh_id,
            v_ord_conf, 'DEMO-DH-002', 'Rèm Cửa Minh Khang (Demo)',
            'Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM', CURRENT_DATE,
            FALSE, 'Phiếu xuất bán tự động sinh từ đơn hàng DEMO-DH-002 — sẵn sàng demo Xác nhận xuất kho.',
            v_u_owner
        )
        ON CONFLICT (tenant_id, document_no) DO NOTHING;

        INSERT INTO inventory_document_items (
            tenant_id, document_id, product_id, location_id, qty, pack_spec, unit, note
        ) VALUES
            (v_tenant_id, v_gin_draft, v_p_va02, v_loc_va02, 30.00, 'Cây 40m', 'm', 'Cắt theo đơn DEMO-DH-002'),
            (v_tenant_id, v_gin_draft, v_p_pk01, v_loc_default, 6.00, 'Hộp 10 cây', 'cây', 'Phụ kiện đi kèm');
    END IF;

    -- -------------------------------------------------------------------------
    -- 6. Scenario 3: Order DISPATCHED (DEMO-DH-003) + CONFIRMED GIN (DEMO-PX-002)
    --    + Fabric Remnant (< 1m) in Khu chờ hủy (/disposal)
    -- -------------------------------------------------------------------------
    INSERT INTO orders (
        id, tenant_id, order_no, order_date, delivery_date, payment_date,
        order_status, fulfillment_status, payment_status,
        customer_name, customer_phone, customer_email, delivery_address, pickup_address,
        salesperson_name, bank_account_info, payment_method,
        discount_pct, vat_pct, shipping_fee, subtotal_amount, discount_amount, vat_amount, total_amount,
        created_by, confirmed_by, confirmed_at
    ) VALUES (
        v_ord_disp, v_tenant_id, 'DEMO-DH-003', CURRENT_DATE - INTERVAL '1 day', CURRENT_DATE, CURRENT_DATE - INTERVAL '1 day',
        'CONFIRMED', 'DISPATCHED', 'PAID',
        'Studio Kiến Trúc An Phú (Demo)', '0933 300 403', 'demo.anphu@example.com',
        '88 Song Hành, An Phú, TP. Thủ Đức, TP.HCM', '199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM',
        'Nguyễn Ngọc Anh Tuấn', '5601976 (ACB) - Chủ TK: Nguyễn Văn Dũng', 'BANK_TRANSFER',
        0, 0, 0, 3100000, 0, 0, 3100000,
        v_u_sales, v_u_owner, NOW() - INTERVAL '1 day'
    )
    ON CONFLICT (tenant_id, order_no) DO NOTHING;

    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    IF v_inserted > 0 THEN
        INSERT INTO order_items (
            tenant_id, order_id, product_id, sku_code, product_name, color_name,
            pack_spec, unit, sets_qty, qty, unit_price, note
        ) VALUES (
            v_tenant_id, v_ord_disp, v_p_va03, 'DEMO-VA03-280', 'Vải Linen Chống Nắng Demo – Be Sáng', 'Be sáng',
            'Cây 50m', 'm', 3, 20.00, 155000, 'Đã xuất kho & ghi nhận khúc dư 0.65m vào Khu chờ hủy'
        );

        -- Confirmed Outbound Slip
        INSERT INTO inventory_documents (
            id, tenant_id, document_no, doc_type, doc_status, outbound_reason, warehouse_id,
            source_order_id, ref_order_code, receiver_name, pickup_address, doc_date,
            is_disposal, note, created_by, approved_by, confirmed_by, approved_at
        ) VALUES (
            v_gin_conf, v_tenant_id, 'DEMO-PX-002', 'OUTBOUND', 'CONFIRMED', 'SALE', v_wh_id,
            v_ord_disp, 'DEMO-DH-003', 'Studio Kiến Trúc An Phú (Demo)',
            'Kho Xưởng Bình An – 199A Song Hành, Đông Hưng Thuận, TP.HCM', CURRENT_DATE,
            FALSE, 'Đã xuất bán 20m DEMO-VA03-280 và đẩy khúc dư 0.65m vào Khu chờ hủy.',
            v_u_owner, v_u_mgr, v_u_mgr, NOW() - INTERVAL '1 hour'
        )
        ON CONFLICT (tenant_id, document_no) DO NOTHING;

        INSERT INTO inventory_document_items (
            tenant_id, document_id, product_id, location_id, qty, pack_spec, unit, note
        ) VALUES (
            v_tenant_id, v_gin_conf, v_p_va03, v_loc_va03, 20.00, 'Cây 50m', 'm', 'Giao đủ 20m theo đơn DEMO-DH-003'
        );

        -- Deduct 20.00m sale + 0.65m disposal hold -> on_hand = 79.35m (also leaves 0.35m odd-lot < 1m!), damaged = 0.65m
        UPDATE stock_balances
        SET on_hand_qty = GREATEST(0, ROUND(on_hand_qty - 20.65, 2)),
            damaged_qty = ROUND(damaged_qty + 0.65, 2),
            version = version + 1,
            updated_at = NOW()
        WHERE warehouse_id = v_wh_id AND product_id = v_p_va03 AND location_id = v_loc_va03;

        INSERT INTO stock_movements (
            tenant_id, warehouse_id, location_id, product_id, document_id, order_id,
            movement_type, bucket, qty_delta, unit_cost, balance_after, created_by
        ) VALUES
            (v_tenant_id, v_wh_id, v_loc_va03, v_p_va03, v_gin_conf, v_ord_disp, 'OUTBOUND_SALE', 'ON_HAND', -20.00, 115000, 80.00, v_u_mgr),
            (v_tenant_id, v_wh_id, v_loc_va03, v_p_va03, v_gin_conf, v_ord_disp, 'OUTBOUND_DISPOSAL_HOLD', 'ON_HAND', -0.65, 115000, 79.35, v_u_mgr),
            (v_tenant_id, v_wh_id, v_loc_va03, v_p_va03, v_gin_conf, v_ord_disp, 'DISPOSAL_HOLD_IN', 'DAMAGED', 0.65, 115000, 0.65, v_u_mgr);

        -- Disposal Hold Lot (< 1m remnant) visible in /disposal
        INSERT INTO disposal_hold_lots (
            id, tenant_id, warehouse_id, source_outbound_id, source_outbound_no,
            product_id, location_id, label_code, qty, reason, note,
            unit_cost_snapshot, status, created_by
        ) VALUES (
            v_hold_1, v_tenant_id, v_wh_id, v_gin_conf, 'DEMO-PX-002',
            v_p_va03, v_loc_va03, 'DEMO-HUY-001', 0.65, 'SHORT_END_LT_1M',
            'Khúc đầu/cuối cây < 1m phát sinh khi cắt đơn DEMO-DH-003 (sẵn sàng gộp duyệt xuất hủy 2 bước).',
            115000, 'PENDING_DISPOSAL', v_u_mgr
        )
        ON CONFLICT (tenant_id, label_code) DO NOTHING;
    END IF;

    -- -------------------------------------------------------------------------
    -- 7. Sample In-App Notifications (/notifications demo)
    -- -------------------------------------------------------------------------
    IF to_regclass('public.notifications') IS NOT NULL AND v_u_owner IS NOT NULL THEN
        INSERT INTO notifications (
            id, tenant_id, recipient_user_id, event_type, title, body, entity_type, entity_id, is_read
        ) VALUES
            (
                'd0000000-0000-4000-b000-000000000501'::uuid, v_tenant_id, v_u_owner,
                'ORDER_CREATED', '[DEMO] Đơn hàng mới DEMO-DH-001',
                'Khách hàng Công ty Nội Thất Hoàng Gia (Demo) • 3.690.000 đ — sẵn sàng xác nhận đơn.',
                'ORDER', 'DEMO-DH-001', FALSE
            ),
            (
                'd0000000-0000-4000-b000-000000000502'::uuid, v_tenant_id, COALESCE(v_u_mgr, v_u_owner),
                'ORDER_CONFIRMED', '[DEMO] Đơn DEMO-DH-002 đã xác nhận & sinh phiếu DEMO-PX-001',
                'Phiếu xuất bán DEMO-PX-001 (DRAFT) cho Rèm Cửa Minh Khang (Demo) đang chờ kho xác nhận xuất.',
                'OUTBOUND', v_gin_draft::text, FALSE
            ),
            (
                'd0000000-0000-4000-b000-000000000503'::uuid, v_tenant_id, v_u_owner,
                'GRN_CREATED', '[DEMO] Phiếu nhập nháp DEMO-PN-002 chờ duyệt',
                'Công ty Vải Á Châu (Demo) • 2 dòng hàng — có thể sửa, xóa hoặc xác nhận nhập kho.',
                'INBOUND', v_grn_draft::text, FALSE
            ),
            (
                'd0000000-0000-4000-b000-000000000504'::uuid, v_tenant_id, v_u_owner,
                'DISPOSAL_REQUESTED', '[DEMO] Khúc vải lẻ DEMO-HUY-001 (0.65m) vào Khu chờ hủy',
                'Phát sinh từ phiếu xuất DEMO-PX-002 (DEMO-VA03-280) — kiểm tra và gộp duyệt tại Khu chờ hủy.',
                'DISPOSAL', v_hold_1::text, FALSE
            )
        ON CONFLICT (id) DO NOTHING;
    END IF;

    PERFORM set_config('app.inv_rpc_bypass_guard', 'false', true);
END
$$;
