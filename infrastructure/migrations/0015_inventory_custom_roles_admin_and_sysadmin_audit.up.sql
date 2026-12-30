-- Migration 0015: Custom Roles, Default ADMIN Role & SysAdmin Audit Actor Tracking (BRD Mục 7 & Mục 10)
-- 1. Adds `description` column to `roles` and seeds default system role `ADMIN` (all 26 atomic permissions,
--    separate from infrastructure `sysadmin` account).
-- 2. Adds `actor_type` ('SYSADMIN' | 'BUSINESS_USER' | 'SYSTEM') to `inventory_audit_logs` for complete
--    tracking of SysAdmin sensitive reads and administrative actions without violating immutability trigger.

-- ---------------------------------------------------------------------------
-- 1. Extend `roles` with `description` & Seed default `ADMIN` system role
-- ---------------------------------------------------------------------------
ALTER TABLE roles
    ADD COLUMN IF NOT EXISTS description TEXT NULL;

DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
    v_role_admin UUID;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);

    IF EXISTS (SELECT 1 FROM tenants WHERE id = v_tenant_id) THEN
        UPDATE roles SET description = 'Chủ doanh nghiệp — toàn quyền vận hành, báo cáo giá vốn và quản trị kho'
        WHERE tenant_id = v_tenant_id AND code = 'OWNER' AND description IS NULL;

        UPDATE roles SET description = 'Kế toán — theo dõi giá vốn, báo cáo NXT, đối soát và xác nhận hoàn tiền'
        WHERE tenant_id = v_tenant_id AND code = 'ACCOUNTANT' AND description IS NULL;

        UPDATE roles SET description = 'Quản lý kho — duyệt nhập/xuất, quản lý SKU, khu chờ hủy và giá vốn'
        WHERE tenant_id = v_tenant_id AND code = 'WAREHOUSE_MANAGER' AND description IS NULL;

        UPDATE roles SET description = 'Nhân viên kho — lập phiếu nhập/xuất và kiểm tra số lượng tồn (ẩn giá vốn)'
        WHERE tenant_id = v_tenant_id AND code = 'WAREHOUSE_STAFF' AND description IS NULL;

        UPDATE roles SET description = 'Nhân viên bán hàng — tạo đơn, xuất phiếu tạm tính và tra cứu tồn (ẩn giá vốn)'
        WHERE tenant_id = v_tenant_id AND code = 'SALES' AND description IS NULL;

        INSERT INTO roles (tenant_id, code, display_name_vi, display_name_en, description, is_system)
        VALUES (
            v_tenant_id,
            'ADMIN',
            'Quản trị viên (Admin)',
            'Admin',
            'Quản trị vận hành kho & nhân sự (đủ 26 quyền nghiệp vụ, tách biệt với tài khoản hạ tầng sysadmin)',
            TRUE
        )
        ON CONFLICT (tenant_id, code) DO UPDATE
            SET display_name_vi = EXCLUDED.display_name_vi,
                display_name_en = EXCLUDED.display_name_en,
                description = EXCLUDED.description,
                is_system = TRUE,
                updated_at = NOW();

        SELECT id INTO v_role_admin
        FROM roles
        WHERE tenant_id = v_tenant_id AND code = 'ADMIN';

        IF v_role_admin IS NOT NULL THEN
            INSERT INTO role_permissions (tenant_id, role_id, permission_code)
            SELECT v_tenant_id, v_role_admin, code FROM permissions
            ON CONFLICT DO NOTHING;
        END IF;
    END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Extend `inventory_audit_logs` with `actor_type` for SysAdmin tracking
-- ---------------------------------------------------------------------------
ALTER TABLE inventory_audit_logs
    ADD COLUMN IF NOT EXISTS actor_type VARCHAR(24) NOT NULL DEFAULT 'BUSINESS_USER'
    CHECK (actor_type IN ('SYSADMIN', 'BUSINESS_USER', 'SYSTEM'));

CREATE INDEX IF NOT EXISTS idx_inv_audit_actor_type
    ON inventory_audit_logs (tenant_id, actor_type, occurred_at DESC);
