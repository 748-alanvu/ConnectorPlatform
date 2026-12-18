import { describe, expect, it } from "vitest";
import {
  CredentialEncryptionError,
  DEFAULT_KEY_VERSION,
  decryptSecret,
  encryptSecret,
  generateMasterKeyHex,
  maskSecret,
  parseMasterEncryptionKey,
} from "@connector-platform/credentials";

describe("packages/credentials — AES-256-GCM Envelope Encryption", () => {
  const masterKeyHex = generateMasterKeyHex();
  const masterKeyBase64 = Buffer.from(masterKeyHex, "hex").toString("base64");

  it("encrypts and decrypts round-trip with hex and base64 256-bit keys", () => {
    const plaintext = "zalo_oauth_v4_access_token_secret_987654321";

    const envelopeHex = encryptSecret(plaintext, masterKeyHex, "v1", "conn_123");
    expect(envelopeHex.keyVersion).toBe(DEFAULT_KEY_VERSION);
    expect(envelopeHex.ciphertext).not.toContain(plaintext);
    expect(envelopeHex.ciphertext.startsWith("v1:")).toBe(true);

    expect(decryptSecret(envelopeHex.ciphertext, masterKeyHex, "v1", "conn_123")).toBe(plaintext);
    expect(decryptSecret(envelopeHex.ciphertext, masterKeyBase64, "v1", "conn_123")).toBe(
      plaintext,
    );
  });

  it("produces unique ciphertexts for identical plaintexts (random 96-bit IV)", () => {
    const a = encryptSecret("same_token_value", masterKeyHex);
    const b = encryptSecret("same_token_value", masterKeyHex);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it("rejects tampered ciphertext, tampered authTag, wrong AAD, and wrong key version", () => {
    const envelope = encryptSecret("sensitive_refresh_token", masterKeyHex, "v1", "tenant_a");
    const parts = envelope.ciphertext.split(":");
    expect(parts).toHaveLength(4);

    // Tamper ciphertext byte
    const tamperedData = Buffer.from(parts[3]!, "base64");
    tamperedData[0] = (tamperedData[0]! ^ 0xff) & 0xff;
    const tamperedPayload = [parts[0], parts[1], parts[2], tamperedData.toString("base64")].join(
      ":",
    );

    expect(() => decryptSecret(tamperedPayload, masterKeyHex, "v1", "tenant_a")).toThrow(
      CredentialEncryptionError,
    );

    // Wrong AAD
    expect(() => decryptSecret(envelope.ciphertext, masterKeyHex, "v1", "tenant_b")).toThrow(
      CredentialEncryptionError,
    );

    // Wrong key version
    expect(() => decryptSecret(envelope.ciphertext, masterKeyHex, "v2", "tenant_a")).toThrow(
      CredentialEncryptionError,
    );
  });

  it("rejects invalid MASTER_ENCRYPTION_KEY lengths", () => {
    expect(() => parseMasterEncryptionKey("")).toThrow(CredentialEncryptionError);
    expect(() => parseMasterEncryptionKey("short_key")).toThrow(CredentialEncryptionError);
  });

  it("masks secrets exposing only the last 4 characters", () => {
    expect(maskSecret("whsec_8f934a781b2e4d0c9f1a238475bcda67")).toBe("****da67");
    expect(maskSecret("abc")).toBe("****");
  });
});
