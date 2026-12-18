import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildConnectorServer } from "@connector-platform/api";
import { generateTenantApiKey } from "@connector-platform/auth";
import { generateMasterKeyHex } from "@connector-platform/credentials";
import {
  createDatabasePool,
  insertAuditLog,
  insertDeadLetterJob,
  migrateUp,
  upsertSyncCursor,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import { InMemoryQueueClient } from "@connector-platform/queue";

function loadLocalEnv(): void {
  const envPath = path.resolve(__dirname, "../../.env");
  if (!existsSync(envPath)) return;
  for (const rawLine of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env) && val) process.env[key] = val;
  }
}

loadLocalEnv();
const rawDbUrl = process.env.DATABASE_URL;
const DATABASE_URL = rawDbUrl && !rawDbUrl.includes("<password>") ? rawDbUrl : undefined;
const migrationsDir = path.resolve(__dirname, "../../infrastructure/migrations");

const ALL_RLS_PROTECTED_TABLES = [
  "tenants",
  "tenant_api_keys",
  "connections",
  "connection_credentials",
  "provider_events",
  "canonical_events",
  "contacts",
  "channel_identities",
  "conversations",
  "messages",
  "attachments",
  "leads",
  "webhook_subscriptions",
  "webhook_deliveries",
  "outbound_commands",
  "dead_letter_jobs",
  "audit_logs",
  "sync_cursors",
  "tenant_users",
  "user_permission_flags",
  "sysadmin_accounts",
  "role_templates",
] as const;

