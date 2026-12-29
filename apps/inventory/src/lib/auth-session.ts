import { createHmac, timingSafeEqual } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";

export const INVENTORY_SESSION_COOKIE = "binh_an_session";

export interface InventorySessionPayload {
  userId: string;
  authUserId: string | null;
  email: string;
  fullName: string;
  sessionVersion: number;
  exp: number;
}

function getSessionSecret(): string {
  return (
    process.env.INVENTORY_SESSION_SECRET?.trim() ||
    process.env.MASTER_ENCRYPTION_KEY?.trim() ||
    "binh-an-dev-session-secret-change-in-production"
  );
}

export function signInventorySession(payload: InventorySessionPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", getSessionSecret()).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyInventorySession(token: string | undefined): InventorySessionPayload | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expected = createHmac("sha256", getSessionSecret()).update(encoded).digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as InventorySessionPayload;
    if (!parsed.userId || typeof parsed.exp !== "number") return null;
    if (Date.now() > parsed.exp * 1000) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function readInventorySessionCookie(req: NextRequest): InventorySessionPayload | null {
  const raw = req.cookies.get(INVENTORY_SESSION_COOKIE)?.value;
  return verifyInventorySession(raw);
}

export function attachInventorySessionCookie(
  res: NextResponse,
  payload: Omit<InventorySessionPayload, "exp">,
): void {
  const token = signInventorySession({
    ...payload,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7,
  });
  res.cookies.set(INVENTORY_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
  });
}

export function clearInventorySessionCookie(res: NextResponse): void {
  res.cookies.set(INVENTORY_SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
}

export function isSupabaseOAuthConfigured(): boolean {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  return Boolean(url && key && !url.includes("<project-ref>") && !key.includes("<supabase"));
}

/**
 * Verifies a Supabase Auth access_token (obtained from Google OAuth) server-side
 * by calling Supabase GoTrue /auth/v1/user.
 */
export async function verifySupabaseAccessToken(accessToken: string): Promise<{
  id: string;
  email: string;
  full_name: string;
  avatar_url: string | null;
}> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "");
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!supabaseUrl || !anonKey) {
    throw new Error("Supabase OAuth chưa được cấu hình (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY).");
  }

  const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      apikey: anonKey,
    },
    cache: "no-store",
  });

  if (!res.ok) {
    throw new Error("Token đăng nhập Google/Supabase không hợp lệ hoặc đã hết hạn.");
  }

  const user = (await res.json()) as {
    id?: string;
    email?: string;
    user_metadata?: { full_name?: string; name?: string; avatar_url?: string; picture?: string };
  };

  if (!user.id || !user.email) {
    throw new Error("Tài khoản Google không trả về email hợp lệ.");
  }

  return {
    id: user.id,
    email: user.email,
    full_name: user.user_metadata?.full_name || user.user_metadata?.name || user.email.split("@")[0] || user.email,
    avatar_url: user.user_metadata?.avatar_url || user.user_metadata?.picture || null,
  };
}
