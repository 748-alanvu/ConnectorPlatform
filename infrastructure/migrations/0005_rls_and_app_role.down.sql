-- Rollback Migration 0005: Drop RLS Policies, Disable RLS & Revoke Role Privileges

DROP POLICY IF EXISTS sysadmin_accounts_strict_scope ON sysadmin_accounts;
ALTER TABLE sysadmin_accounts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sysadmin_accounts DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS role_templates_read_all ON role_templates;
ALTER TABLE role_templates NO FORCE ROW LEVEL SECURITY;
ALTER TABLE role_templates DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_tenants ON tenants;
ALTER TABLE tenants NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenants DISABLE ROW LEVEL SECURITY;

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
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'tenant_isolation_' || tbl, tbl);
        EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', tbl);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connector_app') THEN
            EXECUTE format('REVOKE ALL ON %I FROM connector_app', tbl);
        END IF;
    END LOOP;

    IF to_regclass('public.queue_jobs') IS NOT NULL THEN
        EXECUTE 'DROP POLICY IF EXISTS tenant_isolation_queue_jobs ON queue_jobs';
        EXECUTE 'ALTER TABLE queue_jobs NO FORCE ROW LEVEL SECURITY';
        EXECUTE 'ALTER TABLE queue_jobs DISABLE ROW LEVEL SECURITY';
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connector_app') THEN
            EXECUTE 'REVOKE ALL ON queue_jobs FROM connector_app';
            EXECUTE 'REVOKE ALL ON SEQUENCE queue_jobs_id_seq FROM connector_app';
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connector_app') THEN
        REVOKE ALL ON tenants FROM connector_app;
        REVOKE ALL ON role_templates FROM connector_app;
        REVOKE ALL ON sysadmin_accounts FROM connector_app;
        REVOKE USAGE ON SCHEMA public FROM connector_app;
    END IF;
END
$$;
