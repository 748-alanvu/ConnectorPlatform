import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { MENU_DEFINITIONS, type MenuKey } from "@connector-platform/inventory";
import { WebAdminApp } from "@/components/WebAdminApp";
import { resolveAppPageAccess } from "@/lib/business-session";
import { getInventoryService } from "@/lib/server-store";

export const dynamic = "force-dynamic";

const VALID_MENU_KEYS = new Set<string>(MENU_DEFINITIONS.map((m) => m.key));

export default async function HomePage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string; section?: string; menu_disabled?: string }>;
}) {
  const cookieStore = await cookies();
  const service = getInventoryService();
  const [access, menuCfg, spRaw] = await Promise.all([
    resolveAppPageAccess(cookieStore, service, "/"),
    service.getMenuVisibilityConfig(),
    searchParams,
  ]);
  if (!access.allowed) {
    redirect(access.redirectTo);
  }

  const sp = spRaw ?? {};
  const requestedRaw = (sp.tab ?? sp.section ?? "").trim();
  const requestedKey = VALID_MENU_KEYS.has(requestedRaw) ? (requestedRaw as MenuKey) : undefined;

  if (requestedKey && !menuCfg.map[requestedKey]) {
    redirect(`/?menu_disabled=${encodeURIComponent(requestedKey)}`);
  }

  const disabledKey =
    sp.menu_disabled && VALID_MENU_KEYS.has(sp.menu_disabled)
      ? (sp.menu_disabled as MenuKey)
      : null;

  return (
    <WebAdminApp
      initialSection={requestedKey}
      initialMenuVisibility={menuCfg.map}
      disabledMenuNotice={disabledKey}
      initialAuthUser={access.user}
      initialPermissions={access.permissions}
    />
  );
}
