-- Migration 0009: Seed Binh An RBAC (26 Atomic Permissions x 5 Business Roles),
-- Default Warehouse, Storage Locations (SKU_LOCATION), sys_config & Initial Catalog SKUs.

-- 1. Seed 26 Atomic Permissions (exact match to TechNotes Section 6 & WireFrame-BinhAn-v9.html)
INSERT INTO permissions (code, module_group, description_vi, description_en, is_sensitive) VALUES
    ('orders.view', 'Đơn hàng', 'Xem danh sách, chi tiết, tìm kiếm đơn hàng', 'View, inspect and search orders', FALSE),
    ('orders.create', 'Đơn hàng', 'Tạo đơn mới, sửa/xóa khi ở trạng thái Mới', 'Create order, edit/delete while status is NEW', FALSE),
    ('orders.cancel_approve', 'Đơn hàng', 'Duyệt yêu cầu hủy đơn (đã qua Mới)', 'Approve order cancellation/edits after NEW', TRUE),
    ('orders.refund', 'Đơn hàng', 'Xác nhận hoàn tiền (quyền riêng, nhạy cảm)', 'Confirm independent order refund (sensitive)', TRUE),
    ('orders.slip_export', 'Đơn hàng', 'Xuất Phiếu tạm tính (Zalo / In)', 'Export Provisional Slip (Zalo PNG / Print / PDF)', FALSE),
    ('orders.data_export', 'Đơn hàng', 'Xuất toàn bộ danh sách đơn ra CSV', 'Export full orders list to CSV', TRUE),

    ('products.view', 'Sản phẩm', 'Xem & tìm kiếm danh mục SKU', 'View and search SKU catalog', FALSE),
    ('products.create', 'Sản phẩm', 'Thêm mới sản phẩm', 'Create new SKU product', FALSE),
    ('products.delete_unused', 'Sản phẩm', 'Xóa SP chưa phát sinh giao dịch', 'Hard-delete product without transactions', TRUE),
    ('products.manage_approve', 'Sản phẩm', 'Duyệt cập nhật / Ngừng KD SP đã có giao dịch', 'Approve sensitive updates or archive transacted products', TRUE),

    ('inbound.view', 'Phiếu nhập', 'Xem & tìm kiếm phiếu nhập', 'View and search inbound receipts', FALSE),
    ('inbound.create', 'Phiếu nhập', 'Tạo phiếu, sửa/xóa khi ở trạng thái Mới', 'Create inbound receipt, edit/delete while NEW', FALSE),
    ('inbound.confirm', 'Phiếu nhập', 'Xác nhận nhập kho & chạy giá vốn', 'Confirm inbound receipt, post stock & WAC', TRUE),
    ('inbound.cancel_approve', 'Phiếu nhập', 'Duyệt hủy/sửa phiếu đã qua Mới', 'Approve cancellation/retroactive edit after NEW', TRUE),
    ('inbound.slip_export', 'Phiếu nhập', 'In / Xuất ảnh Zalo phiếu nhập', 'Print / Export Zalo image for inbound receipt', FALSE),
    ('inbound.data_export', 'Phiếu nhập', 'Xuất danh sách phiếu nhập ra CSV', 'Export inbound list to CSV', TRUE),

    ('outbound.view', 'Phiếu xuất', 'Xem & tìm kiếm phiếu xuất', 'View and search outbound slips', FALSE),
    ('outbound.create', 'Phiếu xuất', 'Tạo phiếu, sửa/xóa khi ở trạng thái Mới', 'Create outbound slip, edit/delete while NEW', FALSE),
    ('outbound.confirm', 'Phiếu xuất', 'Xác nhận xuất kho (trừ tồn)', 'Confirm outbound slip and deduct stock', TRUE),
    ('outbound.cancel_approve', 'Phiếu xuất', 'Duyệt hủy/sửa phiếu đã qua Mới', 'Approve cancellation/edit after NEW', TRUE),
    ('outbound.slip_export', 'Phiếu xuất', 'In / Xuất ảnh Zalo phiếu xuất', 'Print / Export Zalo image for outbound slip', FALSE),
    ('outbound.data_export', 'Phiếu xuất', 'Xuất danh sách phiếu xuất ra CSV', 'Export outbound list to CSV', TRUE),

    ('nxt.view_qty', 'NXT', 'Xem số lượng (SL đầu/nhập/xuất/cuối)', 'View NXT quantities (opening/in/out/closing)', FALSE),
    ('nxt.view_cost', 'NXT', 'Xem Giá vốn & Giá trị tồn (nhạy cảm)', 'View unit cost and inventory valuation (sensitive)', TRUE),
    ('nxt.data_export', 'NXT', 'Xuất báo cáo NXT ra CSV', 'Export NXT report to CSV', TRUE),

    ('users.manage', 'Hệ thống', 'Cấp tài khoản, tạm khóa & gán vai trò', 'Manage staff accounts, lock/unlock & assign roles', TRUE)
