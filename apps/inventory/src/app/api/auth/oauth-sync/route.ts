import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { InventoryError } from "@connector-platform/inventory";
import {
  attachInventorySessionCookie,
  isSupabaseOAuthConfigured,
  verifySupabaseAccessToken,
} from "@/lib/auth-session";
import { getInventoryService } from "@/lib/server-store";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      access_token?: string;
      code?: string;
      code_verifier?: string;
      dev_email?: string;
      dev_full_name?: string;
    };

    let authUserId: string;
    let email: string;
    let fullName: string;
    let avatarUrl: string | null = null;

    if (body.access_token) {
      const verified = await verifySupabaseAccessToken(body.access_token);
      authUserId = verified.id;
      email = verified.email;
      fullName = verified.full_name;
      avatarUrl = verified.avatar_url;
    } else if (body.code && isSupabaseOAuthConfigured()) {
      // Exchange PKCE authorization code via Supabase GoTrue
      const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!.trim().replace(/\/+$/, "");
      const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!.trim();
      const tokenRes = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=pkce`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          apikey: anonKey,
        },
        body: JSON.stringify({
          auth_code: body.code,
          code_verifier: body.code_verifier ?? "",
        }),
      });
      if (!tokenRes.ok) {
        return NextResponse.json(
          { error: { code: "OAUTH_EXCHANGE_FAILED", message: "Không thể đổi mã xác thực Google OAuth." } },
          { status: 401 },
        );
      }
      const tokenJson = (await tokenRes.json()) as { access_token?: string };
      if (!tokenJson.access_token) {
        return NextResponse.json(
          { error: { code: "OAUTH_NO_TOKEN", message: "Supabase Auth không trả về access_token." } },
          { status: 401 },
        );
      }
      const verified = await verifySupabaseAccessToken(tokenJson.access_token);
      authUserId = verified.id;
      email = verified.email;
      fullName = verified.full_name;
      avatarUrl = verified.avatar_url;
    } else if (body.dev_email && process.env.NODE_ENV !== "production") {
      // Local/Staging QC simulator when Supabase Google OAuth env vars are not yet configured
      const trimmed = body.dev_email.trim().toLowerCase();
      if (!trimmed.includes("@")) {
        return NextResponse.json(
          { error: { code: "INVALID_EMAIL", message: "Vui lòng nhập địa chỉ Gmail hợp lệ." } },
          { status: 400 },
        );
      }
      authUserId = randomUUID();
      email = trimmed;
      fullName = body.dev_full_name?.trim() || trimmed.split("@")[0] || trimmed;
    } else {
      return NextResponse.json(
        { error: { code: "MISSING_OAUTH_TOKEN", message: "Thiếu token đăng nhập Google OAuth." } },
        { status: 400 },
      );
    }

    const service = getInventoryService();
    const { user, is_new } = await service.upsertOAuthPendingUser({
      auth_user_id: authUserId,
      email,
      full_name: fullName,
      avatar_url: avatarUrl,
    });

    const res = NextResponse.json({
      data: {
        user,
        is_new,
        requires_approval: user.status === "PENDING_APPROVAL",
      },
    });

    attachInventorySessionCookie(res, {
      userId: user.id,
      authUserId: user.auth_user_id,
      email: user.email || email,
      fullName: user.full_name,
      sessionVersion: user.session_version,
    });

    return res;
  } catch (err) {
    if (err instanceof InventoryError) {
      return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: err.statusCode });
    }
    const msg = err instanceof Error ? err.message : "Đăng nhập Google thất bại.";
    return NextResponse.json({ error: { code: "OAUTH_ERROR", message: msg } }, { status: 401 });
  }
}
