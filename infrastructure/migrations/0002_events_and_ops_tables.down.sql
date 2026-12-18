-- Rollback Migration 0002: Drop Events, Outbox, Ops & Conditional Fallback Queue Tables

DROP TABLE IF EXISTS queue_jobs;
DROP TABLE IF EXISTS dead_letter_jobs;
DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS sync_cursors;
DROP TABLE IF EXISTS outbound_commands;
DROP TABLE IF EXISTS webhook_deliveries;
DROP TABLE IF EXISTS webhook_subscriptions;
DROP TABLE IF EXISTS canonical_events;
DROP TABLE IF EXISTS provider_events;
