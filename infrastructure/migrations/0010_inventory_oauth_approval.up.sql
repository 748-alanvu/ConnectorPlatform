-- Migration 0010: Google OAuth (Personal Gmail) Registration & Admin Approval Workflow
-- Adds PENDING_APPROVAL / ACTIVE / REJECTED / SUSPENDED lifecycle to inventory_users,
-- nullable role_id while pending, unique email & auth_user_id linkage, default_warehouse_id,
-- strict DB-level RLS blocking PENDING_APPROVAL/REJECTED/SUSPENDED users from all business tables,
-- and atomic RPCs with automatic session_version bump + inventory_audit_logs.

-- ---------------------------------------------------------------------------
-- 1. Extend inventory_users for Supabase Auth Google OAuth + Approval Lifecycle
-- ---------------------------------------------------------------------------
ALTER TABLE inventory_users
    ALTER COLUMN role_id DROP NOT NULL;

ALTER TABLE inventory_users
    ADD COLUMN IF NOT EXISTS email VARCHAR(255) NULL,
    ADD COLUMN IF NOT EXISTS avatar_url TEXT NULL,
    ADD COLUMN IF NOT EXISTS default_warehouse_id UUID NULL REFERENCES warehouses(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS approved_by UUID NULL REFERENCES inventory_users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS rejection_reason TEXT NULL;

-- Convert status from inv_user_status enum to VARCHAR(32) with CHECK constraint (transactional & reversible)
ALTER TABLE inventory_users
    ALTER COLUMN status DROP DEFAULT;

ALTER TABLE inventory_users
    ALTER COLUMN status TYPE VARCHAR(32)
    USING (
        CASE
            WHEN status::text = 'LOCKED' THEN 'SUSPENDED'
            ELSE status::text
        END
    );

ALTER TABLE inventory_users
    ALTER COLUMN status SET DEFAULT 'PENDING_APPROVAL';

ALTER TABLE inventory_users
    ADD CONSTRAINT chk_inventory_users_status
        CHECK (status IN ('PENDING_APPROVAL', 'ACTIVE', 'REJECTED', 'SUSPENDED')),
    ADD CONSTRAINT chk_inventory_users_active_requires_role
        CHECK (status <> 'ACTIVE' OR role_id IS NOT NULL);

-- Unique indexes per tenant for email and Supabase auth_user_id
CREATE UNIQUE INDEX uq_inventory_users_tenant_email
    ON inventory_users (tenant_id, lower(email))
    WHERE email IS NOT NULL;

CREATE UNIQUE INDEX uq_inventory_users_tenant_auth_uid
    ON inventory_users (tenant_id, auth_user_id)
    WHERE auth_user_id IS NOT NULL;

-- Backfill email & default warehouse for existing seeded staff
DO $$
DECLARE
    v_tenant_id UUID := '00000000-0000-0000-0000-000000000001'::uuid;
    v_default_wh UUID := '00000000-0000-0000-0000-000000000101'::uuid;
BEGIN
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);
    IF EXISTS (SELECT 1 FROM warehouses WHERE id = v_default_wh AND tenant_id = v_tenant_id) THEN
        UPDATE inventory_users
        SET email = COALESCE(email, CASE WHEN account_identifier LIKE '%@%' THEN lower(account_identifier) ELSE NULL END),
            default_warehouse_id = COALESCE(default_warehouse_id, v_default_wh)
        WHERE tenant_id = v_tenant_id;
    END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Update User Lifecycle Trigger (bump session_version on role/status/warehouse change)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_inventory_user_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'USER_HARD_DELETE_FORBIDDEN: Suspend or reject user account instead of deleting.';
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF NEW.role_id IS DISTINCT FROM OLD.role_id
           OR NEW.status IS DISTINCT FROM OLD.status
           OR NEW.default_warehouse_id IS DISTINCT FROM OLD.default_warehouse_id THEN
            NEW.session_version := OLD.session_version + 1;
        END IF;
        NEW.version := OLD.version + 1;
        NEW.updated_at := NOW();
    END IF;
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Strengthen RLS Helpers: Strictly require ACTIVE + role_id IS NOT NULL
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inv_is_active_member()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_user_id UUID := inv_current_user_id();
    v_claimed_session_ver INT := NULLIF(current_setting('app.current_session_version', true), '')::int;
    v_user RECORD;
