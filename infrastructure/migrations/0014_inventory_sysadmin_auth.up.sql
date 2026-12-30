-- Migration 0014: Standalone /sysadmin Local Authentication (Username + Password Hash)
-- Decouples Kho Xưởng Bình An /sysadmin portal login from Google OAuth business authentication.
-- Stores salted scrypt password hashes (NEVER plain text), enforces must_change_password flag,
-- session_version real-time revocation, and FORCE ROW LEVEL SECURITY.

CREATE TABLE inventory_sysadmin_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    username VARCHAR(64) NOT NULL,
    display_name VARCHAR(150) NOT NULL DEFAULT 'Quản trị Hệ thống',
    password_hash TEXT NOT NULL,
    must_change_password BOOLEAN NOT NULL DEFAULT TRUE,
    status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'SUSPENDED')),
    session_version INT NOT NULL DEFAULT 1,
    last_login_at TIMESTAMPTZ NULL,
    password_changed_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_inv_sysadmin_tenant_username UNIQUE (tenant_id, username)
);

CREATE INDEX idx_inv_sysadmin_tenant_status
    ON inventory_sysadmin_accounts (tenant_id, status);

ALTER TABLE inventory_sysadmin_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_sysadmin_accounts FORCE ROW LEVEL SECURITY;

-- Scoped strictly to current tenant; does not require Google OAuth inventory_users row
-- so standalone /sysadmin login works independently from business OAuth sessions.
CREATE POLICY tenant_isolation_inventory_sysadmin_accounts ON inventory_sysadmin_accounts
    FOR ALL
    USING (tenant_id = inv_current_tenant_id())
    WITH CHECK (tenant_id = inv_current_tenant_id());

GRANT SELECT, INSERT, UPDATE ON inventory_sysadmin_accounts TO connector_app;

-- Seed default SysAdmin account for Kho Xưởng Bình An (salted scrypt hash, must_change_password = TRUE)
DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
    v_sysadmin_id UUID := '00000000-0000-0000-0000-000000000901'::uuid;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);

    IF EXISTS (SELECT 1 FROM tenants WHERE id = v_tenant_id) THEN
        INSERT INTO inventory_sysadmin_accounts (
            id, tenant_id, username, display_name, password_hash, must_change_password, status, session_version
        ) VALUES (
            v_sysadmin_id,
            v_tenant_id,
            'sysadmin',
            'Quản trị Hệ thống',
            'scrypt$8abf78f775bf27a3c388317c035afa99$999155b1950e2a6f09e951b5534db5d8f7163f0ee53f3ed8bc0deda24d7dfeeb71997e4858ce6575792d5cc7c787c70a3c2b4829b5e2999ece28be4ec37a4d51',
            TRUE,
            'ACTIVE',
            1
        )
        ON CONFLICT (tenant_id, username) DO NOTHING;
    END IF;
END
$$;
