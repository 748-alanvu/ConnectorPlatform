import { NextResponse } from "next/server";
import {
  SYSADMIN_COOKIE_NAME,
  getSysAdminSessionSecret,
  signSysAdminSessionToken,
} from "@/lib/sysadmin-session";

export async function POST(request: Request): Promise<NextResponse> {
  const body = (await request.json().catch(() => ({}))) as {
    email?: string;
    passphrase?: string;
  };

  const expectedEmail = process.env.SYSADMIN_EMAIL ?? "sysadmin@connector.internal";
  const expectedPassphrase = process.env.SYSADMIN_PASSPHRASE ?? "sysadmin_poc_dev_2026";

  if (body.email !== expectedEmail || body.passphrase !== expectedPassphrase) {
    return NextResponse.json(
      { error: { code: "INVALID_SYSADMIN_CREDENTIALS", message: "Invalid SysAdmin credentials." } },
      { status: 401 },
    );
  }

  const token = await signSysAdminSessionToken(
    {
      actor_kind: "sysadmin",
      email: expectedEmail,
      exp: Math.floor(Date.now() / 1000) + 8 * 3600,
    },
    getSysAdminSessionSecret(),
  );

  const response = NextResponse.json({ ok: true, email: expectedEmail });
  response.cookies.set(SYSADMIN_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 8 * 3600,
  });
  return response;
}
