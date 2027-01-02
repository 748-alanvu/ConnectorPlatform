-- Rollback Migration 0019: FR-ORD-AUDIT & FR-NOTI

DROP FUNCTION IF EXISTS rpc_dispatch_in_app_notifications(UUID, VARCHAR, VARCHAR, TEXT, VARCHAR, VARCHAR, UUID);
DROP TABLE IF EXISTS notification_role_rules;
DROP TABLE IF EXISTS notifications;

DELETE FROM menu_visibility_config WHERE menu_key = 'notifications';

ALTER TABLE menu_visibility_config
    DROP CONSTRAINT IF EXISTS chk_menu_visibility_key;

ALTER TABLE menu_visibility_config
    ADD CONSTRAINT chk_menu_visibility_key CHECK (
        menu_key IN (
            'nxt',
            'available_stock',
            'orders',
            'products',
            'inbound',
            'outbound',
            'disposal',
            'eod',
            'users'
        )
    );

DROP INDEX IF EXISTS idx_inv_docs_confirmed_by;
DROP INDEX IF EXISTS idx_inv_docs_created_by;
DROP INDEX IF EXISTS idx_orders_confirmed_by;
DROP INDEX IF EXISTS idx_orders_created_by;

ALTER TABLE inventory_documents
    DROP COLUMN IF EXISTS confirmed_by;

ALTER TABLE orders
    DROP COLUMN IF EXISTS confirmed_at,
    DROP COLUMN IF EXISTS confirmed_by;