BEGIN
    IF v_tenant_id IS NULL THEN
        RETURN FALSE;
    END IF;

    -- Non-user service/probe context (no user UUID set): tenant isolation still enforced
    IF v_user_id IS NULL THEN
        RETURN TRUE;
    END IF;

    SELECT u.id, u.status, u.role_id, u.session_version
    INTO v_user
    FROM inventory_users u
    WHERE (u.id = v_user_id OR u.auth_user_id = v_user_id)
      AND u.tenant_id = v_tenant_id
    LIMIT 1;

    IF v_user.id IS NULL THEN
        RETURN FALSE;
    END IF;

    IF v_user.status <> 'ACTIVE' OR v_user.role_id IS NULL THEN
        RETURN FALSE;
    END IF;

    IF v_claimed_session_ver IS NOT NULL AND v_user.session_version <> v_claimed_session_ver THEN
        RETURN FALSE;
    END IF;

    RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION inv_current_role_code()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_user_id UUID := inv_current_user_id();
    v_tenant_id UUID := inv_current_tenant_id();
    v_setting TEXT := NULLIF(current_setting('app.current_user_role', true), '');
    v_claims_raw TEXT;
    v_db_role TEXT;
BEGIN
    IF v_user_id IS NOT NULL AND v_tenant_id IS NOT NULL THEN
        SELECT r.code INTO v_db_role
        FROM inventory_users u
        JOIN roles r ON r.id = u.role_id
        WHERE (u.id = v_user_id OR u.auth_user_id = v_user_id)
          AND u.tenant_id = v_tenant_id
          AND u.status = 'ACTIVE'
          AND u.role_id IS NOT NULL
        LIMIT 1;
        RETURN v_db_role; -- NULL if user is PENDING_APPROVAL / REJECTED / SUSPENDED
    END IF;

    IF v_setting IS NOT NULL THEN
        RETURN v_setting;
    END IF;

    v_claims_raw := NULLIF(current_setting('request.jwt.claims', true), '');
    IF v_claims_raw IS NOT NULL THEN
        RETURN NULLIF(v_claims_raw::jsonb ->> 'user_role', '');
    END IF;

    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION inv_has_permission(p_perm_code TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_user_id UUID := inv_current_user_id();
    v_role_code TEXT := NULLIF(current_setting('app.current_user_role', true), '');
    v_claimed_session_ver INT := NULLIF(current_setting('app.current_session_version', true), '')::int;
    v_user RECORD;
    v_allowed BOOLEAN := FALSE;
BEGIN
    IF v_tenant_id IS NULL THEN
        RETURN FALSE;
    END IF;

    -- When a specific user UUID is present, strictly enforce status='ACTIVE' & role_id IS NOT NULL
    IF v_user_id IS NOT NULL THEN
        SELECT u.id, u.role_id, u.status, u.session_version
        INTO v_user
        FROM inventory_users u
        WHERE (u.id = v_user_id OR u.auth_user_id = v_user_id)
          AND u.tenant_id = v_tenant_id
        LIMIT 1;

        IF v_user.id IS NULL OR v_user.status <> 'ACTIVE' OR v_user.role_id IS NULL THEN
            RETURN FALSE;
        END IF;

        IF v_claimed_session_ver IS NOT NULL AND v_user.session_version <> v_claimed_session_ver THEN
            RETURN FALSE; -- Real-time session revocation
        END IF;

        SELECT EXISTS (
            SELECT 1 FROM role_permissions rp
            WHERE rp.tenant_id = v_tenant_id
              AND rp.role_id = v_user.role_id
              AND rp.permission_code = p_perm_code
        ) INTO v_allowed;
        RETURN v_allowed;
    END IF;

    -- Fallback for service-level role probe (no user UUID)
    v_role_code := COALESCE(v_role_code, inv_current_role_code());
    IF v_role_code IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1
            FROM roles r
            JOIN role_permissions rp ON rp.role_id = r.id
            WHERE r.tenant_id = v_tenant_id
              AND r.code = v_role_code
              AND rp.permission_code = p_perm_code
        ) INTO v_allowed;
        RETURN v_allowed;
    END IF;

    RETURN FALSE;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Tighten RLS Policies so PENDING_APPROVAL / REJECTED / SUSPENDED are blocked from ALL business tables
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    tbl TEXT;
    inv_tenant_only_tables TEXT[] := ARRAY[
        'sys_config',
        'roles',
        'role_permissions',
        'warehouses',
        'suppliers',
        'products',
        'unit_conversions',
        'inventory_document_items',
        'orders',
        'order_items',
        'refunds',
        'inventory_audit_logs',
        'cost_recalc_jobs'
    ];
    inv_warehouse_scoped_tables TEXT[] := ARRAY[
        'storage_locations',
        'inventory_rolls',
        'stock_balances',
        'inventory_documents',
        'stock_movements'
    ];
