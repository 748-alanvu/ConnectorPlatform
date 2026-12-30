import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BINH_AN_WAREHOUSE_ID,
  BinhAnInventoryService,
  DEFAULT_ROLE_PERMISSIONS,
  redactBusinessDataFromAuditPayload,
  type ActorContext,
} from "@connector-platform/inventory";
import {
  evaluateSysAdminAccess,
  resolveSysAdminRedirectTarget,
} from "../../apps/inventory/src/lib/sysadmin-guard";
import { handleSysAdminApi } from "../../apps/inventory/src/lib/sysadmin-handler";
import {
  INVENTORY_SESSION_COOKIE,
  signInventorySession,
} from "../../apps/inventory/src/lib/auth-session";

const OWNER: ActorContext = { userId: "u-01", role: "OWNER" };
const ACCOUNTANT: ActorContext = { userId: "u-02", role: "ACCOUNTANT" };
const SALES: ActorContext = { userId: "u-05", role: "SALES" };

describe("Unit & Route Tests: Kho Xưởng Bình An Standalone /sysadmin Portal", () => {
  it("guards /sysadmin access: allows SYSADMIN or users.manage (when configured) and redirects other roles to / or /pwa", () => {
    // 1. Explicit SYSADMIN email allowed even in strict mode
    const sysAdminOk = evaluateSysAdminAccess({
      authenticated: true,
      status: "ACTIVE",
      role: "ACCOUNTANT",
      email: "sysadmin@binhan.vn",
      permissions: DEFAULT_ROLE_PERMISSIONS.ACCOUNTANT,
      oauthConfigured: true,
      strictSysAdminOnly: true,
      sysAdminEmails: ["sysadmin@binhan.vn"],
    });
    expect(sysAdminOk.allowed).toBe(true);
    expect(sysAdminOk.actorKind).toBe("SYSADMIN");

    // 2. OWNER holding users.manage allowed by default, blocked if strictSysAdminOnly=true
    const ownerDefault = evaluateSysAdminAccess({
      authenticated: true,
      status: "ACTIVE",
      role: "OWNER",
      email: "owner@binhan.vn",
      permissions: DEFAULT_ROLE_PERMISSIONS.OWNER,
      oauthConfigured: true,
      strictSysAdminOnly: false,
      sysAdminEmails: [],
    });
    expect(ownerDefault.allowed).toBe(true);
    expect(ownerDefault.actorKind).toBe("USERS_MANAGE");

    const ownerStrictBlocked = evaluateSysAdminAccess({
      authenticated: true,
      status: "ACTIVE",
      role: "OWNER",
      email: "owner@binhan.vn",
      permissions: DEFAULT_ROLE_PERMISSIONS.OWNER,
      oauthConfigured: true,
      strictSysAdminOnly: true,
      sysAdminEmails: ["root@binhan.vn"],
    });
    expect(ownerStrictBlocked.allowed).toBe(false);
    expect(ownerStrictBlocked.redirectTo).toBe("/");

    // 3. SALES & WAREHOUSE_STAFF redirected to /pwa
    const salesDenied = evaluateSysAdminAccess({
      authenticated: true,
      status: "ACTIVE",
      role: "SALES",
      email: "sale@binhan.vn",
      permissions: DEFAULT_ROLE_PERMISSIONS.SALES,
      oauthConfigured: true,
    });
    expect(salesDenied.allowed).toBe(false);
    expect(salesDenied.redirectTo).toBe("/pwa");

    const staffDenied = evaluateSysAdminAccess({
      authenticated: true,
      status: "ACTIVE",
      role: "WAREHOUSE_STAFF",
      email: "staff@binhan.vn",
      permissions: DEFAULT_ROLE_PERMISSIONS.WAREHOUSE_STAFF,
      oauthConfigured: true,
    });
    expect(staffDenied.allowed).toBe(false);
    expect(staffDenied.redirectTo).toBe("/pwa");

    // 4. Desktop ACCOUNTANT & WAREHOUSE_MANAGER redirected to /, mobile UA redirected to /pwa
    expect(resolveSysAdminRedirectTarget("ACCOUNTANT", "Mozilla/5.0 (Macintosh)")).toBe("/");
    expect(resolveSysAdminRedirectTarget("WAREHOUSE_MANAGER", "Mozilla/5.0 (Windows NT 10.0)")).toBe("/");
    expect(resolveSysAdminRedirectTarget("ACCOUNTANT", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)")).toBe("/pwa");

    // 5. PENDING_APPROVAL / SUSPENDED redirected to /pending-approval?next=/sysadmin
    const pendingDenied = evaluateSysAdminAccess({
      authenticated: true,
      status: "PENDING_APPROVAL",
      role: null,
      email: "newbie@gmail.com",
      permissions: [],
      oauthConfigured: true,
    });
    expect(pendingDenied.allowed).toBe(false);
    expect(pendingDenied.redirectTo).toBe("/pending-approval?next=/sysadmin");

    // 6. Unauthenticated when OAuth configured -> /login?next=/sysadmin
    const unauthOauth = evaluateSysAdminAccess({
      authenticated: false,
      oauthConfigured: true,
    });
    expect(unauthOauth.allowed).toBe(false);
    expect(unauthOauth.redirectTo).toBe("/login?next=/sysadmin");
  });

  it("handles PENDING_APPROVAL approval, role/warehouse assignment, lock & real-time session_version revocation via /api/sysadmin/*", async () => {
    const svc = new BinhAnInventoryService({ seed: true });

    // New Gmail user logs in -> starts as PENDING_APPROVAL with role = null
    const pending = svc.upsertOAuthPendingUser({
      auth_user_id: "550e8400-e29b-41d4-a716-446655440099",
      email: "new.staff@gmail.com",
      full_name: "Nhân Viên Mới",
    });
    expect(pending.user.status).toBe("PENDING_APPROVAL");
    expect(pending.user.role).toBeNull();

    // 1. Approve PENDING_APPROVAL via /api/sysadmin/users/:id/approve
    const approveRes = await handleSysAdminApi(
      new Request(`http://localhost/api/sysadmin/users/${pending.user.id}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-inventory-role": "SYSADMIN" },
        body: JSON.stringify({
          role: "WAREHOUSE_STAFF",
          warehouse_id: BINH_AN_WAREHOUSE_ID,
          note: "Duyệt vào kho Bình An",
        }),
      }),
      ["users", pending.user.id, "approve"],
      svc,
      { oauthConfigured: false },
    );
    expect(approveRes.status).toBe(200);
    const approvedJson = (await approveRes.json()) as { data: { status: string; role: string; default_warehouse_id: string; session_version: number } };
    expect(approvedJson.data.status).toBe("ACTIVE");
    expect(approvedJson.data.role).toBe("WAREHOUSE_STAFF");
    expect(approvedJson.data.default_warehouse_id).toBe(BINH_AN_WAREHOUSE_ID);
    const verAfterApprove = approvedJson.data.session_version;

    // 2. Reassign warehouse via PATCH /api/sysadmin/users/:id/warehouse -> bumps session_version
    const whRes = await handleSysAdminApi(
      new Request(`http://localhost/api/sysadmin/users/${pending.user.id}/warehouse`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-inventory-role": "SYSADMIN" },
        body: JSON.stringify({ warehouse_id: BINH_AN_WAREHOUSE_ID }),
      }),
      ["users", pending.user.id, "warehouse"],
      svc,
      { oauthConfigured: false },
    );
    expect(whRes.status).toBe(200);
    const whJson = (await whRes.json()) as { data: { session_version: number } };
    expect(whJson.data.session_version).toBe(verAfterApprove + 1);

    // 3. Explicit real-time session revocation -> bumps session_version immediately
    const revokeRes = await handleSysAdminApi(
      new Request(`http://localhost/api/sysadmin/users/${pending.user.id}/revoke-session`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-inventory-role": "SYSADMIN" },
        body: JSON.stringify({ reason: "Thu hồi phiên khi mất thiết bị" }),
      }),
      ["users", pending.user.id, "revoke-session"],
      svc,
      { oauthConfigured: false },
    );
    expect(revokeRes.status).toBe(200);
    const revokeJson = (await revokeRes.json()) as { data: { session_version: number } };
    expect(revokeJson.data.session_version).toBe(verAfterApprove + 2);

    // Verify stale session cookie is rejected immediately with 401 SESSION_REVOKED
    const staleCookie = signInventorySession({
      userId: pending.user.id,
      authUserId: pending.user.auth_user_id,
      email: "new.staff@gmail.com",
      fullName: "Nhân Viên Mới",
      sessionVersion: verAfterApprove, // old version!
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const staleReqRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/overview", {
        method: "GET",
        headers: { cookie: `${INVENTORY_SESSION_COOKIE}=${staleCookie}` },
      }),
      ["overview"],
      svc,
      { oauthConfigured: true },
    );
    expect(staleReqRes.status).toBe(401);
    const staleErr = (await staleReqRes.json()) as { error: { code: string } };
    expect(staleErr.error.code).toBe("SESSION_REVOKED");

    // 4. Suspend user -> status=SUSPENDED & session_version bumped again
    const lockRes = await handleSysAdminApi(
      new Request(`http://localhost/api/sysadmin/users/${pending.user.id}/status`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-inventory-role": "SYSADMIN" },
        body: JSON.stringify({ status: "SUSPENDED" }),
      }),
      ["users", pending.user.id, "status"],
      svc,
      { oauthConfigured: false },
    );
    expect(lockRes.status).toBe(200);
    const lockJson = (await lockRes.json()) as { data: { status: string; session_version: number } };
    expect(lockJson.data.status).toBe("SUSPENDED");
    expect(lockJson.data.session_version).toBe(verAfterApprove + 3);
  });

  it("reads and updates sys_config parameters with validation & writes audit log", async () => {
    const svc = new BinhAnInventoryService({ seed: true });

    // Initial sys_config contains all required operational parameters
    const getRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/config", {
        method: "GET",
        headers: { "x-inventory-role": "SYSADMIN" },
      }),
      ["config"],
      svc,
      { oauthConfigured: false },
    );
    expect(getRes.status).toBe(200);
    const initial = (await getRes.json()) as { data: Array<{ config_key: string; config_value: string }> };
    const map = new Map(initial.data.map((e) => [e.config_key, e.config_value]));
    expect(map.get("sellable_rounding_mode")).toBe("FLOOR_METER");
    expect(map.get("loss_threshold_pct")).toBe("3.00");
    expect(map.get("retroactive_edit_max_months")).toBe("1");
    expect(map.get("eod_job_window_start")).toBe("22:00");
    expect(map.get("eod_job_window_end")).toBe("23:59");
    expect(map.get("eod_job_timezone")).toBe("Asia/Ho_Chi_Minh");

    // Valid update via PATCH /api/sysadmin/config
    const patchRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/config", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-inventory-role": "SYSADMIN" },
        body: JSON.stringify({
          sellable_rounding_mode: "EXACT",
          loss_threshold_pct: 2.5,
          retroactive_edit_max_months: 1,
          eod_job_window_start: "22:15",
          eod_job_window_end: "23:45",
          eod_job_timezone: "Asia/Ho_Chi_Minh",
          eod_job_cron: "15 22 * * *",
          reason: "Cập nhật lịch job 22:15-23:45",
        }),
      }),
      ["config"],
      svc,
      { oauthConfigured: false },
    );
    expect(patchRes.status).toBe(200);
    const updatedJson = (await patchRes.json()) as {
      data: Array<{ config_key: string; config_value: string }>;
      schedule: { window_start: string; window_end: string; cron_local: string };
    };
    const updatedMap = new Map(updatedJson.data.map((e) => [e.config_key, e.config_value]));
    expect(updatedMap.get("sellable_rounding_mode")).toBe("EXACT");
    expect(updatedMap.get("loss_threshold_pct")).toBe("2.50");
    expect(updatedJson.schedule.window_start).toBe("22:15");
    expect(updatedJson.schedule.window_end).toBe("23:45");
    expect(updatedJson.schedule.cron_local).toBe("15 22 * * *");

    // Invalid time window (start >= end) must be rejected with 400
    const badRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/config", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-inventory-role": "SYSADMIN" },
        body: JSON.stringify({ eod_job_window_start: "23:59", eod_job_window_end: "22:00" }),
      }),
      ["config"],
      svc,
      { oauthConfigured: false },
    );
    expect(badRes.status).toBe(400);

    // Non-admin roles cannot update sys_config at service layer either
    expect(() => svc.updateSysConfig(ACCOUNTANT, { loss_threshold_pct: 4 })).toThrow(/FORBIDDEN|quyền/i);
    expect(() => svc.listSysConfig(SALES)).toThrow(/FORBIDDEN|quyền/i);
  });

  it("enforces strict data isolation: blocks business routes, enforces read-only audit/job logs, and redacts cost/order/stock fields", async () => {
    const svc = new BinhAnInventoryService({ seed: true });
    // Trigger an EOD job run and a retroactive/user audit event
    svc.runEodWacAndSnapshotJob(OWNER, { target_date: "2026-12-29" });
    svc.updateSysConfig(OWNER, { loss_threshold_pct: 3.0, reason: "Xác nhận ngưỡng hao hụt 3%" });

    // 1. Unauthorized roles calling /api/sysadmin/* get 403 + redirect_to
    const salesRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/overview", {
        method: "GET",
        headers: { "x-inventory-role": "SALES" },
      }),
      ["overview"],
      svc,
      { oauthConfigured: false },
    );
    expect(salesRes.status).toBe(403);
    const salesErr = (await salesRes.json()) as { error: { redirect_to: string } };
    expect(salesErr.error.redirect_to).toBe("/pwa");

    const accRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/overview", {
        method: "GET",
        headers: { "x-inventory-role": "ACCOUNTANT" },
      }),
      ["overview"],
      svc,
      { oauthConfigured: false },
    );
    expect(accRes.status).toBe(403);
    const accErr = (await accRes.json()) as { error: { redirect_to: string } };
    expect(accErr.error.redirect_to).toBe("/");

    // 2. Business endpoints (products, orders, nxt, inbound, outbound, snapshots, disposals) are strictly blocked (404)
    for (const blocked of ["products", "orders", "nxt", "inbound", "outbound", "snapshots", "disposals"]) {
      const res = await handleSysAdminApi(
        new Request(`http://localhost/api/sysadmin/${blocked}`, {
          method: "GET",
          headers: { "x-inventory-role": "SYSADMIN" },
        }),
        [blocked],
        svc,
        { oauthConfigured: false },
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("DATA_ISOLATION_VIOLATION");
    }

    // 3. audit-logs and job-runs are strictly read-only (POST/PATCH/DELETE -> 405)
    for (const ro of ["audit-logs", "job-runs"]) {
      for (const method of ["POST", "PATCH", "DELETE"] as const) {
        const res = await handleSysAdminApi(
          new Request(`http://localhost/api/sysadmin/${ro}`, {
            method,
            headers: { "x-inventory-role": "SYSADMIN", "content-type": "application/json" },
            body: method === "DELETE" ? undefined : JSON.stringify({}),
          }),
          [ro],
          svc,
          { oauthConfigured: false },
        );
        expect(res.status).toBe(405);
      }
    }

    // 4. GET /api/sysadmin/overview, /audit-logs, /job-runs succeed & leak ZERO cost/order/stock fields
    const [ovRes, logsRes, jobsRes] = await Promise.all([
      handleSysAdminApi(
        new Request("http://localhost/api/sysadmin/overview", { headers: { "x-inventory-role": "SYSADMIN" } }),
        ["overview"],
        svc,
        { oauthConfigured: false },
      ),
      handleSysAdminApi(
        new Request("http://localhost/api/sysadmin/audit-logs", { headers: { "x-inventory-role": "SYSADMIN" } }),
        ["audit-logs"],
        svc,
        { oauthConfigured: false },
      ),
      handleSysAdminApi(
        new Request("http://localhost/api/sysadmin/job-runs", { headers: { "x-inventory-role": "SYSADMIN" } }),
        ["job-runs"],
        svc,
        { oauthConfigured: false },
      ),
    ]);
    expect(ovRes.status).toBe(200);
    expect(logsRes.status).toBe(200);
    expect(jobsRes.status).toBe(200);

    const ovText = await ovRes.text();
    expect(ovText).not.toContain("avg_cost_price");
    expect(ovText).not.toContain("unit_cost");
    expect(ovText).not.toContain("on_hand_qty");
    expect(ovText).not.toContain("total_amount");

    const logsJson = (await logsRes.json()) as { data: Array<{ action_type: string }>; read_only: boolean };
    expect(logsJson.read_only).toBe(true);
    expect(logsJson.data.some((l) => l.action_type === "UPDATE_SYS_CONFIG")).toBe(true);

    const jobsJson = (await jobsRes.json()) as { data: Array<{ job_name: string; status: string }>; read_only: boolean };
    expect(jobsJson.read_only).toBe(true);
    expect(jobsJson.data.length).toBeGreaterThanOrEqual(1);
    expect(jobsJson.data[0]?.status).toBe("COMPLETED");

    // 5. Audit payload redactor masks financial/cost/stock fields recursively
    const redacted = redactBusinessDataFromAuditPayload({
      status: "APPROVED",
      unit_cost: 95000,
      nested: { closing_value: 4500000, total_amount: 1200000, on_hand_qty: 50, note: "ok" },
    });
    expect(redacted).toEqual({
      status: "APPROVED",
      unit_cost: "[REDACTED_BUSINESS_DATA]",
      nested: {
        closing_value: "[REDACTED_BUSINESS_DATA]",
        total_amount: "[REDACTED_BUSINESS_DATA]",
        on_hand_qty: "[REDACTED_BUSINESS_DATA]",
        note: "ok",
      },
    });
  });

  it("keeps /sysadmin UI strictly decoupled from business endpoints and keeps / and /pwa free of /sysadmin links", () => {
    const sysAdminUi = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/SysAdminPortal.tsx"),
      "utf8",
    );
    const webAdminUi = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/WebAdminApp.tsx"),
      "utf8",
    );
    const pwaUi = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/PwaMobileApp.tsx"),
      "utf8",
    );

    // SysAdminPortal must ONLY call /api/sysadmin/* (and /api/auth/logout), never business /api/inventory/*
    expect(sysAdminUi).toContain("/api/sysadmin/");
    expect(sysAdminUi).not.toContain("/api/inventory/");
    expect(sysAdminUi).not.toContain("avg_cost_price");
    expect(sysAdminUi).not.toContain("on_hand_qty");
    expect(sysAdminUi).not.toContain("total_amount");

    // Business Web Admin (/) and PWA (/pwa) stay cleanly isolated without links to /sysadmin
    expect(webAdminUi.toLowerCase()).not.toContain("/sysadmin");
    expect(pwaUi.toLowerCase()).not.toContain("/sysadmin");
  });
});
