import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BINH_AN_WAREHOUSE_ID,
  BinhAnInventoryService,
  DEFAULT_ROLE_PERMISSIONS,
  DEFAULT_SYSADMIN_PASSWORD_HASH,
  redactBusinessDataFromAuditPayload,
  verifySysAdminPassword,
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
import { SYSADMIN_SESSION_COOKIE } from "../../apps/inventory/src/lib/sysadmin-session";
import {
  auditSysAdminBusinessRequest,
  handleAuthMeRequest,
  resolveBusinessActor,
} from "../../apps/inventory/src/lib/business-session";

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

  it("grants sysadmin full business read/write/confirm/job permissions with mandatory full audit logging (actor_type=SYSADMIN, IP, UTC+7, old/new values) while keeping audit-logs immutable", async () => {
    const svc = new BinhAnInventoryService({ seed: true });
    svc.updateSysConfig(OWNER, { loss_threshold_pct: 3.0, reason: "Xác nhận ngưỡng hao hụt 3%" });

    // 1. Unauthorized business roles calling /api/sysadmin/* still get 403 + redirect_to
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

    // 2. Authenticate via standalone sysadmin login (scrypt + HttpOnly cookie)
    const loginRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.42" },
        body: JSON.stringify({ username: "sysadmin", password: "abcd@1234" }),
      }),
      ["auth", "login"],
      svc,
    );
    expect(loginRes.status).toBe(200);
    const cookiePair = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const sysHeaders = {
      cookie: cookiePair,
      "x-forwarded-for": "203.0.113.42",
      "content-type": "application/json",
    };

    // Verify sysadmin account stays hidden from normal business staff list
    const staffRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/users", { headers: sysHeaders }),
      ["users"],
      svc,
    );
    expect(staffRes.status).toBe(200);
    const staffJson = (await staffRes.json()) as { data: { users: Array<{ account_identifier: string; email: string | null }> } };
    expect(staffJson.data.users.some((u) => u.account_identifier.toLowerCase() === "sysadmin")).toBe(false);

    // 3. Full READ across all business views (including cost/NXT/orders/disposals/snapshots)
    const [nxtRes, prodRes, ordRes, inbRes, outRes, dispRes, snapRes] = await Promise.all([
      handleSysAdminApi(new Request("http://localhost/api/sysadmin/support/nxt", { headers: sysHeaders }), ["support", "nxt"], svc),
      handleSysAdminApi(new Request("http://localhost/api/sysadmin/support/products", { headers: sysHeaders }), ["support", "products"], svc),
      handleSysAdminApi(new Request("http://localhost/api/sysadmin/support/orders", { headers: sysHeaders }), ["support", "orders"], svc),
      handleSysAdminApi(new Request("http://localhost/api/sysadmin/support/inbound", { headers: sysHeaders }), ["support", "inbound"], svc),
      handleSysAdminApi(new Request("http://localhost/api/sysadmin/support/outbound", { headers: sysHeaders }), ["support", "outbound"], svc),
      handleSysAdminApi(new Request("http://localhost/api/sysadmin/support/disposal-holds", { headers: sysHeaders }), ["support", "disposal-holds"], svc),
      handleSysAdminApi(new Request("http://localhost/api/sysadmin/support/snapshots", { headers: sysHeaders }), ["support", "snapshots"], svc),
    ]);
    expect(nxtRes.status).toBe(200);
    expect(prodRes.status).toBe(200);
    expect(ordRes.status).toBe(200);
    expect(inbRes.status).toBe(200);
    expect(outRes.status).toBe(200);
    expect(dispRes.status).toBe(200);
    expect(snapRes.status).toBe(200);

    const nxtJson = (await nxtRes.json()) as { data: Array<{ unit_cost?: number }> };
    expect(typeof nxtJson.data[0]?.unit_cost).toBe("number");

    // 4. Full WRITE / CONFIRM / JOB operations succeed (200/201) — NO 403 SYSADMIN_READ_ONLY!
    const createProdRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/products", {
        method: "POST",
        headers: sysHeaders,
        body: JSON.stringify({
          sku_code: "BA-SYS-01",
          width_cm: 280,
          name: "Vải test tạo bởi SysAdmin",
          default_cost: 90000,
          sale_price: 135000,
          on_hand_qty: 0,
        }),
      }),
      ["products"],
      svc,
    );
    expect(createProdRes.status).toBe(201);
    const createdProd = ((await createProdRes.json()) as { data: { id: string; sku_code: string } }).data;

    const patchProdRes = await handleSysAdminApi(
      new Request(`http://localhost/api/sysadmin/products/${createdProd.id}`, {
        method: "PATCH",
        headers: sysHeaders,
        body: JSON.stringify({ name: "Vải test cập nhật bởi SysAdmin", sale_price: 140000 }),
      }),
      ["products", createdProd.id],
      svc,
    );
    expect(patchProdRes.status).toBe(200);

    const createInbRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/inbound", {
        method: "POST",
        headers: sysHeaders,
        body: JSON.stringify({
          supplier_code: "NCC-01",
          items: [{ product_id: createdProd.id, qty: 40, unit_cost: 92000 }],
        }),
      }),
      ["inbound"],
      svc,
    );
    expect(createInbRes.status).toBe(201);
    const createdInb = ((await createInbRes.json()) as { data: { id: string } }).data;

    const confirmInbRes = await handleSysAdminApi(
      new Request(`http://localhost/api/sysadmin/inbound/${createdInb.id}/confirm`, {
        method: "POST",
        headers: sysHeaders,
        body: JSON.stringify({}),
      }),
      ["inbound", createdInb.id, "confirm"],
      svc,
    );
    expect(confirmInbRes.status).toBe(200);

    const createOrdRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/orders", {
        method: "POST",
        headers: sysHeaders,
        body: JSON.stringify({
          customer_name: "Khách SysAdmin Test",
          customer_phone: "0909123456",
          items: [{ product_id: createdProd.id, qty: 10, unit_price: 140000 }],
        }),
      }),
      ["orders"],
      svc,
    );
    expect(createOrdRes.status).toBe(201);

    const createOutRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/outbound", {
        method: "POST",
        headers: sysHeaders,
        body: JSON.stringify({
          receiver_name: "Khách SysAdmin Test",
          items: [{ product_id: createdProd.id, qty: 10 }],
        }),
      }),
      ["outbound"],
      svc,
    );
    expect(createOutRes.status).toBe(201);
    const createdOut = ((await createOutRes.json()) as { data: { id: string } }).data;

    const confirmOutRes = await handleSysAdminApi(
      new Request(`http://localhost/api/sysadmin/outbound/${createdOut.id}/confirm`, {
        method: "POST",
        headers: sysHeaders,
        body: JSON.stringify({}),
      }),
      ["outbound", createdOut.id, "confirm"],
      svc,
    );
    expect(confirmOutRes.status).toBe(200);

    const runEodRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/jobs/eod-recalc", {
        method: "POST",
        headers: sysHeaders,
        body: JSON.stringify({ target_date: "2026-12-29" }),
      }),
      ["jobs", "eod-recalc"],
      svc,
    );
    expect(runEodRes.status).toBe(200);

    // 5. audit-logs and job-runs history remain immutable (POST/PATCH/DELETE -> 405)
    for (const ro of ["audit-logs", "job-runs"]) {
      for (const method of ["POST", "PATCH", "DELETE"] as const) {
        const res = await handleSysAdminApi(
          new Request(`http://localhost/api/sysadmin/${ro}`, {
            method,
            headers: sysHeaders,
            body: method === "DELETE" ? undefined : JSON.stringify({}),
          }),
          [ro],
          svc,
        );
        expect(res.status).toBe(405);
      }
    }

    // 6. Verify EVERY read, write, confirm, and job run by sysadmin is recorded in inventory_audit_logs with actor_type='SYSADMIN', IP, UTC+7 & old/new values
    const logsRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/audit-logs?actor_type=SYSADMIN&limit=200", {
        headers: sysHeaders,
      }),
      ["audit-logs"],
      svc,
    );
    expect(logsRes.status).toBe(200);
    const logsJson = (await logsRes.json()) as {
      data: Array<{
        actor_type: string;
        action_type: string;
        ip_address: string | null;
        occurred_at_vn: string;
        old_values: Record<string, unknown> | null;
        new_values: Record<string, unknown> | null;
      }>;
      read_only: boolean;
    };
    expect(logsJson.read_only).toBe(true);
    const actions = new Set(logsJson.data.map((l) => l.action_type));
    expect(actions.has("SYSADMIN_LOGIN")).toBe(true);
    expect(actions.has("SYSADMIN_VIEW_NXT_COST")).toBe(true);
    expect(actions.has("SYSADMIN_VIEW_PRODUCTS_COST")).toBe(true);
    expect(actions.has("SYSADMIN_VIEW_ORDERS")).toBe(true);
    expect(actions.has("SYSADMIN_CREATE_PRODUCT")).toBe(true);
    expect(actions.has("SYSADMIN_UPDATE_PRODUCT")).toBe(true);
    expect(actions.has("SYSADMIN_CREATE_INBOUND")).toBe(true);
    expect(actions.has("SYSADMIN_CONFIRM_INBOUND")).toBe(true);
    expect(actions.has("SYSADMIN_CREATE_ORDER")).toBe(true);
    expect(actions.has("SYSADMIN_CREATE_OUTBOUND")).toBe(true);
    expect(actions.has("SYSADMIN_CONFIRM_OUTBOUND")).toBe(true);
    expect(actions.has("SYSADMIN_RUN_EOD_JOB")).toBe(true);

    const updateProdLog = logsJson.data.find((l) => l.action_type === "SYSADMIN_UPDATE_PRODUCT")!;
    expect(updateProdLog.actor_type).toBe("SYSADMIN");
    expect(updateProdLog.ip_address).toBe("203.0.113.42");
    expect(updateProdLog.occurred_at_vn).toMatch(/\+07:00$/);
    expect(updateProdLog.old_values).toMatchObject({ sale_price: 135000 });
    expect(updateProdLog.new_values).toMatchObject({ sale_price: 140000 });

    // 7. Redaction utility continues to work when invoked directly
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

  it("supports default ADMIN system role and full Custom Role lifecycle (create -> assign perms -> assign user -> edit bumps session_version -> delete guard)", async () => {
    const svc = new BinhAnInventoryService({ seed: true });
    const sysHeaders = {
      "content-type": "application/json",
      "x-inventory-role": "SYSADMIN",
      "x-forwarded-for": "198.51.100.77",
    };

    // 1. Default ADMIN role is seeded alongside the 5 core roles (6 system roles total, all 26 perms)
    const metaRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/roles", { headers: sysHeaders }),
      ["roles"],
      svc,
      { oauthConfigured: false },
    );
    expect(metaRes.status).toBe(200);
    const metaJson = (await metaRes.json()) as {
      data: {
        roles: Array<{ key: string; isSystem: boolean }>;
        role_permissions: Record<string, string[]>;
      };
    };
    const adminRole = metaJson.data.roles.find((r) => r.key === "ADMIN");
    expect(adminRole).toBeDefined();
    expect(adminRole?.isSystem).toBe(true);
    expect(metaJson.data.role_permissions.ADMIN?.length).toBe(26);

    // 2. SysAdmin creates a custom role KHO_CAT_VAI with specific atomic permissions
    const createRoleRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/roles", {
        method: "POST",
        headers: sysHeaders,
        body: JSON.stringify({
          role_code: "KHO_CAT_VAI",
          display_name_vi: "Tổ trưởng cắt vải",
          description: "Xem tồn kho số lượng & tạo phiếu xuất cắt vải",
          permissions: ["products.view", "nxt.view_qty", "outbound.view", "outbound.create"],
        }),
      }),
      ["roles"],
      svc,
      { oauthConfigured: false },
    );
    expect(createRoleRes.status).toBe(201);
    const createdRole = (await createRoleRes.json()) as { data: { key: string; isSystem: boolean; permissions: string[] } };
    expect(createdRole.data.key).toBe("KHO_CAT_VAI");
    expect(createdRole.data.isSystem).toBe(false);
    expect(createdRole.data.permissions).toEqual(["products.view", "nxt.view_qty", "outbound.view", "outbound.create"]);

    // 3. Assign custom role to staff user u-05 -> permissions immediately take effect!
    const assignRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/users/u-05/role", {
        method: "PATCH",
        headers: sysHeaders,
        body: JSON.stringify({ role: "KHO_CAT_VAI" }),
      }),
      ["users", "u-05", "role"],
      svc,
      { oauthConfigured: false },
    );
    expect(assignRes.status).toBe(200);
    const assignedUser = (await assignRes.json()) as { data: { role: string; session_version: number } };
    expect(assignedUser.data.role).toBe("KHO_CAT_VAI");
    const verBeforeToggle = assignedUser.data.session_version;

    const customActor: ActorContext = {
      userId: "u-05",
      role: "KHO_CAT_VAI",
      sessionVersion: verBeforeToggle,
    };
    // User with KHO_CAT_VAI can view NXT quantities (cost masked) and cannot confirm outbound yet
    const nxtRows = svc.getNxtReport(customActor);
    expect(nxtRows.length).toBeGreaterThan(0);
    expect("unit_cost" in nxtRows[0]!).toBe(false);
    const slip = svc.createOutboundSlip(customActor, {
      receiver_name: "Khách cắt vải",
      items: [{ product_id: "prod-ba01-1-280", qty: 5 }],
    });
    await expect(svc.confirmOutboundSlip(slip.id, customActor)).rejects.toMatchObject({ code: "FORBIDDEN_CONFIRM" });

    // 4. SysAdmin grants outbound.confirm to KHO_CAT_VAI -> bumps user's session_version & logs audit!
    const toggleRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/roles/KHO_CAT_VAI/permissions", {
        method: "PATCH",
        headers: sysHeaders,
        body: JSON.stringify({ permission_code: "outbound.confirm", granted: true }),
      }),
      ["roles", "KHO_CAT_VAI", "permissions"],
      svc,
      { oauthConfigured: false },
    );
    expect(toggleRes.status).toBe(200);

    const refreshedProfile = svc.getUserSessionProfile("u-05")!;
    expect(refreshedProfile.session_version).toBe(verBeforeToggle + 1);
    const refreshedActor: ActorContext = {
      userId: "u-05",
      role: "KHO_CAT_VAI",
      sessionVersion: refreshedProfile.session_version,
    };
    // With refreshed session, user now CAN confirm outbound!
    const confirmed = await svc.confirmOutboundSlip(slip.id, refreshedActor);
    expect(confirmed.document.doc_status).toBe("CONFIRMED");

    // 5. System roles (ADMIN, OWNER, ...) CANNOT be deleted (400 CANNOT_DELETE_SYSTEM_ROLE)
    const delSysRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/roles/ADMIN", {
        method: "DELETE",
        headers: sysHeaders,
      }),
      ["roles", "ADMIN"],
      svc,
      { oauthConfigured: false },
    );
    expect(delSysRes.status).toBe(400);
    expect(((await delSysRes.json()) as { error: { code: string } }).error.code).toBe("CANNOT_DELETE_SYSTEM_ROLE");

    // 6. Custom role in use by u-05 CANNOT be deleted (409 ROLE_IN_USE)
    const delInUseRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/roles/KHO_CAT_VAI", {
        method: "DELETE",
        headers: sysHeaders,
      }),
      ["roles", "KHO_CAT_VAI"],
      svc,
      { oauthConfigured: false },
    );
    expect(delInUseRes.status).toBe(409);
    expect(((await delInUseRes.json()) as { error: { code: string } }).error.code).toBe("ROLE_IN_USE");

    // 7. After reassigning u-05 back to SALES, unused custom role KHO_CAT_VAI CAN be deleted
    await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/users/u-05/role", {
        method: "PATCH",
        headers: sysHeaders,
        body: JSON.stringify({ role: "SALES" }),
      }),
      ["users", "u-05", "role"],
      svc,
      { oauthConfigured: false },
    );
    const delOkRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/roles/KHO_CAT_VAI", {
        method: "DELETE",
        headers: sysHeaders,
      }),
      ["roles", "KHO_CAT_VAI"],
      svc,
      { oauthConfigured: false },
    );
    expect(delOkRes.status).toBe(200);

    // 8. Verify ROLE_CREATED, ROLE_PERMISSION_TOGGLED, ROLE_DELETED all logged with actor_type='SYSADMIN'
    const logs = svc.listAuditLogs(OWNER, { actor_type: "SYSADMIN" });
    const roleActions = new Set(logs.map((l) => l.action_type));
    expect(roleActions.has("ROLE_CREATED")).toBe(true);
    expect(roleActions.has("ROLE_PERMISSION_TOGGLED")).toBe(true);
    expect(roleActions.has("ROLE_DELETED")).toBe(true);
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

    // SysAdminPortal only hosts dedicated governance sections (no duplicated business menus) + quick links to / and /pwa
    expect(sysAdminUi).toContain("/api/sysadmin/");
    expect(sysAdminUi).not.toContain("/api/inventory/");
    expect(sysAdminUi).not.toContain("support/nxt");
    expect(sysAdminUi).not.toContain("Hỗ trợ kỹ thuật");
    expect(sysAdminUi).not.toContain("Nghiệp vụ kho");
    expect(sysAdminUi).not.toContain("SYSADMIN_READ_ONLY");
    expect(sysAdminUi).toContain('href="/"');
    expect(sysAdminUi).toContain('href="/pwa"');

    // Business Web Admin (/) and PWA (/pwa) stay cleanly isolated without links to /sysadmin
    expect(webAdminUi.toLowerCase()).not.toContain("/sysadmin");
    expect(pwaUi.toLowerCase()).not.toContain("/sysadmin");

    // /sysadmin page uses standalone SysAdminLoginForm (NO Google OAuth redirect to /login)
    const sysAdminPage = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/app/sysadmin/page.tsx"),
      "utf8",
    );
    const sysAdminLoginUi = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/SysAdminLoginForm.tsx"),
      "utf8",
    );
    expect(sysAdminPage).toContain("SysAdminLoginForm");
    expect(sysAdminPage).not.toContain('"/login');
    expect(sysAdminLoginUi).toContain("/api/sysadmin/auth/login");
    expect(sysAdminLoginUi).not.toContain("/auth/v1/authorize");
    expect(sysAdminLoginUi).not.toContain("/api/auth/oauth-sync");
    expect(sysAdminLoginUi).not.toContain('href="/login"');

    // Default password hash stored as salted scrypt (NEVER plaintext abcd@1234 in migration or seed)
    const mig0014 = readFileSync(
      path.resolve(__dirname, "../../infrastructure/migrations/0014_inventory_sysadmin_auth.up.sql"),
      "utf8",
    );
    const authModule = readFileSync(
      path.resolve(__dirname, "../../packages/inventory/src/sysadmin-auth.ts"),
      "utf8",
    );
    expect(mig0014).toContain("scrypt$");
    expect(mig0014).not.toContain("abcd@1234");
    expect(authModule).toContain("scrypt$");
    expect(authModule).not.toContain("abcd@1234");
    expect(verifySysAdminPassword("abcd@1234", DEFAULT_SYSADMIN_PASSWORD_HASH)).toBe(true);
    expect(verifySysAdminPassword("wrong-pass", DEFAULT_SYSADMIN_PASSWORD_HASH)).toBe(false);
  });

  it("enforces standalone SysAdmin username/password login (sysadmin / abcd@1234), blocks wrong password, and invalidates old password & old cookie after password change", async () => {
    const svc = new BinhAnInventoryService({ seed: true });

    // 1. Unauthenticated /api/sysadmin/overview returns 401 requiring standalone SysAdmin login (no Google OAuth redirect)
    const unauthRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/overview", { method: "GET" }),
      ["overview"],
      svc,
      { oauthConfigured: true },
    );
    expect(unauthRes.status).toBe(401);
    const unauthJson = (await unauthRes.json()) as {
      error: { code: string; require_sysadmin_login?: boolean; redirect_to?: string };
    };
    expect(unauthJson.error.code).toBe("SYSADMIN_AUTH_REQUIRED");
    expect(unauthJson.error.require_sysadmin_login).toBe(true);
    expect(unauthJson.error.redirect_to).toBeUndefined();

    // 2. Wrong password is blocked with 401 and sets NO session cookie
    const wrongPassRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "sysadmin", password: "wrong-password" }),
      }),
      ["auth", "login"],
      svc,
    );
    expect(wrongPassRes.status).toBe(401);
    expect(wrongPassRes.headers.get("set-cookie")).toBeNull();

    // 3. Correct default credentials (sysadmin / abcd@1234) succeed & issue HttpOnly cookie
    const loginRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "sysadmin", password: "abcd@1234" }),
      }),
      ["auth", "login"],
      svc,
    );
    expect(loginRes.status).toBe(200);
    const setCookieV1 = loginRes.headers.get("set-cookie") ?? "";
    expect(setCookieV1).toContain(`${SYSADMIN_SESSION_COOKIE}=`);
    expect(setCookieV1).toContain("HttpOnly");
    const cookieV1Pair = setCookieV1.split(";")[0]!;

    const loginJson = (await loginRes.json()) as {
      data: {
        authenticated: boolean;
        account: { username: string; must_change_password: boolean; session_version: number; password_hash?: string };
      };
    };
    expect(loginJson.data.authenticated).toBe(true);
    expect(loginJson.data.account.username).toBe("sysadmin");
    expect(loginJson.data.account.must_change_password).toBe(true);
    expect(loginJson.data.account.session_version).toBe(1);
    expect(loginJson.data.account.password_hash).toBeUndefined();

    // 4. Valid SysAdmin cookie accesses /api/sysadmin/overview (and still blocks business data!)
    const ovRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/overview", {
        method: "GET",
        headers: { cookie: cookieV1Pair },
      }),
      ["overview"],
      svc,
      { oauthConfigured: true },
    );
    expect(ovRes.status).toBe(200);
    const ovJson = (await ovRes.json()) as {
      data: { actor: { kind: string; username: string; must_change_password: boolean } };
    };
    expect(ovJson.data.actor.kind).toBe("SYSADMIN");
    expect(ovJson.data.actor.username).toBe("sysadmin");
    expect(ovJson.data.actor.must_change_password).toBe(true);

    // 5. Change password rejects wrong current_password
    const badChangeRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/auth/change-password", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieV1Pair },
        body: JSON.stringify({
          current_password: "wrong@current",
          new_password: "BinhAn@2026#Secure",
          confirm_password: "BinhAn@2026#Secure",
        }),
      }),
      ["auth", "change-password"],
      svc,
    );
    expect(badChangeRes.status).toBe(400);

    // 6. Change password succeeds -> must_change_password = false, session_version = 2, writes audit log, refreshes cookie
    const changeRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/auth/change-password", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieV1Pair },
        body: JSON.stringify({
          current_password: "abcd@1234",
          new_password: "BinhAn@2026#Secure",
          confirm_password: "BinhAn@2026#Secure",
        }),
      }),
      ["auth", "change-password"],
      svc,
    );
    expect(changeRes.status).toBe(200);
    const setCookieV2 = changeRes.headers.get("set-cookie") ?? "";
    expect(setCookieV2).toContain(`${SYSADMIN_SESSION_COOKIE}=`);
    const cookieV2Pair = setCookieV2.split(";")[0]!;

    const changeJson = (await changeRes.json()) as {
      data: { changed: boolean; account: { must_change_password: boolean; session_version: number } };
    };
    expect(changeJson.data.changed).toBe(true);
    expect(changeJson.data.account.must_change_password).toBe(false);
    expect(changeJson.data.account.session_version).toBe(2);

    // 7. Old v1 cookie is IMMEDIATELY revoked (401 SESSION_REVOKED), while refreshed v2 cookie works!
    const oldCookieRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/overview", {
        method: "GET",
        headers: { cookie: cookieV1Pair },
      }),
      ["overview"],
      svc,
    );
    expect(oldCookieRes.status).toBe(401);
    const oldCookieErr = (await oldCookieRes.json()) as { error: { code: string } };
    expect(oldCookieErr.error.code).toBe("SESSION_REVOKED");

    const newCookieLogsRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/audit-logs", {
        method: "GET",
        headers: { cookie: cookieV2Pair },
      }),
      ["audit-logs"],
      svc,
    );
    expect(newCookieLogsRes.status).toBe(200);
    const auditText = await newCookieLogsRes.text();
    expect(auditText).toContain("SYSADMIN_PASSWORD_CHANGED");
    expect(auditText).not.toContain("abcd@1234");
    expect(auditText).not.toContain("BinhAn@2026#Secure");

    // 8. Old default password (abcd@1234) can NO LONGER log in; new password succeeds
    const oldPwLoginRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "sysadmin", password: "abcd@1234" }),
      }),
      ["auth", "login"],
      svc,
    );
    expect(oldPwLoginRes.status).toBe(401);

    const newPwLoginRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "sysadmin", password: "BinhAn@2026#Secure" }),
      }),
      ["auth", "login"],
      svc,
    );
    expect(newPwLoginRes.status).toBe(200);
    const newPwJson = (await newPwLoginRes.json()) as {
      data: { account: { must_change_password: boolean; session_version: number } };
    };
    expect(newPwJson.data.account.must_change_password).toBe(false);
    expect(newPwJson.data.account.session_version).toBe(2);

    // 9. Logout clears the HttpOnly cookie (Max-Age=0)
    const logoutRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/auth/logout", {
        method: "POST",
        headers: { cookie: cookieV2Pair },
      }),
      ["auth", "logout"],
      svc,
    );
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("recognizes binh_an_sysadmin_session on shared business UI (/ and /pwa via /api/auth/me) and /api/inventory/* with full 26 ADMIN permissions + full audit logging", async () => {
    const svc = new BinhAnInventoryService({ seed: true });

    // 1. Login on /sysadmin -> obtain binh_an_sysadmin_session HttpOnly cookie
    const loginRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.88" },
        body: JSON.stringify({ username: "sysadmin", password: "abcd@1234" }),
      }),
      ["auth", "login"],
      svc,
    );
    expect(loginRes.status).toBe(200);
    const cookieV1 = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    // 2. Visiting / or /pwa calls GET /api/auth/me -> recognizes sysadmin session as ACTIVE ADMIN
    const meRes = await handleAuthMeRequest(
      new Request("http://localhost/api/auth/me", {
        method: "GET",
        headers: { cookie: cookieV1 },
      }),
      svc,
      { oauthConfigured: true },
    );
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as {
      data: {
        authenticated: boolean;
        auth_kind: string;
        user: { id: string; role: string; status: string; account_identifier: string };
      };
    };
    expect(meJson.data.authenticated).toBe(true);
    expect(meJson.data.auth_kind).toBe("SYSADMIN");
    expect(meJson.data.user.role).toBe("ADMIN");
    expect(meJson.data.user.status).toBe("ACTIVE");
    expect(meJson.data.user.account_identifier).toBe("sysadmin");

    // 3. Business /api/inventory/* resolves actor with role=ADMIN (all 26 atomic permissions) + isSysAdmin=true
    const bizReq = new Request("http://localhost/api/inventory/nxt", {
      method: "GET",
      headers: { cookie: cookieV1, "x-forwarded-for": "198.51.100.88" },
    });
    const actor = await resolveBusinessActor(bizReq, svc);
    expect(actor.role).toBe("ADMIN");
    expect(actor.isSysAdmin).toBe(true);
    expect(actor.ipAddress).toBe("198.51.100.88");

    const perms = svc.getActorPermissions(actor);
    expect(perms.size).toBe(26);
    expect(perms.has("nxt.view_cost")).toBe(true);
    expect(perms.has("inbound.confirm")).toBe(true);
    expect(perms.has("outbound.confirm")).toBe(true);
    expect(perms.has("orders.refund")).toBe(true);

    // 4. Perform business read & write through shared inventory APIs -> succeeds + writes audit log
    const nxtRows = svc.getNxtReport(actor);
    expect(nxtRows.length).toBeGreaterThan(0);
    expect("unit_cost" in nxtRows[0]!).toBe(true);
    await auditSysAdminBusinessRequest(actor, svc, "GET", ["nxt"]);

    const prod = svc.createProduct(actor, {
      sku_code: "BA-SHARED-UI-01",
      width_cm: 320,
      name: "Vải tạo qua Web Admin bởi SysAdmin",
      default_cost: 98000,
      sale_price: 145000,
      on_hand_qty: 20,
    });
    await auditSysAdminBusinessRequest(actor, svc, "POST", ["products"], {
      new_values: { id: prod.id, sku_code: prod.sku_code },
    });

    const sysLogs = svc.listAuditLogs(OWNER, { actor_type: "SYSADMIN" });
    const actionSet = new Set(sysLogs.map((l) => l.action_type));
    expect(actionSet.has("SYSADMIN_VIEW_NXT")).toBe(true);
    expect(actionSet.has("SYSADMIN_POST_PRODUCTS")).toBe(true);
    const postProdLog = sysLogs.find((l) => l.action_type === "SYSADMIN_POST_PRODUCTS")!;
    expect(postProdLog.ip_address).toBe("198.51.100.88");
    expect(postProdLog.occurred_at_vn).toMatch(/\+07:00$/);

    // 5. After password change, stale v1 cookie is immediately rejected on BOTH /api/auth/me AND /api/inventory/*
    svc.changeSysAdminPassword("00000000-0000-0000-0000-000000000901", {
      current_password: "abcd@1234",
      new_password: "NewStrong@2026!",
      confirm_password: "NewStrong@2026!",
    });

    const staleMeRes = await handleAuthMeRequest(
      new Request("http://localhost/api/auth/me", { headers: { cookie: cookieV1 } }),
      svc,
      { oauthConfigured: true },
    );
    const staleMeJson = (await staleMeRes.json()) as {
      data: { authenticated: boolean; session_revoked: boolean };
    };
    expect(staleMeJson.data.authenticated).toBe(false);
    expect(staleMeJson.data.session_revoked).toBe(true);

    await expect(
      resolveBusinessActor(
        new Request("http://localhost/api/inventory/products", { headers: { cookie: cookieV1 } }),
        svc,
      ),
    ).rejects.toMatchObject({ code: "SESSION_REVOKED", statusCode: 401 });
  });
});