BEGIN
    FOREACH tbl IN ARRAY inv_tenant_only_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'tenant_isolation_' || tbl, tbl);
        EXECUTE format(
            'CREATE POLICY %I ON %I FOR ALL
             USING (tenant_id = inv_current_tenant_id() AND inv_is_active_member())
             WITH CHECK (tenant_id = inv_current_tenant_id() AND inv_is_active_member())',
            'tenant_isolation_' || tbl,
            tbl
        );
    END LOOP;

    FOREACH tbl IN ARRAY inv_warehouse_scoped_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'tenant_isolation_' || tbl, tbl);
        EXECUTE format(
            'CREATE POLICY %I ON %I FOR ALL
             USING (
                 tenant_id = inv_current_tenant_id()
                 AND inv_is_active_member()
                 AND (inv_current_warehouse_id() IS NULL OR warehouse_id = inv_current_warehouse_id())
             )
             WITH CHECK (
                 tenant_id = inv_current_tenant_id()
                 AND inv_is_active_member()
                 AND (inv_current_warehouse_id() IS NULL OR warehouse_id = inv_current_warehouse_id())
             )',
            'tenant_isolation_' || tbl,
            tbl
        );
    END LOOP;
END
$$;

-- inventory_users: pending/rejected/suspended users can ONLY read their own status row; mutations require active member
DROP POLICY IF EXISTS tenant_isolation_inventory_users ON inventory_users;
CREATE POLICY tenant_isolation_inventory_users_select ON inventory_users
    FOR SELECT
    USING (
        tenant_id = inv_current_tenant_id()
        AND (
            inv_is_active_member()
            OR id = inv_current_user_id()
            OR auth_user_id = inv_current_user_id()
        )
    );
CREATE POLICY tenant_isolation_inventory_users_write ON inventory_users
    FOR ALL
    USING (tenant_id = inv_current_tenant_id() AND inv_is_active_member())
    WITH CHECK (tenant_id = inv_current_tenant_id() AND inv_is_active_member());

-- ---------------------------------------------------------------------------
-- 5. Atomic OAuth & Admin Approval RPCs (with session_version bump + audit log)
-- ---------------------------------------------------------------------------

