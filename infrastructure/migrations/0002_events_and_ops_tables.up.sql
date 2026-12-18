-- Migration 0002: Events, Outbox, Commands, Cursors, Audit, DLQ & Conditional Fallback Queue
-- Source of Truth: Spec V2.0 Section 7.2 + OQ-05 + OQ-07 + OQ-08 + OQ-13

-- 9. provider_events (Immutable Raw Ingestion, supports provider='manual' + MANUAL_CAPTURE per OQ-13)
CREATE TABLE provider_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    connection_id UUID REFERENCES connections(id) ON DELETE SET NULL,
    provider VARCHAR(50) NOT NULL, -- 'zalo' | 'facebook' | 'tiktok' | 'manual'
    provider_event_id VARCHAR(255),
    idempotency_fingerprint VARCHAR(64) NOT NULL, -- SHA-256(provider + raw_body)
    raw_payload JSONB NOT NULL,
    headers JSONB NOT NULL DEFAULT '{}'::jsonb,
    signature_status VARCHAR(50) NOT NULL, -- 'valid' | 'invalid' | 'skipped'
    status VARCHAR(50) NOT NULL DEFAULT 'pending', -- 'pending' | 'processed' | 'failed'
    schema_version VARCHAR(20) NOT NULL DEFAULT '2.0',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_fingerprint UNIQUE (tenant_id, idempotency_fingerprint)
);

-- 10. canonical_events (Normalized Event Log, parent_correlation_id per OQ-08)
CREATE TABLE canonical_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    event_type VARCHAR(100) NOT NULL, -- 'message.received' | 'lead.created' | 'contact.updated'
    correlation_id VARCHAR(100) NOT NULL,
    parent_correlation_id VARCHAR(100),
    provider_event_id UUID REFERENCES provider_events(id) ON DELETE SET NULL,
    payload JSONB NOT NULL,
    schema_version VARCHAR(20) NOT NULL DEFAULT '2.0',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. webhook_subscriptions (Consumer Webhooks, encrypted_signing_secret per OQ-08)
CREATE TABLE webhook_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    target_url TEXT NOT NULL,
    encrypted_signing_secret TEXT NOT NULL,
    encryption_key_version VARCHAR(32) NOT NULL DEFAULT 'v1',
    subscribed_events TEXT[] NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12. webhook_deliveries (Transactional Outbox)
CREATE TABLE webhook_deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subscription_id UUID NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
    canonical_event_id UUID NOT NULL REFERENCES canonical_events(id) ON DELETE CASCADE,
    status VARCHAR(50) NOT NULL DEFAULT 'pending', -- 'pending' | 'delivered' | 'failed' | 'retrying'
    attempt_count INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 5,
    next_retry_at TIMESTAMPTZ,
    last_status_code INT,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. outbound_commands
CREATE TABLE outbound_commands (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    connection_id UUID NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    idempotency_key VARCHAR(255) NOT NULL,
    command_type VARCHAR(50) NOT NULL, -- 'send_message' | 'send_template'
    payload JSONB NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'queued', -- 'queued' | 'processing' | 'succeeded' | 'failed' | 'unknown_reconciliation_required'
    provider_response JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_tenant_idempotency_key UNIQUE (tenant_id, idempotency_key)
);

-- 14. sync_cursors (Hybrid Polling)
CREATE TABLE sync_cursors (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    connection_id UUID NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    sync_type VARCHAR(50) NOT NULL, -- 'leads' | 'messages'
    cursor_value TEXT NOT NULL,
    last_polled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_connection_sync_type UNIQUE (connection_id, sync_type)
);

-- 15. audit_logs (parent_correlation_id per OQ-08)
CREATE TABLE audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor_type VARCHAR(50) NOT NULL, -- 'system' | 'api_key' | 'user' | 'sysadmin'
    actor_id VARCHAR(255) NOT NULL,
    action VARCHAR(100) NOT NULL,
    resource_type VARCHAR(100) NOT NULL,
    resource_id VARCHAR(255),
    changes JSONB,
    correlation_id VARCHAR(100),
    parent_correlation_id VARCHAR(100),
    ip_address VARCHAR(45),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 16. dead_letter_jobs (DLQ, parent_correlation_id per OQ-08)
CREATE TABLE dead_letter_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    queue_name VARCHAR(100) NOT NULL,
    payload JSONB NOT NULL,
    error_reason TEXT NOT NULL,
    stack_trace TEXT,
    retry_count INT NOT NULL,
    correlation_id VARCHAR(100),
    parent_correlation_id VARCHAR(100),
    status VARCHAR(50) NOT NULL DEFAULT 'open', -- 'open' | 'replayed' | 'discarded'
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Conditional fallback transactional queue table (OQ-05 & OQ-07):
-- Created ONLY when Supabase pgmq extension is not installed in the target database.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgmq') THEN
        CREATE TABLE IF NOT EXISTS queue_jobs (
            id BIGSERIAL PRIMARY KEY,
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            queue_name VARCHAR(100) NOT NULL,
            payload JSONB NOT NULL,
            status VARCHAR(32) NOT NULL DEFAULT 'queued', -- 'queued' | 'processing' | 'completed' | 'dead'
            attempt_count INT NOT NULL DEFAULT 0,
            visible_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            locked_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    END IF;
END
$$;
