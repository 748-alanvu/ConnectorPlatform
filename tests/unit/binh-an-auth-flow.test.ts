import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BinhAnInventoryService } from "@connector-platform/inventory";
import {
  INVENTORY_SESSION_COOKIE,
  signInventorySession,
} from "../../apps/inventory/src/lib/auth-session";
import { resolveAppPageAccess } from "../../apps/inventory/src/lib/business-session";
import {
  signSysAdminSession,
  SYSADMIN_SESSION_COOKIE,
} from "../../apps/inventory/src/lib/sysadmin-session";

function makeCookieJar(entries: Record<string, string>) {
  return {
    get(name: string) {
      const value = entries[name];
      return value !== undefined ? { value } : undefined;
    },
  };
}

describe("Kho Xưởng Bình An Google OAuth Login & Root Redirect Flow", () => {
  it("redirects unauthenticated users on / and /pwa immediately to /login", async () => {
    const svc = new BinhAnInventoryService({ seed: true });

    const rootAccess = await resolveAppPageAccess(makeCookieJar({}), svc, "/");
    expect(rootAccess).toEqual({ allowed: false, redirectTo: "/login" });

    const pwaAccess = await resolveAppPageAccess(makeCookieJar({}), svc, "/pwa");
    expect(pwaAccess).toEqual({ allowed: false, redirectTo: "/login?next=%2Fpwa" });
  });

  it("redirects PENDING_APPROVAL / REJECTED / SUSPENDED users to /pending-approval and allows ACTIVE users & SysAdmin", async () => {
    const svc = new BinhAnInventoryService({ seed: true });

    // 1. Newly signed-in Gmail user -> PENDING_APPROVAL -> redirected to /pending-approval
    const pending = svc.upsertOAuthPendingUser({
      auth_user_id: "550e8400-e29b-41d4-a716-446655440123",
      email: "new.user@gmail.com",
      full_name: "Người Dùng Mới",
    });
    const pendingToken = signInventorySession({
      userId: pending.user.id,
      authUserId: pending.user.auth_user_id,
      email: "new.user@gmail.com",
      fullName: "Người Dùng Mới",
      sessionVersion: pending.user.session_version,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const pendingAccess = await resolveAppPageAccess(
      makeCookieJar({ [INVENTORY_SESSION_COOKIE]: pendingToken }),
      svc,
      "/",
    );
    expect(pendingAccess).toEqual({ allowed: false, redirectTo: "/pending-approval" });

    // 2. Existing ACTIVE approved user -> goes directly to main inventory app
    const ownerProfile = svc.getUserSessionProfile("u-01")!;
    const activeToken = signInventorySession({
      userId: ownerProfile.id,
      authUserId: ownerProfile.auth_user_id,
      email: ownerProfile.email ?? "owner@binhan.vn",
      fullName: ownerProfile.full_name,
      sessionVersion: ownerProfile.session_version,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const activeAccess = await resolveAppPageAccess(
      makeCookieJar({ [INVENTORY_SESSION_COOKIE]: activeToken }),
      svc,
      "/",
    );
    expect(activeAccess.allowed).toBe(true);
    if (activeAccess.allowed) {
      expect(activeAccess.authKind).toBe("BUSINESS_USER");
      expect(activeAccess.user.id).toBe(ownerProfile.id);
      expect(activeAccess.user.role).toBe("OWNER");
      expect(activeAccess.permissions.length).toBeGreaterThan(0);
    }

    // 3. Valid standalone SysAdmin session -> allowed directly on /
    const sysAccount = svc.authenticateSysAdmin("sysadmin", "abcd@1234");
    const sysToken = signSysAdminSession({
      sysadminId: sysAccount.id,
      username: sysAccount.username,
      sessionVersion: sysAccount.session_version,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const sysAccess = await resolveAppPageAccess(
      makeCookieJar({ [SYSADMIN_SESSION_COOKIE]: sysToken }),
      svc,
      "/",
    );
    expect(sysAccess.allowed).toBe(true);
    if (sysAccess.allowed) {
      expect(sysAccess.authKind).toBe("SYSADMIN");
      expect(sysAccess.user.id).toBe("sysadmin");
      expect(sysAccess.user.role).toBe("ADMIN");
      expect(sysAccess.permissions).toHaveLength(26);
    }
  });

  it("keeps /login Google OAuth-only with exact label and zero removed text/sections, and keeps /pending-approval clean with logout", () => {
    const loginPage = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/app/login/page.tsx"),
      "utf8",
    );
    const pendingPage = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/app/pending-approval/page.tsx"),
      "utf8",
    );
    const homePage = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/app/page.tsx"),
      "utf8",
    );

    // Root page performs server-side redirect
    expect(homePage).toContain("resolveAppPageAccess");
    expect(homePage).toContain("redirect(access.redirectTo)");

    // Branding, subtitle, copyright footer, and exact Google login button text
    expect(loginPage).toContain("Azaria Binh An");
    expect(loginPage).toContain(
      "Khu vực truy cập nội bộ — Vui lòng đăng nhập bằng tài khoản đã được cấp quyền.",
    );
    expect(loginPage).toContain("© 2026 Azaria Bình An. Tất cả quyền được bảo lưu.");
    expect(loginPage).toContain("Đăng nhập bằng Google (Gmail )");
    // Removed old title, subtitle, dev email form, and Webadmin/PWA labels
    expect(loginPage).not.toContain("Kho Xưởng Bình An");
    expect(loginPage).not.toContain(
      "Đăng nhập bằng Gmail cá nhân (Google OAuth). Tài khoản mới sẽ ở trạng thái chờ Admin phê duyệt và cấp quyền.",
    );
    expect(loginPage).not.toContain("Gmail cá nhân");
    expect(loginPage).not.toContain("Tiếp tục với");
    expect(loginPage).not.toContain("devEmail");
    expect(loginPage.toLowerCase()).not.toContain("web admin");
    expect(loginPage.toLowerCase()).not.toContain("webadmin");
    expect(loginPage.toLowerCase()).not.toContain("pwa");

    // Clean pending-approval waiting notice + consistent branding/footer + Đăng xuất button
    expect(pendingPage).toContain("Azaria Binh An");
    expect(pendingPage).toContain("© 2026 Azaria Bình An. Tất cả quyền được bảo lưu.");
    expect(pendingPage).toContain(
      "Tài khoản của bạn đang chờ Admin phê duyệt để truy cập hệ thống Kho Xưởng Bình An.",
    );
    expect(pendingPage).toContain("Đăng xuất");
    expect(pendingPage).toContain("/api/auth/logout");

    // Production Web Admin UI cleanup checks
    const webAdminUi = readFileSync(
      path.resolve(__dirname, "../../apps/inventory/src/components/WebAdminApp.tsx"),
      "utf8",
    );
    expect(webAdminUi).not.toContain("PWA Mobile");
    expect(webAdminUi).not.toContain("Khôi phục dữ liệu mẫu");
    expect(webAdminUi).not.toContain("/api/inventory/reset");
    expect(webAdminUi).not.toContain("Đổi vai trò hoặc tạm khóa tài khoản sẽ tự tăng");
    expect(webAdminUi).toContain("sidebar-footer");
    expect(webAdminUi).toContain("sidebar-profile-card");
  });
});
