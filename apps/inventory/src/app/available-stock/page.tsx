import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { WebAdminApp } from "@/components/WebAdminApp";
import { resolveAppPageAccess } from "@/lib/business-session";
import { getInventoryService } from "@/lib/server-store";

export const dynamic = "force-dynamic";

export default async function AvailableStockPage() {
  const cookieStore = await cookies();
  const service = getInventoryService();
  const [access, menuCfg] = await Promise.all([
    resolveAppPageAccess(cookieStore, service, "/"),
    service.getMenuVisibilityConfig(),
  ]);
  if (!access.allowed) {
    redirect(access.redirectTo);
  }

  if (!menuCfg.map.available_stock) {
    redirect("/?menu_disabled=available_stock");
  }

  return (
    <WebAdminApp
      initialSection="available_stock"
      initialMenuVisibility={menuCfg.map}
      initialAuthUser={access.user}
      initialPermissions={access.permissions}
    />
  );
}