describe.skipIf(!DATABASE_URL)(
  "Security: Phase 8 Comprehensive RLS, SysAdmin Isolation & Per-Tenant Rate-Limit Hardening (Supabase Dev)",
  () => {
    const TENANT_A = randomUUID();
    const TENANT_B = randomUUID();
    const MASTER_KEY = generateMasterKeyHex();
    const keyA = generateTenantApiKey();
    const keyB = generateTenantApiKey();

    let pool: Pool;
    let server: FastifyInstance;
    let connAId: string;
    let connBId: string;
    let dlqBId: string;

    beforeAll(async () => {
      pool = createDatabasePool({ connectionString: DATABASE_URL!, max: 3 });
      await migrateUp(pool, migrationsDir);

      // Seed Tenant A and Tenant B with API keys & SysAdmin account
      await pool.query(
        `INSERT INTO tenants (id, name, status) VALUES ($1, 'Hardening A', 'active'), ($2, 'Hardening B', 'active')`,
        [TENANT_A, TENANT_B],
      );
      await pool.query(
        `INSERT INTO tenant_api_keys (tenant_id, name, key_prefix, key_hash, scopes, status)
         VALUES ($1, 'Key A', $2, $3, ARRAY['*'], 'active'),
                ($4, 'Key B', $5, $6, ARRAY['*'], 'active')`,
        [TENANT_A, keyA.keyPrefix, keyA.keyHash, TENANT_B, keyB.keyPrefix, keyB.keyHash],
      );
      await pool.query(
        `INSERT INTO sysadmin_accounts (email, display_name, password_hash)
         VALUES ('hardening-sysadmin@internal.local', 'Platform SysAdmin', 'hash_only')
         ON CONFLICT (email) DO NOTHING`,
      );

      server = buildConnectorServer({
        pool,
        queue: new InMemoryQueueClient(),
        masterEncryptionKey: MASTER_KEY,
        enforceAppRole: true,
        rateLimit: {
          enabled: true,
          windowMs: 60_000,
          maxRequests: 8, // Tight limit to verify Tenant A 429 doesn't affect Tenant B
          webhookMaxRequests: 100,
        },
      });

      // Create connections & data for both tenants via real API
      const cA = await server.inject({
        method: "POST",
        url: "/v1/connections",
        headers: { Authorization: `Bearer ${keyA.rawKey}` },
        payload: {
          provider: "zalo",
          account_identifier: `oa_a_${TENANT_A.slice(0, 6)}`,
          credentials: { access_token: "tok_a", webhook_secret: "sec_a" },
        },
      });
      expect(cA.statusCode).toBe(201);
      connAId = (cA.json() as { id: string }).id;

      const cB = await server.inject({
        method: "POST",
        url: "/v1/connections",
        headers: { Authorization: `Bearer ${keyB.rawKey}` },
        payload: {
          provider: "zalo",
          account_identifier: `oa_b_${TENANT_B.slice(0, 6)}`,
          credentials: { access_token: "tok_b", webhook_secret: "sec_b" },
        },
      });
      expect(cB.statusCode).toBe(201);
      connBId = (cB.json() as { id: string }).id;

      // Seed sync_cursors, dead_letter_jobs, and audit_logs for both tenants
      await withTenantTransaction(
        pool,
        TENANT_A,
        async (client) => {
          await upsertSyncCursor(client, {
            tenantId: TENANT_A,
            connectionId: connAId,
            syncType: "leads",
            cursorValue: "cursor_A",
          });
          await insertDeadLetterJob(client, {
            tenantId: TENANT_A,
            queueName: "connector_events",
            payload: { tenant: "A" },
            errorReason: "ERR_A",
            retryCount: 1,
          });
          await insertAuditLog(client, {
            tenantId: TENANT_A,
            actorType: "system",
            actorId: "system",
            action: "hardening.seed.a",
            resourceType: "tenant",
            resourceId: TENANT_A,
            correlationId: "corr_a",
          });
        },
        { enforceAppRole: true },
      );

      await withTenantTransaction(
        pool,
        TENANT_B,
        async (client) => {
          await upsertSyncCursor(client, {
            tenantId: TENANT_B,
            connectionId: connBId,
            syncType: "leads",
            cursorValue: "cursor_B_SECRET",
          });
          const dlqB = await insertDeadLetterJob(client, {
            tenantId: TENANT_B,
            queueName: "connector_events",
            payload: { tenant: "B_SECRET" },
            errorReason: "ERR_B_SECRET",
            retryCount: 1,
          });
          dlqBId = dlqB.id;
          await insertAuditLog(client, {
            tenantId: TENANT_B,
            actorType: "system",
            actorId: "system",
            action: "hardening.seed.b",
            resourceType: "tenant",
            resourceId: TENANT_B,
            correlationId: "corr_b_secret",
          });
        },
        { enforceAppRole: true },
      );
    }, 30_000);

    afterAll(async () => {
      if (server) await server.close();
      if (pool) {
        await pool.query("DELETE FROM tenants WHERE id IN ($1, $2)", [TENANT_A, TENANT_B]).catch(() => {});
        await pool
          .query("DELETE FROM sysadmin_accounts WHERE email = 'hardening-sysadmin@internal.local'")
          .catch(() => {});
        await pool.end();
      }
    });

    it("verifies 100% of business & governance tables (22/22) enforce ENABLE + FORCE ROW LEVEL SECURITY", async () => {
      const res = await pool.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
         WHERE relnamespace = 'public'::regnamespace
           AND relname = ANY($1::text[])`,
        [ALL_RLS_PROTECTED_TABLES],
      );

      expect(res.rows).toHaveLength(ALL_RLS_PROTECTED_TABLES.length);
      for (const row of res.rows) {
        expect(row.relrowsecurity, `RLS not enabled on ${row.relname}`).toBe(true);
        expect(row.relforcerowsecurity, `FORCE RLS not enabled on ${row.relname}`).toBe(true);
      }
    });

    it("blocks cross-tenant reads, mutations, and sysadmin_accounts access across all operational tables under connector_app (NOBYPASSRLS)", async () => {
      await withTenantTransaction(
        pool,
        TENANT_A,
        async (client) => {
          // 1. Check ZERO Tenant B rows leak in tenant_api_keys, connections, sync_cursors, dead_letter_jobs, audit_logs
          const tablesToScan = [
            "tenant_api_keys",
            "connections",
            "sync_cursors",
            "dead_letter_jobs",
            "audit_logs",
          ] as const;

          for (const table of tablesToScan) {
            const rows = await client.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${table}`);
            expect(rows.rows.length, `Expected Tenant A rows in ${table}`).toBeGreaterThan(0);
            for (const row of rows.rows) {
              expect(row.tenant_id, `Cross-tenant leak detected in ${table}!`).toBe(TENANT_A);
            }
          }

          // 2. Attempting to mutate Tenant B's DLQ or sync_cursor affects 0 rows
          const updDlq = await client.query(
            "UPDATE dead_letter_jobs SET status = 'discarded' WHERE id = $1",
            [dlqBId],
          );
          expect(updDlq.rowCount).toBe(0);

          const delCursor = await client.query(
            "DELETE FROM sync_cursors WHERE connection_id = $1",
            [connBId],
          );
          expect(delCursor.rowCount).toBe(0);

          // 3. Defense-in-depth on sysadmin_accounts: RLS hides all rows AND GRANT blocks UPDATE/INSERT (DEC-012)
          const sysRead = await client.query("SELECT * FROM sysadmin_accounts");
          expect(sysRead.rows).toHaveLength(0);

          await client.query("SAVEPOINT sp_sys_upd");
          await expect(
            client.query("UPDATE sysadmin_accounts SET display_name = 'Pwned'"),
          ).rejects.toThrow(/permission denied/i);
          await client.query("ROLLBACK TO SAVEPOINT sp_sys_upd");

          await client.query("SAVEPOINT sp_sys_ins");
          await expect(
            client.query(
              `INSERT INTO sysadmin_accounts (email, display_name, password_hash)
               VALUES ('injected@evil.local', 'Evil', 'x')`,
            ),
          ).rejects.toThrow(/permission denied|row-level security/i);
          await client.query("ROLLBACK TO SAVEPOINT sp_sys_ins");
        },
        { enforceAppRole: true },
      );

      // 4. Cross-tenant HTTP API probe: Tenant A trying to discard Tenant B's DLQ returns 404 (invisible!)
      const crossDiscard = await server.inject({
        method: "POST",
        url: `/v1/dlq/${dlqBId}/discard`,
        headers: { Authorization: `Bearer ${keyA.rawKey}` },
      });
      expect(crossDiscard.statusCode).toBe(404);
    });

    it("enforces per-tenant HTTP Rate Limiting so Tenant A hitting 429 NEVER impacts Tenant B", async () => {
      // Exhaust Tenant A's remaining budget (already used 2 calls in beforeAll + crossDiscard)
      let hit429 = false;
      for (let i = 0; i < 12; i++) {
        const res = await server.inject({
          method: "GET",
          url: "/v1/metrics",
          headers: { Authorization: `Bearer ${keyA.rawKey}` },
        });
        if (res.statusCode === 429) {
          hit429 = true;
          expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
          expect((res.json() as { error: { code: string } }).error.code).toBe("RATE_LIMIT_EXCEEDED");
          break;
        }
      }
      expect(hit429).toBe(true);

      // Tenant B must STILL receive 200 OK immediately!
      const tenantBRes = await server.inject({
        method: "GET",
        url: "/v1/metrics",
        headers: { Authorization: `Bearer ${keyB.rawKey}` },
      });
      expect(tenantBRes.statusCode).toBe(200);
    });
  },
);