-- 5.1. First-time Gmail OAuth registration (auto-creates PENDING_APPROVAL with role_id = NULL)
CREATE OR REPLACE FUNCTION rpc_upsert_oauth_pending_user(
    p_auth_user_id UUID,
    p_email VARCHAR,
    p_full_name VARCHAR,
    p_avatar_url TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_norm_email VARCHAR := lower(btrim(p_email));
    v_user RECORD;
    v_role_code TEXT;
    v_new_id UUID;
BEGIN
    IF v_tenant_id IS NULL THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing tenant context.';
    END IF;
    IF v_norm_email IS NULL OR v_norm_email = '' THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Email is required for Google OAuth sign-in.';
    END IF;

    SELECT u.*, r.code AS role_code
    INTO v_user
    FROM inventory_users u
    LEFT JOIN roles r ON r.id = u.role_id
    WHERE u.tenant_id = v_tenant_id
      AND (
          (p_auth_user_id IS NOT NULL AND u.auth_user_id = p_auth_user_id)
          OR lower(COALESCE(u.email, '')) = v_norm_email
          OR lower(u.account_identifier) = v_norm_email
      )
    LIMIT 1;

    IF v_user.id IS NOT NULL THEN
        -- Link auth_user_id / email / avatar if not yet linked (without changing status or role)
        UPDATE inventory_users
        SET auth_user_id = COALESCE(auth_user_id, p_auth_user_id),
            email = COALESCE(email, v_norm_email),
            avatar_url = COALESCE(p_avatar_url, avatar_url)
        WHERE id = v_user.id;

        SELECT u.*, r.code AS role_code
        INTO v_user
        FROM inventory_users u
        LEFT JOIN roles r ON r.id = u.role_id
        WHERE u.id = v_user.id;

        RETURN jsonb_build_object(
            'id', v_user.id,
            'auth_user_id', v_user.auth_user_id,
            'email', v_user.email,
            'full_name', v_user.full_name,
            'avatar_url', v_user.avatar_url,
            'status', v_user.status,
            'role', v_user.role_code,
            'default_warehouse_id', v_user.default_warehouse_id,
            'session_version', v_user.session_version,
            'rejection_reason', v_user.rejection_reason,
            'is_new', false
        );
    END IF;

    INSERT INTO inventory_users (
        tenant_id, auth_user_id, email, full_name, avatar_url,
        account_identifier, role_id, status, session_version
    ) VALUES (
        v_tenant_id, p_auth_user_id, v_norm_email,
        COALESCE(NULLIF(btrim(p_full_name), ''), split_part(v_norm_email, '@', 1)),
        p_avatar_url,
        v_norm_email, NULL, 'PENDING_APPROVAL', 1
    )
    RETURNING id INTO v_new_id;

    INSERT INTO inventory_audit_logs (
        tenant_id, user_id, user_role, action_type, entity_table, entity_id,
        new_values, reason
    ) VALUES (
        v_tenant_id, v_new_id, 'PENDING_APPROVAL', 'USER_OAUTH_REGISTERED_PENDING',
        'inventory_users', v_new_id,
        jsonb_build_object('email', v_norm_email, 'auth_user_id', p_auth_user_id, 'status', 'PENDING_APPROVAL'),
        'Đăng nhập Gmail lần đầu — chờ Admin phê duyệt'
    );

    RETURN jsonb_build_object(
        'id', v_new_id,
        'auth_user_id', p_auth_user_id,
        'email', v_norm_email,
        'full_name', COALESCE(NULLIF(btrim(p_full_name), ''), split_part(v_norm_email, '@', 1)),
        'avatar_url', p_avatar_url,
        'status', 'PENDING_APPROVAL',
        'role', NULL,
        'default_warehouse_id', NULL,
        'session_version', 1,
        'rejection_reason', NULL,
        'is_new', true
    );
END;
$$;

-- 5.2. Admin Approve User (assigns role + default warehouse, sets ACTIVE, bumps session_version + audit log)
CREATE OR REPLACE FUNCTION rpc_approve_inventory_user(
    p_target_user_id UUID,
    p_role_code VARCHAR,
    p_warehouse_id UUID,
    p_actor_id UUID DEFAULT NULL,
    p_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_actor_role TEXT := COALESCE(inv_current_role_code(), 'OWNER');
    v_role_id UUID;
    v_wh_id UUID;
    v_old RECORD;
    v_new RECORD;
BEGIN
    IF NOT inv_has_permission('users.manage') THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing users.manage permission.';
    END IF;

    SELECT id INTO v_role_id
    FROM roles
    WHERE tenant_id = v_tenant_id AND code = p_role_code;
    IF v_role_id IS NULL THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Role % not found.', p_role_code;
    END IF;

    SELECT id INTO v_wh_id
    FROM warehouses
    WHERE tenant_id = v_tenant_id AND id = p_warehouse_id;
    IF v_wh_id IS NULL THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Warehouse % not found in tenant.', p_warehouse_id;
    END IF;

    SELECT u.*, r.code AS old_role_code INTO v_old
    FROM inventory_users u
    LEFT JOIN roles r ON r.id = u.role_id
    WHERE u.id = p_target_user_id AND u.tenant_id = v_tenant_id
    FOR UPDATE OF u;

    IF v_old.id IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND: User % not found.', p_target_user_id;
    END IF;

    UPDATE inventory_users
    SET role_id = v_role_id,
        default_warehouse_id = v_wh_id,
        status = 'ACTIVE',
        approved_by = p_actor_id,
        approved_at = NOW(),
        rejection_reason = NULL
    WHERE id = p_target_user_id
    RETURNING * INTO v_new;

    INSERT INTO inventory_audit_logs (
        tenant_id, user_id, user_role, action_type, entity_table, entity_id,
        old_values, new_values, reason
    ) VALUES (
        v_tenant_id, p_actor_id, v_actor_role, 'USER_APPROVED',
        'inventory_users', p_target_user_id,
        jsonb_build_object('status', v_old.status, 'role', v_old.old_role_code, 'session_version', v_old.session_version),
        jsonb_build_object('status', 'ACTIVE', 'role', p_role_code, 'default_warehouse_id', v_wh_id, 'session_version', v_new.session_version),
        COALESCE(p_note, 'Phê duyệt tài khoản & cấp quyền')
    );

    RETURN jsonb_build_object(
        'id', v_new.id,
        'email', v_new.email,
        'full_name', v_new.full_name,
        'status', v_new.status,
        'role', p_role_code,
        'default_warehouse_id', v_new.default_warehouse_id,
        'session_version', v_new.session_version,
        'approved_at', v_new.approved_at
    );
END;
$$;

-- 5.3. Admin Reject Pending User (sets REJECTED, clears role_id, bumps session_version + audit log)
CREATE OR REPLACE FUNCTION rpc_reject_inventory_user(
    p_target_user_id UUID,
    p_reason TEXT DEFAULT NULL,
    p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_actor_role TEXT := COALESCE(inv_current_role_code(), 'OWNER');
    v_old RECORD;
    v_new RECORD;
BEGIN
    IF NOT inv_has_permission('users.manage') THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing users.manage permission.';
    END IF;

    SELECT * INTO v_old
    FROM inventory_users
    WHERE id = p_target_user_id AND tenant_id = v_tenant_id
    FOR UPDATE;

    IF v_old.id IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND: User % not found.', p_target_user_id;
    END IF;

    UPDATE inventory_users
    SET status = 'REJECTED',
        role_id = NULL,
        rejection_reason = COALESCE(NULLIF(btrim(p_reason), ''), 'Không thuộc danh sách nhân sự được cấp quyền')
    WHERE id = p_target_user_id
    RETURNING * INTO v_new;

    INSERT INTO inventory_audit_logs (
        tenant_id, user_id, user_role, action_type, entity_table, entity_id,
        old_values, new_values, reason
    ) VALUES (
        v_tenant_id, p_actor_id, v_actor_role, 'USER_REJECTED',
        'inventory_users', p_target_user_id,
        jsonb_build_object('status', v_old.status, 'session_version', v_old.session_version),
        jsonb_build_object('status', 'REJECTED', 'session_version', v_new.session_version),
        v_new.rejection_reason
    );

    RETURN jsonb_build_object(
        'id', v_new.id,
        'status', v_new.status,
        'session_version', v_new.session_version,
        'rejection_reason', v_new.rejection_reason
    );
END;
$$;

-- 5.4. Admin Update User Role / Suspend / Reactivate (always bumps session_version + writes audit log)
CREATE OR REPLACE FUNCTION rpc_update_inventory_user_access(
    p_target_user_id UUID,
    p_role_code VARCHAR DEFAULT NULL,
    p_status VARCHAR DEFAULT NULL,
    p_warehouse_id UUID DEFAULT NULL,
    p_actor_id UUID DEFAULT NULL,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id UUID := inv_current_tenant_id();
    v_actor_role TEXT := COALESCE(inv_current_role_code(), 'OWNER');
    v_old RECORD;
    v_new RECORD;
    v_role_id UUID;
    v_new_role_code TEXT;
    v_action TEXT;
BEGIN
    IF NOT inv_has_permission('users.manage') THEN
        RAISE EXCEPTION 'FORBIDDEN: Missing users.manage permission.';
    END IF;

    SELECT u.*, r.code AS old_role_code INTO v_old
    FROM inventory_users u
    LEFT JOIN roles r ON r.id = u.role_id
    WHERE u.id = p_target_user_id AND u.tenant_id = v_tenant_id
    FOR UPDATE OF u;

    IF v_old.id IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND: User % not found.', p_target_user_id;
    END IF;

    v_role_id := v_old.role_id;
    v_new_role_code := v_old.old_role_code;
    IF p_role_code IS NOT NULL THEN
        SELECT id INTO v_role_id FROM roles WHERE tenant_id = v_tenant_id AND code = p_role_code;
        IF v_role_id IS NULL THEN
            RAISE EXCEPTION 'VALIDATION_ERROR: Role % not found.', p_role_code;
        END IF;
        v_new_role_code := p_role_code;
    END IF;

    UPDATE inventory_users
    SET role_id = v_role_id,
        status = COALESCE(p_status, status),
        default_warehouse_id = COALESCE(p_warehouse_id, default_warehouse_id)
    WHERE id = p_target_user_id
    RETURNING * INTO v_new;

    v_action := CASE
        WHEN p_status = 'SUSPENDED' THEN 'USER_SUSPENDED'
        WHEN p_status = 'ACTIVE' AND v_old.status <> 'ACTIVE' THEN 'USER_REACTIVATED'
        WHEN p_role_code IS NOT NULL AND p_role_code IS DISTINCT FROM v_old.old_role_code THEN 'USER_ROLE_CHANGED'
        ELSE 'USER_ACCESS_UPDATED'
    END;

    INSERT INTO inventory_audit_logs (
        tenant_id, user_id, user_role, action_type, entity_table, entity_id,
        old_values, new_values, reason
    ) VALUES (
        v_tenant_id, p_actor_id, v_actor_role, v_action,
        'inventory_users', p_target_user_id,
        jsonb_build_object('status', v_old.status, 'role', v_old.old_role_code, 'default_warehouse_id', v_old.default_warehouse_id, 'session_version', v_old.session_version),
        jsonb_build_object('status', v_new.status, 'role', v_new_role_code, 'default_warehouse_id', v_new.default_warehouse_id, 'session_version', v_new.session_version),
        COALESCE(p_reason, v_action)
    );

    RETURN jsonb_build_object(
        'id', v_new.id,
        'email', v_new.email,
        'full_name', v_new.full_name,
        'status', v_new.status,
        'role', v_new_role_code,
        'default_warehouse_id', v_new.default_warehouse_id,
        'session_version', v_new.session_version
    );
END;
$$;

GRANT EXECUTE ON FUNCTION inv_is_active_member() TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_upsert_oauth_pending_user(UUID, VARCHAR, VARCHAR, TEXT) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_approve_inventory_user(UUID, VARCHAR, UUID, UUID, TEXT) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_reject_inventory_user(UUID, TEXT, UUID) TO connector_app;
GRANT EXECUTE ON FUNCTION rpc_update_inventory_user_access(UUID, VARCHAR, VARCHAR, UUID, UUID, TEXT) TO connector_app;
