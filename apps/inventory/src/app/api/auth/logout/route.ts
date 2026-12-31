import { NextResponse } from "next/server";
import { clearInventorySessionCookie } from "@/lib/auth-session";
import { buildSysAdminClearCookieHeader } from "@/lib/sysadmin-session";

export async function POST() {
  const res = NextResponse.json({ data: { logged_out: true } });
  clearInventorySessionCookie(res);
  res.headers.append("set-cookie", buildSysAdminClearCookieHeader());
  return res;
}
