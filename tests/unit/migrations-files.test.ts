import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadMigrationPairs } from "@connector-platform/database";

const migrationsDir = path.resolve(__dirname, "../../infrastructure/migrations");

describe("infrastructure/migrations — Structural & Rollback Pair Integrity", () => {
  it("has reversible up/down pairs for every migration and enforces core V2.0 + OQ-07..13 rules", async () => {
    const pairs = await loadMigrationPairs(migrationsDir);
    expect(pairs.map((p) => p.version)).toEqual([
      "0001_extensions_and_core_tables",
      "0002_events_and_ops_tables",
      "0003_rbac_and_sysadmin",
      "0004_indexes_and_constraints",
      "0005_rls_and_app_role",
      "0006_auth_and_webhook_lookup_fn",
      "0007_inventory_core_schema",
      "0008_inventory_rls_and_rpcs",
      "0009_inventory_seed_rbac_and_catalog",
      "0010_inventory_oauth_approval",
      "0011_inventory_floor_meter_and_disposal",
      "0012_inventory_disposal_hold",
      "0013_inventory_eod_snapshot_and_retroactive_approval",
      "0014_inventory_sysadmin_auth",
      "0015_inventory_custom_roles_admin_and_sysadmin_audit",
      "0016_inventory_menu_visibility_and_product_guards",
      "0017_inventory_order_outbound_sync",
      "0018_inventory_disposal_menu_key",
      "0019_inventory_audit_and_notifications",
      "0020_inventory_demo_data_management",
      "0021_inventory_perf_indexes",
      "0022_inventory_export_limits_config",
    ]);

    const combinedUp = pairs.map((p) => p.upSql).join("\n");

    // 17 Spec Section 7.2 tables + tenant_api_keys + 4 RBAC/SysAdmin tables + conditional queue_jobs
    const expectedTables = [
      "tenants",
      "tenant_api_keys",
      "connections",
      "connection_credentials",
      "contacts",
      "channel_identities",
      "conversations",
      "messages",
      "attachments",
      "leads",
      "provider_events",
      "canonical_events",
      "webhook_subscriptions",
      "webhook_deliveries",
      "outbound_commands",
      "sync_cursors",
      "audit_logs",
      "dead_letter_jobs",
      "queue_jobs",
      "sysadmin_accounts",
      "role_templates",
      "tenant_users",
      "user_permission_flags",
      "sys_config",
      "roles",
      "permissions",
      "role_permissions",
      "inventory_users",
      "warehouses",
      "storage_locations",
      "products",
      "unit_conversions",
      "stock_balances",
      "inventory_documents",
      "inventory_document_items",
      "orders",
      "order_items",
      "stock_movements",
      "refunds",
      "inventory_audit_logs",
      "cost_recalc_jobs",
      "disposal_hold_lots",
      "daily_inventory_snapshots",
      "inventory_job_runs",
      "retroactive_approval_requests",
      "inventory_sysadmin_accounts",
    ];

    for (const table of expectedTables) {
      expect(combinedUp).toContain(`CREATE TABLE`);
      expect(combinedUp).toMatch(new RegExp(`CREATE TABLE(?: IF NOT EXISTS)?\\s+${table}\\b`));
    }

    // OQ-08 checks
    expect(combinedUp).toContain("parent_correlation_id");
    expect(combinedUp).toContain("encrypted_signing_secret");
    expect(combinedUp).toContain("uq_provider_events_provider_event_id");

    // OQ-02 & OQ-12 & Phase 2 Migration 0006 checks
    expect(combinedUp).toContain("NOBYPASSRLS");
    expect(combinedUp).toContain("FORCE ROW LEVEL SECURITY");
    expect(combinedUp).toContain("chk_role_template_not_sysadmin");
    expect(combinedUp).toContain("resolve_api_key_auth");
    expect(combinedUp).toContain("resolve_webhook_connection");
    expect(combinedUp).toContain("SET search_path = public, pg_temp");

    // Binh An Sprint 1 inventory checks
    expect(combinedUp).toContain("uq_products_tenant_sku_width");
    expect(combinedUp).toContain("raw_spec_label");
    expect(combinedUp).toContain("inv_current_warehouse_id");
    expect(combinedUp).toContain("request.jwt.claims");
    expect(combinedUp).toContain("rpc_confirm_inbound_receipt");
    expect(combinedUp).toContain("rpc_get_nxt_report");
    expect(combinedUp).toContain("nxt.view_cost");
    expect(combinedUp).toContain("ORDER BY product_id ASC");

    // Binh An Gmail OAuth & Admin Approval checks (0010)
    expect(combinedUp).toContain("PENDING_APPROVAL");
    expect(combinedUp).toContain("inv_is_active_member");
    expect(combinedUp).toContain("rpc_upsert_oauth_pending_user");
    expect(combinedUp).toContain("rpc_approve_inventory_user");
    expect(combinedUp).toContain("rpc_reject_inventory_user");
    expect(combinedUp).toContain("rpc_update_inventory_user_access");

    // Binh An FLOOR_METER & Odd-Lot Disposal checks (0011)
    expect(combinedUp).toContain("sellable_rounding_mode");
    expect(combinedUp).toContain("FLOOR_METER");
    expect(combinedUp).toContain("rpc_get_odd_lot_disposal_suggestions");
    expect(combinedUp).toContain("rpc_get_disposal_summary");

    // Binh An Opt-in Disposal Hold & supports_odd_lot_disposal checks (0012)
    expect(combinedUp).toContain("supports_odd_lot_disposal");
    expect(combinedUp).toContain("DISPOSAL_HOLD_NOT_SUPPORTED");
    expect(combinedUp).toContain("rpc_create_batch_disposal_slip_from_holds");
    expect(combinedUp).toContain("rpc_get_disposal_hold_report");

    // Binh An EOD 22:00-23:59 Snapshot Job & <= 1-Month Retroactive Approval checks (0013)
    expect(combinedUp).toContain("RETROACTIVE_PERIOD_EXCEEDED");
    expect(combinedUp).toContain("pg_try_advisory_xact_lock");
    expect(combinedUp).toContain("rpc_run_eod_wac_and_snapshot");
    expect(combinedUp).toContain("rpc_create_retroactive_approval_request");
    expect(combinedUp).toContain("rpc_review_retroactive_approval_request");
    expect(combinedUp).toContain("rpc_get_daily_snapshots");

    // Binh An Standalone /sysadmin Local Auth checks (0014)
    expect(combinedUp).toContain("inventory_sysadmin_accounts");
    expect(combinedUp).toContain("must_change_password");
    expect(combinedUp).toContain("scrypt$");
    expect(combinedUp).not.toContain("abcd@1234");

    // Binh An Custom Roles, Default ADMIN & SysAdmin Audit Actor Tracking checks (0015)
    expect(combinedUp).toContain("'ADMIN'");
    expect(combinedUp).toContain("actor_type");
    expect(combinedUp).toContain("idx_inv_audit_actor_type");

    // Binh An FR-SYS-DEMO: Demo Data Management & Safe Cleanup checks (0020)
    expect(combinedUp).toContain("is_demo BOOLEAN NOT NULL DEFAULT FALSE");
    expect(combinedUp).toContain("demo_tools_locked");
    expect(combinedUp).toContain("rpc_preview_demo_data");
    expect(combinedUp).toContain("rpc_seed_demo_data");
    expect(combinedUp).toContain("rpc_cleanup_demo_data");
    expect(combinedUp).toContain("XOA-DEMO");

    // Binh An Phase 2 Performance Indexes checks (0021)
    expect(combinedUp).toContain("idx_inv_docs_tenant_ref_order");
    expect(combinedUp).toContain("idx_inv_audit_tenant_occurred");

    // Binh An Configurable Export Limits checks (0022)
    expect(combinedUp).toContain("export_max_days");
    expect(combinedUp).toContain("export_max_rows_csv");
    expect(combinedUp).toContain("export_max_rows_xlsx");
  });
});
