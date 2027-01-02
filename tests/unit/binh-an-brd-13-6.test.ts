import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BinhAnInventoryService,
  DEFAULT_ROLE_PERMISSIONS,
  evaluateVisibleMenus,
  isMenuAccessible,
  type ActorContext,
} from "@connector-platform/inventory";
import { handleSysAdminApi } from "../../apps/inventory/src/lib/sysadmin-handler";

const OWNER: ActorContext = { userId: "u-01", role: "OWNER" };
const ACCOUNTANT: ActorContext = { userId: "u-02", role: "ACCOUNTANT" };
const MANAGER: ActorContext = { userId: "u-03", role: "WAREHOUSE_MANAGER" };
const STAFF: ActorContext = { userId: "u-04", role: "WAREHOUSE_STAFF" };
const SALES: ActorContext = { userId: "u-05", role: "SALES" };

describe("BRD Section 13.6 — FR-ORD-AUDIT, FR-PWA-INSTALL, FR-NOTI & /sysadmin Save", () => {
  it("1. FR-ORD-AUDIT: persists created_by & confirmed_by across order create, clone, confirm (idempotent), and linked outbound/inbound slips", async () => {
    const svc = new BinhAnInventoryService();

    // Create order as SALES (u-05)
    const created = svc.createOrderSnapshot(SALES, {
      customer_name: "Khách Audit Test",
      customer_phone: "0909 123 456",
      items: [{ product_id: "prod-ba01-1-280", qty: 10, unit_price: 115000 }],
    });
    expect(created.created_by).toBe("u-05");
    expect(created.created_by_name).toBe("Nguyễn Ngọc Anh Tuấn");
    expect(created.confirmed_by).toBeNull();
    expect(created.confirmed_by_name).toBeNull();

    // Clone order as OWNER (u-01) -> creator is OWNER, confirmed_by reset to null
    const cloned = svc.cloneOrder(OWNER, created.id);
    expect(cloned.order.created_by).toBe("u-01");
    expect(cloned.order.created_by_name).toBe("Nguyễn Văn Dũng");
    expect(cloned.order.confirmed_by).toBeNull();

    // Confirm original order as OWNER (u-01) -> confirmed_by = u-01, auto-created SALE outbound slip created_by = u-01
    const confirmed = await svc.confirmOrder(created.id, OWNER);
    expect(confirmed.idempotent_replay).toBe(false);
    expect(confirmed.order.created_by).toBe("u-05");
    expect(confirmed.order.created_by_name).toBe("Nguyễn Ngọc Anh Tuấn");
    expect(confirmed.order.confirmed_by).toBe("u-01");
    expect(confirmed.order.confirmed_by_name).toBe("Nguyễn Văn Dũng");
    expect(confirmed.order.confirmed_at).toBeTruthy();

    expect(confirmed.outbound_slip.created_by).toBe("u-01");
    expect(confirmed.outbound_slip.created_by_name).toBe("Nguyễn Văn Dũng");
    expect(confirmed.outbound_slip.confirmed_by).toBeNull();

    // Idempotent replay by SALES must NOT overwrite confirmed_by or create a duplicate slip
    const replay = await svc.confirmOrder(created.id, SALES);
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.order.confirmed_by).toBe("u-01");
    expect(replay.outbound_slip.id).toBe(confirmed.outbound_slip.id);

    // Confirm outbound slip as MANAGER (u-03) -> confirmed_by = u-03
    const dispatched = await svc.confirmOutboundSlip(confirmed.outbound_slip.id, MANAGER);
    expect(dispatched.document.created_by).toBe("u-01");
    expect(dispatched.document.confirmed_by).toBe("u-03");
    expect(dispatched.document.confirmed_by_name).toBe("Lê Minh Tuấn");

    // Inbound create as STAFF (u-04) & confirm as MANAGER (u-03)
    const grn = svc.createInboundReceipt(STAFF, {
      supplier_code: "NCC-01",
      items: [{ product_id: "prod-ba01-1-280", qty: 20, unit_cost: 85000 }],
    });
    expect(grn.created_by).toBe("u-04");
    expect(grn.created_by_name).toBe("Phạm Hoàng Nam");

    const grnConfirmed = await svc.confirmInboundReceipt(grn.id, MANAGER);
    expect(grnConfirmed.document.confirmed_by).toBe("u-03");
    expect(grnConfirmed.document.confirmed_by_name).toBe("Lê Minh Tuấn");
  });

  it("2. FR-NOTI: USER_APPROVED targets ONLY the approved user; business events follow the saved role recipient matrix & support read tracking", async () => {
    const svc = new BinhAnInventoryService();
    const defaultWh = svc.listWarehouses(OWNER)[0]!.id;

    // 2a. New Gmail signup -> USER_PENDING_APPROVAL goes to OWNER (enabled by default), NOT SALES
    const pending = svc.upsertOAuthPendingUser({
      auth_user_id: "00000000-0000-0000-0000-000000001361",
      email: "new.staff@gmail.com",
      full_name: "Trần Nhân Viên Mới",
    });
    expect(pending.is_new).toBe(true);

    const ownerPendingNotis = svc.listNotifications(OWNER);
    expect(ownerPendingNotis.items.some((n) => n.event_type === "USER_PENDING_APPROVAL")).toBe(true);
    expect(svc.listNotifications(SALES).items.some((n) => n.event_type === "USER_PENDING_APPROVAL")).toBe(false);

    // 2b. Approve user -> USER_APPROVED goes STRICTLY and ONLY to the approved user
    const ownerNotiCountBefore = svc.listNotifications(OWNER).items.length;
    const managerNotiCountBefore = svc.listNotifications(MANAGER).items.length;
    const approved = svc.approveUser(OWNER, pending.user.id, {
      role: "SALES",
      warehouse_id: defaultWh,
      note: "Duyệt tài khoản Sale mới",
    });
    const newActor: ActorContext = {
      userId: approved.id,
      role: "SALES",
      sessionVersion: approved.session_version,
    };
    const newUserNotis = svc.listNotifications(newActor);
    expect(newUserNotis.unread_count).toBe(1);
    expect(newUserNotis.items[0]?.event_type).toBe("USER_APPROVED");
    expect(newUserNotis.items[0]?.recipient_user_id).toBe(approved.id);
    // OWNER and MANAGER must NOT receive USER_APPROVED
    expect(svc.listNotifications(OWNER).items.length).toBe(ownerNotiCountBefore);
    expect(svc.listNotifications(MANAGER).items.length).toBe(managerNotiCountBefore);

    // 2c. Customize role matrix: ORDER_CREATED -> ONLY ACCOUNTANT; ORDER_CONFIRMED -> ONLY WAREHOUSE_STAFF
    svc.updateNotificationRules(OWNER, {
      matrix: {
        ORDER_CREATED: ["ACCOUNTANT"],
        ORDER_CONFIRMED: ["WAREHOUSE_STAFF"],
      },
      reason: "Test tùy chỉnh ma trận người nhận",
    });

    const accBefore = svc.listNotifications(ACCOUNTANT).items.length;
    const mgrBefore = svc.listNotifications(MANAGER).items.length;
    const staffBefore = svc.listNotifications(STAFF).items.length;

    const order = svc.createOrderSnapshot(SALES, {
      customer_name: "Khách Noti Matrix",
      customer_phone: "0909 000 111",
      items: [{ product_id: "prod-ba01-1-280", qty: 5, unit_price: 115000 }],
    });
    expect(svc.listNotifications(ACCOUNTANT).items.length).toBe(accBefore + 1);
    expect(svc.listNotifications(ACCOUNTANT).items[0]?.event_type).toBe("ORDER_CREATED");
    expect(svc.listNotifications(MANAGER).items.length).toBe(mgrBefore);

    await svc.confirmOrder(order.id, OWNER);
    expect(svc.listNotifications(STAFF).items.length).toBe(staffBefore + 1);
    expect(svc.listNotifications(STAFF).items[0]?.event_type).toBe("ORDER_CONFIRMED");
    expect(svc.listNotifications(MANAGER).items.length).toBe(mgrBefore);

    // Mark single notification read & mark all read
    const firstNoti = svc.listNotifications(ACCOUNTANT).items[0]!;
    expect(firstNoti.is_read).toBe(false);
    const marked = svc.markNotificationRead(ACCOUNTANT, firstNoti.id);
    expect(marked.is_read).toBe(true);
    expect(marked.read_at).toBeTruthy();

    svc.createInboundReceipt(STAFF, {
      supplier_code: "NCC-01",
      items: [{ product_id: "prod-ba01-1-280", qty: 5, unit_cost: 85000 }],
    });
    expect(svc.listNotifications(ACCOUNTANT).unread_count).toBeGreaterThanOrEqual(1);
    const allRead = svc.markAllNotificationsRead(ACCOUNTANT);
    expect(allRead.updated_count).toBeGreaterThanOrEqual(1);
    expect(svc.listNotifications(ACCOUNTANT).unread_count).toBe(0);
  });

  it("3. /sysadmin menu_visibility_config (notifications key) + notification-rules API persistence, locks & UI checks", async () => {
    const svc = new BinhAnInventoryService();

    // Login as sysadmin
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
    const cookiePair = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    // Toggle `notifications` menu off -> persists and hides from sidebar / route access
    const patchMenuRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/menu-visibility", {
        method: "PATCH",
        headers: { cookie: cookiePair, "content-type": "application/json" },
        body: JSON.stringify({ updates: { notifications: false } }),
      }),
      ["menu-visibility"],
      svc,
    );
    expect(patchMenuRes.status).toBe(200);
    const patchMenuJson = (await patchMenuRes.json()) as { data: { map: Record<string, boolean> } };
    expect(patchMenuJson.data.map.notifications).toBe(false);
    expect(patchMenuJson.data.map.users).toBe(true);
    expect(evaluateVisibleMenus(patchMenuJson.data.map, DEFAULT_ROLE_PERMISSIONS.OWNER)).not.toContain("notifications");
    expect(isMenuAccessible("notifications", patchMenuJson.data.map, DEFAULT_ROLE_PERMISSIONS.OWNER)).toEqual({
      allowed: false,
      reason: "MENU_DISABLED",
    });

    // Safety lock: disabling `users` must be rejected with 400
    const lockUsersRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/menu-visibility", {
        method: "PATCH",
        headers: { cookie: cookiePair, "content-type": "application/json" },
        body: JSON.stringify({ updates: { users: false } }),
      }),
      ["menu-visibility"],
      svc,
    );
    expect(lockUsersRes.status).toBe(400);

    // GET & PATCH notification-rules via /api/sysadmin/notification-rules
    const getRulesRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/notification-rules", {
        method: "GET",
        headers: { cookie: cookiePair },
      }),
      ["notification-rules"],
      svc,
    );
    expect(getRulesRes.status).toBe(200);
    const getRulesJson = (await getRulesRes.json()) as {
      data: { events: Array<{ event_type: string }>; matrix: Record<string, string[]> };
    };
    expect(getRulesJson.data.events).toHaveLength(8);

    const patchRulesRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/notification-rules", {
        method: "PATCH",
        headers: { cookie: cookiePair, "content-type": "application/json" },
        body: JSON.stringify({
          matrix: {
            ORDER_CREATED: ["OWNER", "SALES"],
            USER_APPROVED: ["OWNER"], // must be normalized back to [] because direct-recipient only
          },
          reason: "SysAdmin lưu ma trận thông báo",
        }),
      }),
      ["notification-rules"],
      svc,
    );
    expect(patchRulesRes.status).toBe(200);
    const patchRulesJson = (await patchRulesRes.json()) as {
      data: { matrix: Record<string, string[]> };
    };
    expect(patchRulesJson.data.matrix.ORDER_CREATED).toEqual(["OWNER", "SALES"]);
    expect(patchRulesJson.data.matrix.USER_APPROVED).toEqual([]);

    // Invalid payload rejected with 400
    const badRulesRes = await handleSysAdminApi(
      new Request("http://localhost/api/sysadmin/notification-rules", {
        method: "PATCH",
        headers: { cookie: cookiePair, "content-type": "application/json" },
        body: JSON.stringify({ matrix: {} }),
      }),
      ["notification-rules"],
      svc,
    );
    expect(badRulesRes.status).toBe(400);

    // Static UI verification for FR-ORD-AUDIT, FR-PWA-INSTALL, FR-NOTI, and /sysadmin Save button
    const webAdminUi = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/WebAdminApp.tsx"),
      "utf8",
    );
    const pwaUi = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/PwaMobileApp.tsx"),
      "utf8",
    );
    const pwaInstallUi = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/PwaInstallPrompt.tsx"),
      "utf8",
    );
    const sysAdminUi = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/SysAdminPortal.tsx"),
      "utf8",
    );

    expect(webAdminUi).toContain("<th>Người tạo</th>");
    expect(webAdminUi).toContain("Người xác nhận:");
    expect(webAdminUi).toContain('section === "notifications"');
    expect(webAdminUi).toContain("Đánh dấu tất cả đã đọc");
    expect(webAdminUi).toContain("<PwaInstallPrompt variant=\"menu-item\" />");

    expect(pwaUi).toContain("<PwaInstallPrompt variant=\"banner\" />");
    expect(pwaInstallUi).toContain("display-mode: standalone");
    expect(pwaInstallUi).toContain("Chia sẻ");
    expect(pwaInstallUi).toContain("Thêm vào MH chính");
    expect(pwaInstallUi).toContain("Menu 3 chấm");
    expect(pwaInstallUi).toContain("Cài đặt ứng dụng");

    expect(sysAdminUi).toContain("Lưu cấu hình");
    expect(sysAdminUi).toContain("Có thay đổi chưa lưu");
    expect(sysAdminUi).toContain("Đang lưu...");
    expect(sysAdminUi).toContain("Đã lưu thành công");
    expect(sysAdminUi).toContain("rollbackGovernanceDrafts");
  });
});
