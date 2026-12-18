-- Rollback Migration 0004: Drop Performance & Deduplication Indexes

DROP INDEX IF EXISTS idx_queue_jobs_dequeue;
DROP INDEX IF EXISTS idx_user_permission_flags_user;
DROP INDEX IF EXISTS idx_tenant_users_tenant_role;
DROP INDEX IF EXISTS idx_tenant_api_keys_tenant_status;
DROP INDEX IF EXISTS idx_dlq_parent_corr;
DROP INDEX IF EXISTS idx_canonical_events_parent_corr;
DROP INDEX IF EXISTS uq_provider_events_provider_event_id;
DROP INDEX IF EXISTS idx_audit_logs_correlation;
DROP INDEX IF EXISTS idx_dlq_status;
DROP INDEX IF EXISTS idx_webhook_deliveries_pending;
DROP INDEX IF EXISTS idx_canonical_events_lookup;
DROP INDEX IF EXISTS idx_provider_events_status;
DROP INDEX IF EXISTS idx_messages_conversation;
DROP INDEX IF EXISTS idx_channel_identities_lookup;
DROP INDEX IF EXISTS idx_connections_tenant;
