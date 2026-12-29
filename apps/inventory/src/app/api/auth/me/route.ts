import { NextRequest, NextResponse } from "next/server";
import {
  attachInventorySessionCookie,
  isSupabaseOAuthConfigured,
  readInventorySessionCookie,
} from "@/lib/auth-session";
import { getInventoryService } from "@/lib/server-store";

export async function GET(req: NextRequest) {
  const oauthEnabled = isSupabaseOAuthConfigured();
  const session = readInventorySessionCookie(req);

  if (!session) {
    return NextResponse.json({
      data: {
        authenticated: false,
        user: null,
        session_revoked: false,
        supabase_oauth_enabled: oauthEnabled,
      },
    });
  }

  const service = getInventoryService();
  const liveUser = await service.getUserSessionProfile(session.userId);
  if (!liveUser) {
    return NextResponse.json({
      data: {
        authenticated: false,
        user: null,
        session_revoked: true,
        supabase_oauth_enabled: oauthEnabled,
      },
    });
  }

  const sessionChanged = liveUser.session_version !== session.sessionVersion;
  const res = NextResponse.json({
    data: {
      authenticated: true,
      user: liveUser,
      session_revoked: sessionChanged && liveUser.status !== "ACTIVE",
      session_refreshed: sessionChanged && liveUser.status === "ACTIVE",
      supabase_oauth_enabled: oauthEnabled,
    },
  });

  // Automatically refresh cookie session_version when Admin has just approved or changed role of an ACTIVE user
  if (sessionChanged && liveUser.status === "ACTIVE") {
    attachInventorySessionCookie(res, {
      userId: liveUser.id,
      authUserId: liveUser.auth_user_id,
      email: liveUser.email || session.email,
      fullName: liveUser.full_name,
      sessionVersion: liveUser.session_version,
    });
  }

  return res;
}