ON CONFLICT (code) DO NOTHING;

-- 2. Seed Binh An Tenant, Roles, Role Permissions, Warehouse, Storage Locations & Sample SKUs
DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
    v_wh_id UUID := '00000000-0000-0000-0000-000000000101'::uuid;
    v_loc_default UUID := '00000000-0000-0000-0000-000000000201'::uuid;
    v_loc_ba02_12 UUID := '00000000-0000-0000-0000-000000000202'::uuid;
    v_loc_ba01_3 UUID := '00000000-0000-0000-0000-000000000203'::uuid;
    v_role_owner UUID;
    v_role_acc UUID;
    v_role_mgr UUID;
    v_role_staff UUID;
    v_role_sales UUID;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);

    INSERT INTO tenants (id, name, status)
    VALUES (v_tenant_id, 'Xưởng Kho Bình An', 'active')
    ON CONFLICT (id) DO NOTHING;

    -- System Config defaults
    INSERT INTO sys_config (tenant_id, config_key, config_value, description) VALUES
        (v_tenant_id, 'loss_threshold_pct', '3.00', 'Ngưỡng hao hụt cho phép khi cắt hết cuộn vải (%)'),
        (v_tenant_id, 'qty_precision_scale', '2', 'Số chữ số thập phân làm tròn mét vải (tạm khóa 0.01m)'),
        (v_tenant_id, 'rounding_mode', 'HALF_UP', 'Quy tắc làm tròn toán học tiêu chuẩn'),
        (v_tenant_id, 'costing_method_period', 'REALTIME', 'Chu kỳ tính giá vốn bình quân gia quyền')
    ON CONFLICT (tenant_id, config_key) DO NOTHING;

    -- 5 Business Roles
    INSERT INTO roles (tenant_id, code, display_name_vi, display_name_en) VALUES
        (v_tenant_id, 'OWNER', 'Chủ doanh nghiệp', 'Owner'),
        (v_tenant_id, 'ACCOUNTANT', 'Kế toán', 'Accountant'),
        (v_tenant_id, 'WAREHOUSE_MANAGER', 'Quản lý kho', 'Warehouse Manager'),
        (v_tenant_id, 'WAREHOUSE_STAFF', 'Nhân viên kho', 'Warehouse Staff'),
        (v_tenant_id, 'SALES', 'Nhân viên bán hàng', 'Sales')
    ON CONFLICT (tenant_id, code) DO NOTHING;

    SELECT id INTO v_role_owner FROM roles WHERE tenant_id = v_tenant_id AND code = 'OWNER';
    SELECT id INTO v_role_acc FROM roles WHERE tenant_id = v_tenant_id AND code = 'ACCOUNTANT';
    SELECT id INTO v_role_mgr FROM roles WHERE tenant_id = v_tenant_id AND code = 'WAREHOUSE_MANAGER';
    SELECT id INTO v_role_staff FROM roles WHERE tenant_id = v_tenant_id AND code = 'WAREHOUSE_STAFF';
    SELECT id INTO v_role_sales FROM roles WHERE tenant_id = v_tenant_id AND code = 'SALES';

    -- OWNER: all 26 atomic permissions
    INSERT INTO role_permissions (tenant_id, role_id, permission_code)
    SELECT v_tenant_id, v_role_owner, code FROM permissions
    ON CONFLICT DO NOTHING;

    -- ACCOUNTANT: 12 permissions (includes orders.refund & nxt.view_cost)
    INSERT INTO role_permissions (tenant_id, role_id, permission_code)
    SELECT v_tenant_id, v_role_acc, code FROM permissions
    WHERE code IN (
        'orders.view', 'orders.refund', 'orders.slip_export', 'orders.data_export',
        'products.view', 'inbound.view', 'inbound.data_export',
        'outbound.view', 'outbound.data_export',
        'nxt.view_qty', 'nxt.view_cost', 'nxt.data_export'
    )
    ON CONFLICT DO NOTHING;

    -- WAREHOUSE_MANAGER: 20 permissions (includes inbound.confirm, outbound.confirm, cancel_approve, products.manage_approve)
    INSERT INTO role_permissions (tenant_id, role_id, permission_code)
    SELECT v_tenant_id, v_role_mgr, code FROM permissions
    WHERE code IN (
        'orders.view', 'products.view', 'products.create', 'products.delete_unused', 'products.manage_approve',
        'inbound.view', 'inbound.create', 'inbound.confirm', 'inbound.cancel_approve', 'inbound.slip_export', 'inbound.data_export',
        'outbound.view', 'outbound.create', 'outbound.confirm', 'outbound.cancel_approve', 'outbound.slip_export', 'outbound.data_export',
        'nxt.view_qty', 'nxt.view_cost', 'nxt.data_export'
    )
    ON CONFLICT DO NOTHING;

    -- WAREHOUSE_STAFF: 8 permissions (strictly NO nxt.view_cost, NO inbound.confirm/outbound.confirm, NO data_export)
    INSERT INTO role_permissions (tenant_id, role_id, permission_code)
    SELECT v_tenant_id, v_role_staff, code FROM permissions
    WHERE code IN (
        'products.view',
        'inbound.view', 'inbound.create', 'inbound.slip_export',
        'outbound.view', 'outbound.create', 'outbound.slip_export',
        'nxt.view_qty'
    )
    ON CONFLICT DO NOTHING;

    -- SALES: 5 permissions (strictly NO nxt.view_cost, NO orders.refund, NO data_export)
    INSERT INTO role_permissions (tenant_id, role_id, permission_code)
    SELECT v_tenant_id, v_role_sales, code FROM permissions
    WHERE code IN (
        'orders.view', 'orders.create', 'orders.slip_export',
        'products.view', 'nxt.view_qty'
    )
    ON CONFLICT DO NOTHING;

    -- Default Warehouse: Kho Bình An
    INSERT INTO warehouses (id, tenant_id, code, name, address, is_default, is_active)
    VALUES (
        v_wh_id, v_tenant_id, 'KHO_BINH_AN', 'Kho Bình An',
        '199A Song Hành, Khu Phố 4, Phường Đông Hưng Thuận, TP.HCM', TRUE, TRUE
    )
    ON CONFLICT (tenant_id, code) DO NOTHING;

    -- Storage Locations (Phase 1 SKU_LOCATION, aisle/rack/bin intentionally NULL)
    INSERT INTO storage_locations (location_id, tenant_id, warehouse_id, location_code, location_type, aisle, rack, bin, name) VALUES
        (v_loc_default, v_tenant_id, v_wh_id, 'DEFAULT', 'DEFAULT', NULL, NULL, NULL, 'Vị trí mặc định Kho Bình An'),
        (v_loc_ba02_12, v_tenant_id, v_wh_id, 'BA02-12-320-5', 'SKU_LOCATION', NULL, NULL, NULL, 'Vị trí tem kho BA02-12-320-5'),
        (v_loc_ba01_3, v_tenant_id, v_wh_id, 'BA01-3', 'SKU_LOCATION', NULL, NULL, NULL, 'Vị trí tem kho BA01-3')
    ON CONFLICT (warehouse_id, location_code) DO NOTHING;

    -- Initial Staff Accounts
    INSERT INTO inventory_users (tenant_id, full_name, account_identifier, role_id, status) VALUES
        (v_tenant_id, 'Nguyễn Văn Dũng', '0913118135', v_role_owner, 'ACTIVE'),
        (v_tenant_id, 'Trần Thị Mai', 'ketoan@binhan.vn', v_role_acc, 'ACTIVE'),
        (v_tenant_id, 'Lê Minh Tuấn', '0909887766', v_role_mgr, 'ACTIVE'),
        (v_tenant_id, 'Phạm Hoàng Nam', '0933445566', v_role_staff, 'ACTIVE'),
        (v_tenant_id, 'Nguyễn Ngọc Anh Tuấn', '0942454939', v_role_sales, 'ACTIVE')
    ON CONFLICT (tenant_id, account_identifier) DO NOTHING;

    -- Initial Catalog Products (demonstrating width_cm variants, raw_spec_label & non-fabric JSONB attributes)
    INSERT INTO products (
        tenant_id, sku_code, width_cm, raw_spec_label, name, item_type, category,
        fabric_group, color_code, color_name, color_hex, composition, pack_spec, unit,
        default_location_id, default_cost, avg_cost_price, sale_price, attributes
    ) VALUES
        (v_tenant_id, 'BA01-1', 280, 'BA01-1-280cm', 'Vải Cotton Lạnh – Trắng Tinh', 'FABRIC', 'Vải rèm cản sáng nhẹ',
         'BA01', '1', 'Trắng tinh', '#f8fafc', '100% Polyester', 'Cây 50m', 'm',
         v_loc_default, 85000, 85000, 115000, '{}'::jsonb),
        (v_tenant_id, 'BA01-3', 280, 'Width: 280-320cm', 'Vải Bình An BA01-3 (Khổ 280cm)', 'FABRIC', 'Vải rèm BA01',
         'BA01', '3', 'Màu 3', '#94a3b8', '100% Polyester', 'Cây 50m', 'm',
         v_loc_ba01_3, 92000, 92000, 125000, '{}'::jsonb),
        (v_tenant_id, 'BA01-3', 320, 'Width: 280-320cm', 'Vải Bình An BA01-3 (Khổ 320cm)', 'FABRIC', 'Vải rèm BA01',
         'BA01', '3', 'Màu 3', '#94a3b8', '100% Polyester', 'Cây 50m', 'm',
         v_loc_ba01_3, 102000, 102000, 138000, '{}'::jsonb),
        (v_tenant_id, 'BA02-12', 320, 'BA02-12-320+-5cm', 'Vải Bình An BA02-12 (Khổ 320cm ±5cm)', 'FABRIC', 'Vải rèm BA02',
         'BA02', '12', 'Màu 12', '#64748b', '100% Polyester', 'Cây 40m', 'm',
         v_loc_ba02_12, 135000, 135000, 180000, '{}'::jsonb),
        (v_tenant_id, 'PK-RAY-24', NULL, NULL, 'Thanh ray nhôm trắng 2.4m', 'ACCESSORY', 'Thanh ray & phụ kiện treo',
         NULL, NULL, 'Trắng sơn tĩnh điện', '#e2e8f0', 'Nhôm định hình', 'Hộp 10 cây', 'cây',
         v_loc_default, 110000, 110000, 160000, '{"length_m": 2.4, "box_qty": 10}'::jsonb),
        (v_tenant_id, 'DV-MAY-01', NULL, NULL, 'Công may rèm định hình', 'SERVICE', 'Gia công hoàn thiện',
         NULL, NULL, 'Theo mẫu', '#1e3a8a', NULL, 'Theo bộ', 'bộ',
         v_loc_default, 250000, 250000, 350000, '{"cut_type": "dinh_hinh"}'::jsonb)
    ON CONFLICT DO NOTHING;
END
$$;
