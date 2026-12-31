import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { WebAdminApp } from "@/components/WebAdminApp";
import { resolveAppPageAccess } from "@/lib/business-session";
import { getInventoryService } from "@/lib/server-store";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const cookieStore = await cookies();
  const access = await resolveAppPageAccess(cookieStore, getInventoryService(), "/");
  if (!access.allowed) {
    redirect(access.redirectTo);
  }
  return <WebAdminApp />;
}
