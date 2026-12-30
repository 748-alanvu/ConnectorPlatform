import type { Metadata } from "next";
import { cookies } from "next/headers";
import { getInventoryService } from "@/lib/server-store";
import {
  SYSADMIN_SESSION_COOKIE,
  verifySysAdminSession,
} from "@/lib/sysadmin-session";
import { SysAdminLoginForm } from "@/components/SysAdminLoginForm";
import { SysAdminPortal } from "@/components/SysAdminPortal";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Quản trị Hệ thống (/sysadmin) — Kho Xưởng Bình An",
  description:
    "Cổng quản trị hệ thống độc lập của Kho Xưởng Bình An (đăng nhập riêng tách khỏi Google OAuth): phê duyệt tài khoản, quản trị phiên, sys_config, đổi mật khẩu và nhật ký chỉ đọc.",
};

export default async function SysAdminPage() {
  const cookieStore = await cookies();
  const rawToken = cookieStore.get(SYSADMIN_SESSION_COOKIE)?.value;

  if (!rawToken) {
    return <SysAdminLoginForm sessionRevoked={false} />;
  }

  const verified = verifySysAdminSession(rawToken);
  if (!verified) {
    return <SysAdminLoginForm sessionRevoked={true} />;
  }

  const service = getInventoryService();
  const liveAccount = await service.getSysAdminAccountById(verified.sysadminId);
  if (
    !liveAccount ||
    liveAccount.status !== "ACTIVE" ||
    liveAccount.session_version !== verified.sessionVersion
  ) {
    return <SysAdminLoginForm sessionRevoked={true} />;
  }

  return (
    <SysAdminPortal
      initialActor={{
        kind: "SYSADMIN",
        username: liveAccount.username,
        name: liveAccount.display_name,
        email: null,
        roleLabel: "SYSADMIN",
        authenticated: true,
        mustChangePassword: liveAccount.must_change_password,
        sessionVersion: liveAccount.session_version,
      }}
    />
  );
}
