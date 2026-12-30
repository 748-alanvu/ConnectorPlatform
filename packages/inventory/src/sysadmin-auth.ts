import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const DEFAULT_SYSADMIN_ID = "00000000-0000-0000-0000-000000000901";
export const DEFAULT_SYSADMIN_USERNAME = "sysadmin";

/**
 * Salted scrypt hash for the default initial SysAdmin password (never stored in plain text).
 * Parameters: N=16384, r=8, p=1, keylen=64.
 */
export const DEFAULT_SYSADMIN_PASSWORD_HASH =
  "scrypt$8abf78f775bf27a3c388317c035afa99$999155b1950e2a6f09e951b5534db5d8f7163f0ee53f3ed8bc0deda24d7dfeeb71997e4858ce6575792d5cc7c787c70a3c2b4829b5e2999ece28be4ec37a4d51";

const SCRYPT_KEYLEN = 64;
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 } as const;

export function hashSysAdminPassword(plainPassword: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(plainPassword, salt, SCRYPT_KEYLEN, SCRYPT_OPTS).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifySysAdminPassword(plainPassword: string, storedHash: string): boolean {
  if (!plainPassword || !storedHash) return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  try {
    const derived = scryptSync(plainPassword, salt, SCRYPT_KEYLEN, SCRYPT_OPTS);
    const expected = Buffer.from(expectedHex, "hex");
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}
