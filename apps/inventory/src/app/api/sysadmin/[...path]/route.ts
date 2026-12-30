import type { NextRequest } from "next/server";
import { getInventoryService } from "@/lib/server-store";
import { handleSysAdminApi } from "@/lib/sysadmin-handler";

type RouteContext = { params: Promise<{ path: string[] }> };

export async function GET(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return handleSysAdminApi(req, path, getInventoryService());
}

export async function POST(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return handleSysAdminApi(req, path, getInventoryService());
}

export async function PUT(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return handleSysAdminApi(req, path, getInventoryService());
}

export async function PATCH(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return handleSysAdminApi(req, path, getInventoryService());
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return handleSysAdminApi(req, path, getInventoryService());
}
