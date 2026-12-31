import type { NextRequest } from "next/server";
import { handleAuthMeRequest } from "@/lib/business-session";
import { getInventoryService } from "@/lib/server-store";

export async function GET(req: NextRequest) {
  return handleAuthMeRequest(req, getInventoryService());
}
