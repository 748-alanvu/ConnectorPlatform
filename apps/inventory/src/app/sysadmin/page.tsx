import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import {
  DEFAULT_ROLE_PERMISSIONS,
  RoleKeySchema,
  type PermissionCode,
} from "@connector-platform/inventory";
import {
  INVENTORY_SESSION_COOKIE,
  isSupabaseOAuthConfigured,
  verifyInventorySession,
} from "@/lib/auth-session";
import { getInventoryService } from "@/lib/server-store";
import {
  evaluateSysAdminAccess,
  type SysAdminRoleOrBusiness,
} from "@/lib/sysadmin-guard";
import { SysAdminPortal } from "@/components/SysAdminPortal";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Quản trị Hệ thống (/sysadmin) — Kho Xưởng Bình An",
  description:
    "Cổng quản trị hệ thống độc lập của Kho Xưởng Bình An: phê duyệt tài khoản, quản trị phiên, cấu hình sys_config, nhật ký kiểm toán và lịch sử job.",
};

type SearchParamsPromise = Promise<Record<string, string | string[] | undefined>>;

export default async function SysAdminPage(props: { searchParams?: SearchParamsPromise }) {
  const cookieStore = await cookies();
  const headerStore = await headers();
  const searchParams = (await props.searchParams) ?? {};
  const userAgent = headerStore.get("user-agent");
  const oauthConfigured = isSupabaseOAuthConfigured();

  const rawCookie = cookieStore.get(INVENTORY_SESSION_COOKIE)?.value;
  const session = verifyInventorySession(rawCookie);

  if (session) {
    const service = getInventoryService();
    const liveUser = await service.getUserSessionProfile(session.userId);
    if (!liveUser) {
      redirect("/login?next=/sysadmin");
    }

    let perms: Set<PermissionCode> | readonly PermissionCode[] = [];
    if (liveUser.status === "ACTIVE" && liveUser.role) {
      const rawPerms = await service.getActorPermissions({
        userId: liveUser.id,
        role: liveUser.role,
        sessionVersion: liveUser.session_version,
      });
      perms = rawPerms instanceof Set ? rawPerms : new Set(rawPerms);
    }

    const decision = evaluateSysAdminAccess({
      authenticated: true,
      status: liveUser.status,
      role: liveUser.role,
      email: liveUser.email,
      permissions: perms,
      userAgent,
      oauthConfigured,
    });

    if (!decision.allowed) {
      redirect(decision.redirectTo ?? "/");
    }

    return (
      <SysAdminPortal
        initialActor={{
          kind: decision.actorKind === "SYSADMIN" ? "SYSADMIN" : "USERS_MANAGE",
          name: liveUser.full_name,
          email: liveUser.email,
          roleLabel: decision.actorKind === "SYSADMIN" ? "SYSADMIN" : liveUser.role ?? "USERS_MANAGE",
          authenticated: true,
        }}
      />
    );
  }

  // Unauthenticated request: evaluate OAuth requirement or Dev preview role
  const rawRoleParam = Array.isArray(searchParams.role) ? searchParams.role[0] : searchParams.role;
  const normalizedRole = (rawRoleParam ?? headerStore.get("x-inventory-role") ?? "SYSADMIN")
    .trim()
    .toUpperCase();

  let previewRole: SysAdminRoleOrBusiness = "SYSADMIN";
  let previewPerms: readonly PermissionCode[] = DEFAULT_ROLE_PERMISSIONS.OWNER;
  if (normalizedRole !== "SYSADMIN") {
    const parsed = RoleKeySchema.safeParse(normalizedRole);
    if (parsed.success) {
      previewRole = parsed.data;
      previewPerms = DEFAULT_ROLE_PERMISSIONS[parsed.data];
    } else {
      previewRole = "SALES";
      previewPerms = DEFAULT_ROLE_PERMISSIONS.SALES;
    }
  }

  const decision = evaluateSysAdminAccess({
    authenticated: false,
    role: previewRole,
    permissions: previewPerms,
    userAgent,
    oauthConfigured,
  });

  if (!decision.allowed) {
    redirect(decision.redirectTo ?? "/");
  }

  return (
    <SysAdminPortal
      initialActor={{
        kind: decision.actorKind === "SYSADMIN" ? "SYSADMIN" : "USERS_MANAGE",
        name: "Quản trị Hệ thống (Chế độ Dev)",
        email: "sysadmin@binhan.local",
        roleLabel: previewRole,
        authenticated: false,
      }}
    />
  );
}
