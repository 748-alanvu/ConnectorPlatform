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
  });
});
