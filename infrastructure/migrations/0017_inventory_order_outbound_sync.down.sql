-- Rollback Migration 0017: FR-ORD-GIN Order-Outbound Sync
-- Note: PostgreSQL does not support dropping individual enum values cleanly without recreating types.

DROP INDEX IF EXISTS uq_inv_docs_active_sale_source_order;
DROP INDEX IF EXISTS idx_inv_docs_source_order;

ALTER TABLE inventory_documents
    DROP COLUMN IF EXISTS source_order_id;

ALTER TABLE order_items
    DROP COLUMN IF EXISTS note;
