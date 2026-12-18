import { NextResponse } from "next/server";
import { SYSADMIN_COOKIE_NAME } from "@/lib/sysadmin-session";

export async function POST(): Promise<NextResponse> {
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(SYSADMIN_COOKIE_NAME);
  return response;
}
