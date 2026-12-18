-- Migration 0004: Performance & Deduplication Indexes
-- Source of Truth: Spec V2.0 Section 7.2 + OQ-07 + OQ-08 + OQ-12

-- Core Section 7.2 indexes
CREATE INDEX idx_connections_tenant ON connections(tenant_id, status);
CREATE INDEX idx_channel_identities_lookup ON channel_identities(tenant_id, connection_id, provider_user_id);
CREATE INDEX idx_messages_conversation ON messages(tenant_id, conversation_id, sent_at DESC);
CREATE INDEX idx_provider_events_status ON provider_events(tenant_id, status, created_at DESC);
CREATE INDEX idx_canonical_events_lookup ON canonical_events(tenant_id, correlation_id, event_type);
CREATE INDEX idx_webhook_deliveries_pending ON webhook_deliveries(status, next_retry_at)
    WHERE status IN ('pending', 'retrying');
CREATE INDEX idx_dlq_status ON dead_letter_jobs(tenant_id, status, created_at DESC);
CREATE INDEX idx_audit_logs_correlation ON audit_logs(tenant_id, correlation_id);

-- Layer-1 ingestion deduplication by provider_event_id (OQ-08 & Section 9.2)
CREATE UNIQUE INDEX uq_provider_events_provider_event_id
    ON provider_events(tenant_id, provider, provider_event_id)
    WHERE provider_event_id IS NOT NULL;

-- Replay lineage lookups (OQ-08 & Section 9.3)
CREATE INDEX idx_canonical_events_parent_corr
    ON canonical_events(tenant_id, parent_correlation_id)
    WHERE parent_correlation_id IS NOT NULL;
CREATE INDEX idx_dlq_parent_corr
    ON dead_letter_jobs(tenant_id, parent_correlation_id)
    WHERE parent_correlation_id IS NOT NULL;

-- API Key & RBAC lookup indexes (OQ-07 & OQ-12)
CREATE INDEX idx_tenant_api_keys_tenant_status ON tenant_api_keys(tenant_id, status);
CREATE INDEX idx_tenant_users_tenant_role ON tenant_users(tenant_id, role_code, status);
CREATE INDEX idx_user_permission_flags_user ON user_permission_flags(tenant_id, tenant_user_id);

-- Conditional index on fallback queue_jobs if created
DO $$
BEGIN
    IF to_regclass('public.queue_jobs') IS NOT NULL THEN
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_queue_jobs_dequeue
                 ON queue_jobs(queue_name, status, visible_at, created_at)
                 WHERE status IN (''queued'', ''processing'')';
    END IF;
END
$$;
