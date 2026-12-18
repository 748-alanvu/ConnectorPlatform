import { NextResponse, type NextRequest } from "next/server";
import {
  SYSADMIN_COOKIE_NAME,
  getSysAdminSessionSecret,
  verifySysAdminSessionToken,
} from "./lib/sysadmin-session";

/**
 * Strict `/admin/*` Isolation Middleware (DEC-012 & OQ-12):
 * Blocks 100% of unauthenticated users and business roles (including Owner)
 * from accessing `/admin/*` or `/api/admin/*` without a verified SysAdmin session.
 */
export async function middleware(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;

  if (pathname === "/admin/login" || pathname === "/api/admin/login") {
    return NextResponse.next();
  }

  const isAdminPage = pathname === "/admin" || pathname.startsWith("/admin/");
  const isAdminApi = pathname.startsWith("/api/admin/");
  if (!isAdminPage && !isAdminApi) {
    return NextResponse.next();
  }

  const token = request.cookies.get(SYSADMIN_COOKIE_NAME)?.value;
  const session = await verifySysAdminSessionToken(token, getSysAdminSessionSecret());

  if (!session) {
    if (isAdminApi) {
      return NextResponse.json(
        {
          error: {
            code: "ADMIN_PORTAL_FORBIDDEN",
            message: "Access to /admin is strictly restricted to verified SysAdmin sessions.",
          },
        },
        { status: 403 },
      );
    }
    const loginUrl = new URL("/admin/login", request.url);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/admin", "/admin/:path*", "/api/admin/:path*"],
};
