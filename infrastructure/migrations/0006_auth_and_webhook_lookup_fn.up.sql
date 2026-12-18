-- Migration 0006: Minimal SECURITY DEFINER Lookup Functions for Auth & Webhook Routing
-- Source of Truth: Phase 2 Approved Plan (PO Guardrails: SET search_path = public, pg_temp; minimal columns only)
-- Purpose: Allow NOBYPASSRLS role `connector_app` to resolve tenant_id before opening withTenantTransaction().

-- 1. Resolve Tenant API Key metadata by SHA-256 key_hash (never exposes hash or other tenant data)
CREATE OR REPLACE FUNCTION public.resolve_api_key_auth(p_key_hash VARCHAR(64))
RETURNS TABLE (
    api_key_id UUID,
    tenant_id UUID,
    scopes TEXT[],
    status VARCHAR(50),
    expires_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        k.id AS api_key_id,
        k.tenant_id,
        k.scopes,
        k.status,
        k.expires_at
    FROM public.tenant_api_keys AS k
    WHERE k.key_hash = p_key_hash
    LIMIT 1;
$$;

-- 2. Resolve Tenant & Connection ID for inbound provider webhook routing
CREATE OR REPLACE FUNCTION public.resolve_webhook_connection(
    p_provider VARCHAR(50),
    p_account_identifier VARCHAR(255)
)
RETURNS TABLE (
    connection_id UUID,
    tenant_id UUID,
    status VARCHAR(50)
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        c.id AS connection_id,
        c.tenant_id,
        c.status
    FROM public.connections AS c
    WHERE c.provider = p_provider
      AND c.account_identifier = p_account_identifier
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.resolve_api_key_auth(VARCHAR) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_webhook_connection(VARCHAR, VARCHAR) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.resolve_api_key_auth(VARCHAR) TO connector_app;
GRANT EXECUTE ON FUNCTION public.resolve_webhook_connection(VARCHAR, VARCHAR) TO connector_app;
