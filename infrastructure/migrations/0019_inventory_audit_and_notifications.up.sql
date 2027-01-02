-- ============================================================================
-- Migration 0019 (UP): BRD Section 13.6 — FR-ORD-AUDIT (`confirmed_by`),
-- FR-NOTI (`notifications`, `notification_role_rules`, `'notifications'` menu_key).
-- ============================================================================

-- 1. FR-ORD-AUDIT: Persist confirmed_by / confirmed_at on orders & confirmed_by on inventory_documents
ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS confirmed_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ NULL;

ALTER TABLE inventory_documents
    ADD COLUMN IF NOT EXISTS confirmed_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL;

-- Backfill confirmed_by on already-confirmed documents from approved_by
UPDATE inventory_documents
SET confirmed_by = approved_by
WHERE confirmed_by IS NULL
  AND approved_by IS NOT NULL
  AND doc_status = 'CONFIRMED';

CREATE INDEX IF NOT EXISTS idx_orders_created_by ON orders (tenant_id, created_by) WHERE created_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_confirmed_by ON orders (tenant_id, confirmed_by) WHERE confirmed_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inv_docs_created_by ON inventory_documents (tenant_id, created_by) WHERE created_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inv_docs_confirmed_by ON inventory_documents (tenant_id, confirmed_by) WHERE confirmed_by IS NOT NULL;

-- 2. Register 'notifications' menu_key in menu_visibility_config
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
            'notifications',
            'eod',
            'users'
        )
    );

