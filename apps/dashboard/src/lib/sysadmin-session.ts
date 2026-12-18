/**
 * SysAdmin Session Token Signer & Verifier (Edge + Node compatible via Web Crypto API).
 * Enforces DEC-012 & OQ-12: ONLY `actor_kind === "sysadmin"` may pass the `/admin/*` gate.
 * Business roles (including `Owner`) are strictly rejected.
 */

export const SYSADMIN_COOKIE_NAME = "cp_sysadmin_session" as const;

export interface SysAdminSessionPayload {
  actor_kind: "sysadmin";
  email: string;
  exp: number; // Unix seconds
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function hmacSha256(message: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return toBase64Url(new Uint8Array(sigBuffer));
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signSysAdminSessionToken(
  payload: SysAdminSessionPayload,
  secret: string,
): Promise<string> {
  if (payload.actor_kind !== "sysadmin") {
    throw new Error("Only actor_kind='sysadmin' can be issued an /admin session token.");
  }
  const encodedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const signature = await hmacSha256(encodedPayload, secret);
  return `${encodedPayload}.${signature}`;
}

export async function verifySysAdminSessionToken(
  token: string | undefined,
  secret: string,
  nowUnixSeconds = Math.floor(Date.now() / 1000),
): Promise<SysAdminSessionPayload | null> {
  if (!token || !secret) {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return null;
  }
  const [encodedPayload, providedSig] = parts as [string, string];
  const expectedSig = await hmacSha256(encodedPayload, secret);
  if (!constantTimeEquals(expectedSig, providedSig)) {
    return null;
  }

  try {
    const decoded = new TextDecoder().decode(fromBase64Url(encodedPayload));
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    if (
      parsed.actor_kind !== "sysadmin" ||
      typeof parsed.email !== "string" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (parsed.exp <= nowUnixSeconds) {
      return null;
    }
    return {
      actor_kind: "sysadmin",
      email: parsed.email,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export function getSysAdminSessionSecret(): string {
  return process.env.SYSADMIN_SESSION_SECRET ?? "dev_only_sysadmin_session_secret_change_me";
}
