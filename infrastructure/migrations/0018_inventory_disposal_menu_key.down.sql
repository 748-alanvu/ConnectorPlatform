-- Rollback Migration 0018: Remove 'disposal' from menu_visibility_config

DELETE FROM menu_visibility_config WHERE menu_key = 'disposal';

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
            'eod',
            'users'
        )
    );
