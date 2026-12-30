import { createHmac, timingSafeEqual } from "node:crypto";

export const SYSADMIN_SESSION_COOKIE = "binh_an_sysadmin_session";
const SYSADMIN_SESSION_MAX_AGE_SECONDS = 60 * 60 * 12; // 12 hours

export interface SysAdminSessionPayload {
  kind: "sysadmin";
  sysadminId: string;
  username: string;
  displayName: string;
  sessionVersion: number;
  exp: number;
}

function getSysAdminSessionSecret(): string {
  return (
    process.env.INVENTORY_SYSADMIN_SESSION_SECRET?.trim() ||
    process.env.INVENTORY_SESSION_SECRET?.trim() ||
    process.env.MASTER_ENCRYPTION_KEY?.trim() ||
    "binh-an-dev-sysadmin-session-secret-change-in-production"
  );
}

export function signSysAdminSession(
  payload: Omit<SysAdminSessionPayload, "kind" | "exp"> & { exp?: number },
): string {
  const fullPayload: SysAdminSessionPayload = {
    kind: "sysadmin",
    sysadminId: payload.sysadminId,
    username: payload.username,
    displayName: payload.displayName,
    sessionVersion: payload.sessionVersion,
    exp: payload.exp ?? Math.floor(Date.now() / 1000) + SYSADMIN_SESSION_MAX_AGE_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), "utf8").toString("base64url");
  const sig = createHmac("sha256", getSysAdminSessionSecret()).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifySysAdminSession(token: string | undefined): SysAdminSessionPayload | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expected = createHmac("sha256", getSysAdminSessionSecret()).update(encoded).digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<SysAdminSessionPayload>;
    if (
      parsed.kind !== "sysadmin" ||
      !parsed.sysadminId ||
      !parsed.username ||
      typeof parsed.sessionVersion !== "number" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (Date.now() > parsed.exp * 1000) return null;
    return parsed as SysAdminSessionPayload;
  } catch {
    return null;
  }
}

export function buildSysAdminSetCookieHeader(
  payload: Omit<SysAdminSessionPayload, "kind" | "exp">,
): string {
  const token = signSysAdminSession(payload);
  const parts = [
    `${SYSADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SYSADMIN_SESSION_MAX_AGE_SECONDS}`,
  ];
  if (process.env.NODE_ENV === "production") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildSysAdminClearCookieHeader(): string {
  const parts = [
    `${SYSADMIN_SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (process.env.NODE_ENV === "production") {
    parts.push("Secure");
  }
  return parts.join("; ");
}
