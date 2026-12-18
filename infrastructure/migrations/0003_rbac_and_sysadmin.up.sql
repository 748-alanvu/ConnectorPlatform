-- Migration 0003: 2-Layer RBAC & Physical SysAdmin Isolation
-- Source of Truth: Spec V2.0 Section 10.2, Section 11, DEC-012 & OQ-12
-- Rule: SysAdmin is physically separated from tenant business users and NEVER appears
-- in any tenant user list or role dropdown (including for Owner).

-- Platform-level SysAdmin accounts (NO tenant_id; strictly for /admin portal)
CREATE TABLE sysadmin_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) NOT NULL UNIQUE,
    display_name VARCHAR(255) NOT NULL,
    password_hash TEXT NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'active', -- 'active' | 'disabled'
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Layer 2: 6 Business Role Templates (SysAdmin strictly forbidden from this table)
CREATE TABLE role_templates (
    code VARCHAR(50) PRIMARY KEY,
    display_name VARCHAR(100) NOT NULL,
    default_permissions TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_role_template_not_sysadmin CHECK (
        lower(code) <> 'sysadmin' AND lower(display_name) <> 'sysadmin'
    )
);

-- Seed exact 6 business role templates per Spec V2.0 Section 10.2 & OQ-12
INSERT INTO role_templates (code, display_name, default_permissions, description) VALUES
    ('owner', 'Owner', ARRAY['can_manage_connections', 'can_view_events', 'can_send_outbound', 'can_manual_capture', 'can_manage_webhooks', 'can_manage_team'], 'Tenant business owner'),
    ('sales_manager', 'Sales Manager', ARRAY['can_view_events', 'can_send_outbound', 'can_manual_capture', 'can_view_team_activity'], 'Manages sales operations and team leads'),
    ('sales_rep', 'Sales Rep', ARRAY['can_send_outbound', 'can_manual_capture'], 'Handles assigned leads and manual capture'),
    ('supervisor', 'Supervisor', ARRAY['can_view_events', 'can_view_team_activity'], 'Monitors SLA compliance and operational quality'),
    ('finance', 'Finance', ARRAY['can_view_reports'], 'Read-only access to commercial/reporting metrics'),
    ('shareholder', 'Shareholder', ARRAY['can_view_reports'], 'Read-only executive summary view')
ON CONFLICT (code) DO NOTHING;

-- Tenant-scoped business users (exclusively bound to the 6 business role templates)
CREATE TABLE tenant_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    email VARCHAR(255) NOT NULL,
    display_name VARCHAR(255) NOT NULL,
    role_code VARCHAR(50) NOT NULL REFERENCES role_templates(code) ON DELETE RESTRICT,
    status VARCHAR(50) NOT NULL DEFAULT 'active', -- 'active' | 'invited' | 'disabled'
    external_auth_id VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_tenant_user_email UNIQUE (tenant_id, email)
);

-- Layer 1: Granular Permission Flags per tenant user (overrides role template defaults)
CREATE TABLE user_permission_flags (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    tenant_user_id UUID NOT NULL REFERENCES tenant_users(id) ON DELETE CASCADE,
    permission_flag VARCHAR(100) NOT NULL, -- e.g. 'can_view_raw_payloads', 'can_replay_dlq', 'can_rotate_tokens', 'can_manual_capture'
    is_granted BOOLEAN NOT NULL,
    granted_by VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_tenant_user_permission_flag UNIQUE (tenant_user_id, permission_flag)
);
