import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { PwaMobileApp } from "@/components/PwaMobileApp";
import { resolveAppPageAccess } from "@/lib/business-session";
import { getInventoryService } from "@/lib/server-store";

export const dynamic = "force-dynamic";

export default async function PwaPage() {
  const cookieStore = await cookies();
  const access = await resolveAppPageAccess(cookieStore, getInventoryService(), "/pwa");
  if (!access.allowed) {
    redirect(access.redirectTo);
  }
  return <PwaMobileApp initialAuthUser={access.user} />;
}
