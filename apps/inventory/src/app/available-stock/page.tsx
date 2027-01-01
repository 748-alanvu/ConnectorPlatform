import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { WebAdminApp } from "@/components/WebAdminApp";
import { resolveAppPageAccess } from "@/lib/business-session";
import { getInventoryService } from "@/lib/server-store";

export const dynamic = "force-dynamic";

export default async function AvailableStockPage() {
  const cookieStore = await cookies();
  const service = getInventoryService();
  const access = await resolveAppPageAccess(cookieStore, service, "/");
  if (!access.allowed) {
    redirect(access.redirectTo);
  }

  const menuCfg = await service.getMenuVisibilityConfig();
  if (!menuCfg.map.available_stock) {
    redirect("/?menu_disabled=available_stock");
  }

  return (
    <WebAdminApp
      initialSection="available_stock"
      initialMenuVisibility={menuCfg.map}
    />
  );
}
