-- Rollback Migration 0006: Drop Minimal Lookup Functions

REVOKE ALL ON FUNCTION public.resolve_webhook_connection(VARCHAR, VARCHAR) FROM connector_app;
REVOKE ALL ON FUNCTION public.resolve_api_key_auth(VARCHAR) FROM connector_app;

DROP FUNCTION IF EXISTS public.resolve_webhook_connection(VARCHAR, VARCHAR);
DROP FUNCTION IF EXISTS public.resolve_api_key_auth(VARCHAR);
