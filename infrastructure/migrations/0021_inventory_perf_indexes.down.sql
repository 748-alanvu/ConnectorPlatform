-- ============================================================================
-- Migration 0021 (DOWN): Rollback Phase 2 Performance Indexes
-- ============================================================================

DROP INDEX IF EXISTS idx_inv_audit_tenant_occurred;
DROP INDEX IF EXISTS idx_inv_docs_tenant_ref_order;