-- 3. FR-NOTI: In-App Notifications Table (per tenant & recipient user, NO Web Push)
CREATE TABLE IF NOT EXISTS notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    recipient_user_id UUID NOT NULL REFERENCES inventory_users(id) ON DELETE CASCADE,
    event_type VARCHAR(64) NOT NULL,
    title VARCHAR(200) NOT NULL,
    body TEXT NOT NULL,
    entity_type VARCHAR(50) NULL,
    entity_id VARCHAR(128) NULL,
    is_read BOOLEAN NOT NULL DEFAULT FALSE,
    read_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_unread
    ON notifications (tenant_id, recipient_user_id, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_tenant_created
    ON notifications (tenant_id, created_at DESC);

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_notifications_select ON notifications;
CREATE POLICY tenant_isolation_notifications_select ON notifications
    FOR SELECT
    USING (
        tenant_id = inv_current_tenant_id()
        AND inv_is_active_member()
        AND (recipient_user_id = inv_current_user_id() OR inv_has_permission('users.manage'))
    );

DROP POLICY IF EXISTS tenant_isolation_notifications_insert ON notifications;
CREATE POLICY tenant_isolation_notifications_insert ON notifications
    FOR INSERT
    WITH CHECK (
        tenant_id = inv_current_tenant_id()
    );

DROP POLICY IF EXISTS tenant_isolation_notifications_update ON notifications;
CREATE POLICY tenant_isolation_notifications_update ON notifications
    FOR UPDATE
    USING (
        tenant_id = inv_current_tenant_id()
        AND inv_is_active_member()
        AND (recipient_user_id = inv_current_user_id() OR inv_has_permission('users.manage'))
    )
    WITH CHECK (
        tenant_id = inv_current_tenant_id()
        AND inv_is_active_member()
        AND (recipient_user_id = inv_current_user_id() OR inv_has_permission('users.manage'))
    );

DROP POLICY IF EXISTS tenant_isolation_notifications_delete ON notifications;
CREATE POLICY tenant_isolation_notifications_delete ON notifications
    FOR DELETE
    USING (
        tenant_id = inv_current_tenant_id()
        AND inv_is_active_member()
        AND inv_has_permission('users.manage')
    );

GRANT SELECT, INSERT, UPDATE, DELETE ON notifications TO connector_app;

-- 4. FR-NOTI: Per-Tenant Notification Role Recipient Matrix
CREATE TABLE IF NOT EXISTS notification_role_rules (
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    event_type VARCHAR(64) NOT NULL,
    role_code VARCHAR(50) NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    updated_by VARCHAR(128) NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, event_type, role_code),
    CONSTRAINT chk_noti_rule_event_type CHECK (
        event_type IN (
            'USER_PENDING_APPROVAL',
            'USER_APPROVED',
            'ORDER_CREATED',
            'ORDER_CONFIRMED',
            'GRN_CREATED',
            'GIN_CREATED',
            'DISPOSAL_REQUESTED',
            'RETROACTIVE_APPROVAL_REQUESTED'
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_notification_role_rules_tenant
    ON notification_role_rules (tenant_id, event_type);

ALTER TABLE notification_role_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_role_rules FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_noti_rules_select ON notification_role_rules;
CREATE POLICY tenant_isolation_noti_rules_select ON notification_role_rules
    FOR SELECT
    USING (tenant_id = inv_current_tenant_id());

DROP POLICY IF EXISTS tenant_isolation_noti_rules_write ON notification_role_rules;
CREATE POLICY tenant_isolation_noti_rules_write ON notification_role_rules
    FOR ALL
    USING (
        tenant_id = inv_current_tenant_id()
        AND inv_is_active_member()
        AND inv_has_permission('users.manage')
    )
    WITH CHECK (
        tenant_id = inv_current_tenant_id()
        AND inv_is_active_member()
        AND inv_has_permission('users.manage')
    );

GRANT SELECT, INSERT, UPDATE, DELETE ON notification_role_rules TO connector_app;

-- 5. SECURITY DEFINER helper for post-commit non-blocking notification dispatch
--    (ensures OAuth pending signup & cross-role alerts work cleanly under FORCE RLS)
CREATE OR REPLACE FUNCTION rpc_dispatch_in_app_notifications(
    p_tenant_id UUID,
    p_event_type VARCHAR,
    p_title VARCHAR,
    p_body TEXT,
    p_entity_type VARCHAR DEFAULT NULL,
    p_entity_id VARCHAR DEFAULT NULL,
    p_direct_recipient_user_id UUID DEFAULT NULL
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_inserted INT := 0;
BEGIN
    IF p_tenant_id IS NULL OR p_event_type IS NULL THEN
        RETURN 0;
    END IF;

    -- Direct-recipient rule (e.g. USER_APPROVED strictly targets ONLY the approved user)
    IF p_event_type = 'USER_APPROVED' OR p_direct_recipient_user_id IS NOT NULL THEN
        IF p_direct_recipient_user_id IS NULL THEN
            RETURN 0;
        END IF;
        INSERT INTO notifications (
            tenant_id, recipient_user_id, event_type, title, body, entity_type, entity_id
        )
        SELECT
            u.tenant_id, u.id, p_event_type, p_title, p_body, p_entity_type, p_entity_id
        FROM inventory_users u
        WHERE u.tenant_id = p_tenant_id
          AND u.id = p_direct_recipient_user_id
          AND u.status = 'ACTIVE';
        GET DIAGNOSTICS v_inserted = ROW_COUNT;
        RETURN v_inserted;
    END IF;

    -- Role-matrix rule: notify all ACTIVE users holding an enabled role for p_event_type
    INSERT INTO notifications (
        tenant_id, recipient_user_id, event_type, title, body, entity_type, entity_id
    )
    SELECT DISTINCT
        u.tenant_id, u.id, p_event_type, p_title, p_body, p_entity_type, p_entity_id
    FROM inventory_users u
    JOIN roles r ON r.id = u.role_id AND r.tenant_id = u.tenant_id
    JOIN notification_role_rules nr
      ON nr.tenant_id = u.tenant_id
     AND nr.event_type = p_event_type
     AND nr.role_code = r.code
     AND nr.enabled = TRUE
    WHERE u.tenant_id = p_tenant_id
      AND u.status = 'ACTIVE';

    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    RETURN v_inserted;
END;
$$;

GRANT EXECUTE ON FUNCTION rpc_dispatch_in_app_notifications(UUID, VARCHAR, VARCHAR, TEXT, VARCHAR, VARCHAR, UUID) TO connector_app;

-- 6. Seed default menu_visibility_config ('notifications') & default notification_role_rules
DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-4000-a000-00000000ba01';
BEGIN
    IF EXISTS (SELECT 1 FROM tenants WHERE id = v_tenant_id) THEN
        INSERT INTO menu_visibility_config (tenant_id, menu_key, is_visible, updated_by)
        VALUES (v_tenant_id, 'notifications', TRUE, 'migration_0019')
        ON CONFLICT (tenant_id, menu_key) DO NOTHING;

        INSERT INTO notification_role_rules (tenant_id, event_type, role_code, enabled, updated_by)
        VALUES
            (v_tenant_id, 'USER_PENDING_APPROVAL', 'OWNER', TRUE, 'migration_0019'),
            (v_tenant_id, 'USER_PENDING_APPROVAL', 'ADMIN', TRUE, 'migration_0019'),
            (v_tenant_id, 'ORDER_CREATED', 'OWNER', TRUE, 'migration_0019'),
            (v_tenant_id, 'ORDER_CREATED', 'ADMIN', TRUE, 'migration_0019'),
            (v_tenant_id, 'ORDER_CREATED', 'WAREHOUSE_MANAGER', TRUE, 'migration_0019'),
            (v_tenant_id, 'ORDER_CONFIRMED', 'OWNER', TRUE, 'migration_0019'),
            (v_tenant_id, 'ORDER_CONFIRMED', 'ADMIN', TRUE, 'migration_0019'),
            (v_tenant_id, 'ORDER_CONFIRMED', 'WAREHOUSE_MANAGER', TRUE, 'migration_0019'),
            (v_tenant_id, 'ORDER_CONFIRMED', 'WAREHOUSE_STAFF', TRUE, 'migration_0019'),
            (v_tenant_id, 'GRN_CREATED', 'OWNER', TRUE, 'migration_0019'),
            (v_tenant_id, 'GRN_CREATED', 'ADMIN', TRUE, 'migration_0019'),
            (v_tenant_id, 'GRN_CREATED', 'WAREHOUSE_MANAGER', TRUE, 'migration_0019'),
            (v_tenant_id, 'GRN_CREATED', 'ACCOUNTANT', TRUE, 'migration_0019'),
            (v_tenant_id, 'GIN_CREATED', 'OWNER', TRUE, 'migration_0019'),
            (v_tenant_id, 'GIN_CREATED', 'ADMIN', TRUE, 'migration_0019'),
            (v_tenant_id, 'GIN_CREATED', 'WAREHOUSE_MANAGER', TRUE, 'migration_0019'),
            (v_tenant_id, 'DISPOSAL_REQUESTED', 'OWNER', TRUE, 'migration_0019'),
            (v_tenant_id, 'DISPOSAL_REQUESTED', 'ADMIN', TRUE, 'migration_0019'),
            (v_tenant_id, 'DISPOSAL_REQUESTED', 'WAREHOUSE_MANAGER', TRUE, 'migration_0019'),
            (v_tenant_id, 'DISPOSAL_REQUESTED', 'ACCOUNTANT', TRUE, 'migration_0019'),
            (v_tenant_id, 'RETROACTIVE_APPROVAL_REQUESTED', 'OWNER', TRUE, 'migration_0019'),
            (v_tenant_id, 'RETROACTIVE_APPROVAL_REQUESTED', 'ADMIN', TRUE, 'migration_0019'),
            (v_tenant_id, 'RETROACTIVE_APPROVAL_REQUESTED', 'ACCOUNTANT', TRUE, 'migration_0019')
        ON CONFLICT (tenant_id, event_type, role_code) DO NOTHING;
    END IF;
END
$$;
