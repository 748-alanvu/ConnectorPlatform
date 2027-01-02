import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { WebAdminApp } from "@/components/WebAdminApp";
import { resolveAppPageAccess } from "@/lib/business-session";
import { getInventoryService } from "@/lib/server-store";

export const dynamic = "force-dynamic";

export default async function NotificationsPage() {
  const cookieStore = await cookies();
  const service = getInventoryService();
  const access = await resolveAppPageAccess(cookieStore, service, "/");
  if (!access.allowed) {
    redirect(access.redirectTo);
  }

  const menuCfg = await service.getMenuVisibilityConfig();
  if (!menuCfg.map.notifications) {
    redirect("/?menu_disabled=notifications");
  }

  return (
    <WebAdminApp
      initialSection="notifications"
      initialMenuVisibility={menuCfg.map}
    />
  );
}
