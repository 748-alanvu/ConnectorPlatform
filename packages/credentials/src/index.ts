import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH_BYTES = 12; // NIST recommended 96-bit IV for GCM
const AUTH_TAG_LENGTH_BYTES = 16;
const REQUIRED_KEY_BYTES = 32;

export const DEFAULT_KEY_VERSION = "v1";

export interface EncryptedEnvelope {
  ciphertext: string;
  keyVersion: string;
}

export class CredentialEncryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialEncryptionError";
  }
}

/**
 * Parses MASTER_ENCRYPTION_KEY from either 64-char hex or base64 encoding into a 32-byte Buffer.
 */
export function parseMasterEncryptionKey(rawKey: string): Buffer {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new CredentialEncryptionError("MASTER_ENCRYPTION_KEY must not be empty.");
  }

  let keyBuffer: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    keyBuffer = Buffer.from(trimmed, "hex");
  } else {
    keyBuffer = Buffer.from(trimmed, "base64");
  }

  if (keyBuffer.length !== REQUIRED_KEY_BYTES) {
    throw new CredentialEncryptionError(
      `MASTER_ENCRYPTION_KEY must decode to exactly ${REQUIRED_KEY_BYTES} bytes (got ${keyBuffer.length}).`,
    );
  }

  return keyBuffer;
}

/**
 * Encrypts sensitive credential strings (access_token, refresh_token, webhook_secret, signing_secret)
 * using AES-256-GCM. Format: "<version>:<iv_b64>:<authTag_b64>:<ciphertext_b64>"
 */
export function encryptSecret(
  plaintext: string,
  masterKey: string | Buffer,
  keyVersion = DEFAULT_KEY_VERSION,
  aad?: string,
): EncryptedEnvelope {
  if (!plaintext) {
    throw new CredentialEncryptionError("Plaintext secret must not be empty.");
  }
  if (!keyVersion || keyVersion.includes(":")) {
    throw new CredentialEncryptionError("Invalid encryption_key_version format.");
  }

  const key = typeof masterKey === "string" ? parseMasterEncryptionKey(masterKey) : masterKey;
  if (key.length !== REQUIRED_KEY_BYTES) {
    throw new CredentialEncryptionError(`Encryption key must be ${REQUIRED_KEY_BYTES} bytes.`);
  }

  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH_BYTES,
  });

  if (aad) {
    cipher.setAAD(Buffer.from(aad, "utf8"));
  }

  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const packed = [
    keyVersion,
    iv.toString("base64"),
    authTag.toString("base64"),
    encrypted.toString("base64"),
  ].join(":");

  return {
    ciphertext: packed,
    keyVersion,
  };
}

/**
 * Decrypts AES-256-GCM packed ciphertext and validates integrity via auth tag.
 */
export function decryptSecret(
  packedCiphertext: string,
  masterKey: string | Buffer,
  expectedKeyVersion?: string,
  aad?: string,
): string {
  const parts = packedCiphertext.split(":");
  if (parts.length !== 4) {
    throw new CredentialEncryptionError("Malformed encrypted credential payload.");
  }

  const [version, ivB64, authTagB64, dataB64] = parts as [string, string, string, string];
  if (expectedKeyVersion && version !== expectedKeyVersion) {
    throw new CredentialEncryptionError(
      `Encryption key version mismatch: expected '${expectedKeyVersion}', got '${version}'.`,
    );
  }

  const key = typeof masterKey === "string" ? parseMasterEncryptionKey(masterKey) : masterKey;
  if (key.length !== REQUIRED_KEY_BYTES) {
    throw new CredentialEncryptionError(`Encryption key must be ${REQUIRED_KEY_BYTES} bytes.`);
  }

  const iv = Buffer.from(ivB64, "base64");
  const authTag = Buffer.from(authTagB64, "base64");
  const data = Buffer.from(dataB64, "base64");

  if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES) {
    throw new CredentialEncryptionError("Invalid IV or authentication tag length.");
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    if (aad) {
      decipher.setAAD(Buffer.from(aad, "utf8"));
    }
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
    return decrypted.toString("utf8");
  } catch {
    throw new CredentialEncryptionError(
      "Failed to decrypt credential: authentication tag verification failed.",
    );
  }
}

/**
 * Masks sensitive strings for Console display per Spec Section 10.3 (only last 4 chars visible).
 */
export function maskSecret(secret: string): string {
  if (!secret || secret.length <= 4) {
    return "****";
  }
  return `****${secret.slice(-4)}`;
}

export function generateMasterKeyHex(): string {
  return randomBytes(REQUIRED_KEY_BYTES).toString("hex");
}
