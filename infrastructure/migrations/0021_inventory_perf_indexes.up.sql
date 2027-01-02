-- ============================================================================
-- Migration 0021 (UP): Phase 2 Performance Indexes (Load Waterfall Audit #4)
--
-- 1. Partial composite index on `inventory_documents (tenant_id, ref_order_code)`
--    accelerating the LATERAL join in `listOrders` when matching legacy slips
--    by `ref_order_code`.
-- 2. Composite index on `inventory_audit_logs (tenant_id, occurred_at DESC)`
--    accelerating `/sysadmin` audit log listing ordered by latest timestamp.
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_inv_docs_tenant_ref_order
    ON inventory_documents (tenant_id, ref_order_code)
    WHERE ref_order_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_inv_audit_tenant_occurred
    ON inventory_audit_logs (tenant_id, occurred_at DESC);
