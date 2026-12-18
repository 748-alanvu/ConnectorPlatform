-- Migration 0005: Multi-Tenant Row-Level Security (FORCE RLS) & NOBYPASSRLS Application Role
-- Source of Truth: Spec V2.0 Section 7.4, Section 10.1, OQ-02, OQ-07, OQ-12

-- 1. Ensure non-BYPASSRLS application role exists (Supabase-compatible idempotent check)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connector_app') THEN
        CREATE ROLE connector_app LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
    ELSIF EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname = 'connector_app' AND (rolbypassrls OR rolsuper)
    ) THEN
        RAISE EXCEPTION 'Security violation: role connector_app must have NOBYPASSRLS and NOSUPERUSER.';
    END IF;
    -- Allow current migration owner to switch into connector_app via SET LOCAL ROLE in tests
    EXECUTE format('GRANT connector_app TO %I', current_user);
END
$$;

GRANT USAGE ON SCHEMA public TO connector_app;

-- 2. Enable & FORCE RLS on tenants (filtered by id = app.current_tenant_id)
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_tenants ON tenants
    FOR ALL
    USING (id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
    WITH CHECK (id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON tenants TO connector_app;

-- 3. Enable & FORCE RLS on all tenant_id-scoped tables
DO $$
DECLARE
    tbl TEXT;
    tenant_tables TEXT[] := ARRAY[
        'tenant_api_keys',
        'connections',
        'connection_credentials',
        'contacts',
        'channel_identities',
        'conversations',
        'messages',
        'attachments',
        'leads',
        'provider_events',
        'canonical_events',
        'webhook_subscriptions',
        'webhook_deliveries',
        'outbound_commands',
        'sync_cursors',
        'audit_logs',
        'dead_letter_jobs',
        'tenant_users',
        'user_permission_flags'
    ];
BEGIN
    FOREACH tbl IN ARRAY tenant_tables LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format(
            'CREATE POLICY %I ON %I FOR ALL
             USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)
             WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
            'tenant_isolation_' || tbl,
            tbl
        );
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO connector_app', tbl);
    END LOOP;

    -- Conditional RLS on fallback queue_jobs table if created
    IF to_regclass('public.queue_jobs') IS NOT NULL THEN
        EXECUTE 'ALTER TABLE queue_jobs ENABLE ROW LEVEL SECURITY';
        EXECUTE 'ALTER TABLE queue_jobs FORCE ROW LEVEL SECURITY';
        EXECUTE 'CREATE POLICY tenant_isolation_queue_jobs ON queue_jobs FOR ALL
                 USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)
                 WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON queue_jobs TO connector_app';
        EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE queue_jobs_id_seq TO connector_app';
    END IF;
END
$$;

-- 4. Platform-level RBAC tables:
-- role_templates: read-only catalog of 6 business roles (no SysAdmin ever allowed)
ALTER TABLE role_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE role_templates FORCE ROW LEVEL SECURITY;

CREATE POLICY role_templates_read_all ON role_templates
    FOR SELECT
    USING (true);

GRANT SELECT ON role_templates TO connector_app;

-- sysadmin_accounts: strictly isolated behind app.current_actor_scope = 'sysadmin'
-- Normal tenant sessions NEVER see any row; connector_app gets no default write access.
ALTER TABLE sysadmin_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sysadmin_accounts FORCE ROW LEVEL SECURITY;

CREATE POLICY sysadmin_accounts_strict_scope ON sysadmin_accounts
    FOR ALL
    USING (current_setting('app.current_actor_scope', true) = 'sysadmin')
    WITH CHECK (current_setting('app.current_actor_scope', true) = 'sysadmin');

GRANT SELECT ON sysadmin_accounts TO connector_app;
