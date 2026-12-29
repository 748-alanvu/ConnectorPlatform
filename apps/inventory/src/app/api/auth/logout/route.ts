import { NextResponse } from "next/server";
import { clearInventorySessionCookie } from "@/lib/auth-session";

export async function POST() {
  const res = NextResponse.json({ data: { logged_out: true } });
  clearInventorySessionCookie(res);
  return res;
}
