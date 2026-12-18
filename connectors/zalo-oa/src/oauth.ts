import { randomBytes } from "node:crypto";
import type { ImplementationMode } from "@connector-platform/connector-core";
import { DEFAULT_KEY_VERSION, decryptSecret, encryptSecret } from "@connector-platform/credentials";
import {
  acquireConnectionTokenLock,
  getConnectionCredentials,
  insertAuditLog,
  updateConnectionCredentials,
  updateConnectionStatus,
  withTenantTransaction,
  type Pool,
} from "@connector-platform/database";
import {
  ZALO_OAUTH_V4_TOKEN_URL,
  ZaloTokenRevokedError,
  type ZaloOAuthTokenResponse,
} from "./types.js";

export type ZaloOAuthPostFn = (
  url: string,
  options: {
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
  },
) => Promise<{ status: number; json: Record<string, unknown> }>;

export interface ZaloOAuthClientOptions {
  implementationMode?: ImplementationMode;
  timeoutMs?: number;
  httpPost?: ZaloOAuthPostFn;
}

async function defaultOAuthPost(
  url: string,
  options: { headers: Record<string, string>; body: string; timeoutMs: number },
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: "POST",
    headers: options.headers,
    body: options.body,
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

/**
 * Zalo OAuth v4 Client (Authorization Code Exchange & Single-Use Refresh Token Rotation)
 * Spec V2.0 Section 5 & Section 10.3.
 */
export class ZaloOAuthClient {
  private readonly implementationMode: ImplementationMode;
  private readonly timeoutMs: number;
  private readonly httpPost?: ZaloOAuthPostFn;

  constructor(options: ZaloOAuthClientOptions = {}) {
    this.implementationMode = options.implementationMode ?? "SIMULATED";
    this.timeoutMs = options.timeoutMs ?? Number(process.env.OUTBOUND_TIMEOUT_MS ?? 15_000);
    this.httpPost = options.httpPost;
  }

  async exchangeAuthorizationCode(input: {
    code: string;
    appId: string;
    secretKey: string;
    codeVerifier?: string;
  }): Promise<ZaloOAuthTokenResponse> {
    if (this.implementationMode === "SIMULATED" && !this.httpPost) {
      return {
        access_token: `sim_zalo_at_${randomBytes(16).toString("hex")}`,
        refresh_token: `sim_zalo_rt_${randomBytes(16).toString("hex")}`,
        expires_in: 90_000, // 25 hours (Zalo OA v4 standard)
        simulated: true,
      };
    }

    const params = new URLSearchParams({
      code: input.code,
      app_id: input.appId,
      grant_type: "authorization_code",
      ...(input.codeVerifier ? { code_verifier: input.codeVerifier } : {}),
    });

    const postFn = this.httpPost ?? defaultOAuthPost;
    const { status, json } = await postFn(ZALO_OAUTH_V4_TOKEN_URL, {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        secret_key: input.secretKey,
      },
      body: params.toString(),
      timeoutMs: this.timeoutMs,
    });

    return this.parseTokenResponse(status, json);
  }

  async refreshAccessToken(input: {
    refreshToken: string;
    appId: string;
    secretKey: string;
  }): Promise<ZaloOAuthTokenResponse> {
    if (this.implementationMode === "SIMULATED" && !this.httpPost) {
      return {
        access_token: `sim_zalo_at_${randomBytes(16).toString("hex")}`,
        refresh_token: `sim_zalo_rt_${randomBytes(16).toString("hex")}`,
        expires_in: 90_000,
        simulated: true,
      };
    }

    const params = new URLSearchParams({
      refresh_token: input.refreshToken,
      app_id: input.appId,
      grant_type: "refresh_token",
    });

    const postFn = this.httpPost ?? defaultOAuthPost;
    const { status, json } = await postFn(ZALO_OAUTH_V4_TOKEN_URL, {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        secret_key: input.secretKey,
      },
      body: params.toString(),
      timeoutMs: this.timeoutMs,
    });

    return this.parseTokenResponse(status, json);
  }

  private parseTokenResponse(
    status: number,
    json: Record<string, unknown>,
  ): ZaloOAuthTokenResponse {
    if (status >= 400 || json.error !== undefined) {
      const errCode = typeof json.error === "number" ? json.error : status;
      const errDesc = String(json.error_description ?? json.error_name ?? "OAuth v4 failed");
      throw new ZaloTokenRevokedError(errCode, `Zalo OAuth v4 error (${errCode}): ${errDesc}`);
    }

    if (typeof json.access_token !== "string" || typeof json.refresh_token !== "string") {
      throw new Error("Zalo OAuth v4 response missing access_token or refresh_token.");
    }

    return {
      access_token: json.access_token,
      refresh_token: json.refresh_token,
      expires_in: Number(json.expires_in ?? 90_000),
    };
  }
}

export interface AtomicRefreshInput {
  pool: Pool;
  oauthClient: ZaloOAuthClient;
  tenantId: string;
  connectionId: string;
  appId: string;
  secretKey: string;
  masterEncryptionKey: string;
  encryptionKeyVersion?: string;
  /**
   * Minimum remaining lifetime (ms) under which token will be refreshed.
   * Prevents double-rotation when two callers race on a single-use refresh token.
   */
  minRemainingLifetimeMs?: number;
  correlationId?: string;
  enforceAppRole?: boolean;
}

export interface AtomicRefreshResult {
  rotated: boolean;
  accessToken: string;
  tokenExpiresAt: Date;
}

/**
 * Atomic Single-Use Refresh Token Rotation for Zalo OAuth v4 (Spec Section 10.3):
 * Wraps the entire check-refresh-persist cycle inside an explicit tenant transaction
 * protected by `pg_advisory_xact_lock(hashtext('conn_token_' || connection_id))`.
 * If a concurrent caller already rotated the token while waiting for the lock,
 * returns the fresh token without reusing the invalidated single-use refresh token!
 */
export async function rotateZaloRefreshTokenAtomic(
  input: AtomicRefreshInput,
): Promise<AtomicRefreshResult> {
  const keyVersion = input.encryptionKeyVersion ?? DEFAULT_KEY_VERSION;
  const minRemainingMs = input.minRemainingLifetimeMs ?? 5 * 60 * 1000; // 5 minutes buffer

  return withTenantTransaction(
    input.pool,
    input.tenantId,
    async (client) => {
      // Acquire transaction-scoped advisory lock per connection_id
      await acquireConnectionTokenLock(client, input.connectionId);

      const creds = await getConnectionCredentials(client, input.tenantId, input.connectionId);
      if (!creds || !creds.encrypted_refresh_token) {
        throw new Error(`No refresh token stored for connection '${input.connectionId}'.`);
      }

      // Double-checked locking: if another transaction just rotated it, reuse the fresh token
      if (
        creds.token_expires_at &&
        new Date(creds.token_expires_at).getTime() - Date.now() > minRemainingMs
      ) {
        const freshAccess = decryptSecret(
          creds.encrypted_access_token,
          input.masterEncryptionKey,
          creds.encryption_key_version,
          input.connectionId,
        );
        return {
          rotated: false,
          accessToken: freshAccess,
          tokenExpiresAt: new Date(creds.token_expires_at),
        };
      }

      const currentRefresh = decryptSecret(
        creds.encrypted_refresh_token,
        input.masterEncryptionKey,
        creds.encryption_key_version,
        input.connectionId,
      );

      let tokens: ZaloOAuthTokenResponse;
      try {
        tokens = await input.oauthClient.refreshAccessToken({
          refreshToken: currentRefresh,
          appId: input.appId,
          secretKey: input.secretKey,
        });
      } catch (error) {
        if (error instanceof ZaloTokenRevokedError) {
          await updateConnectionStatus(
            client,
            input.tenantId,
            input.connectionId,
            "reauthorization_required",
          );
        }
        throw error;
      }

      const tokenExpiresAt = new Date(Date.now() + tokens.expires_in * 1000);
      const encAccess = encryptSecret(
        tokens.access_token,
        input.masterEncryptionKey,
        keyVersion,
        input.connectionId,
      );
      const encRefresh = encryptSecret(
        tokens.refresh_token,
        input.masterEncryptionKey,
        keyVersion,
        input.connectionId,
      );

      await updateConnectionCredentials(client, {
        tenantId: input.tenantId,
        connectionId: input.connectionId,
        encryptedAccessToken: encAccess.ciphertext,
        encryptedRefreshToken: encRefresh.ciphertext,
        tokenExpiresAt,
        encryptionKeyVersion: keyVersion,
      });

      await insertAuditLog(client, {
        tenantId: input.tenantId,
        actorType: "system",
        actorId: "zalo-oauth-rotator",
        action: "connection.token_rotated",
        resourceType: "connection",
        resourceId: input.connectionId,
        changes: {
          simulated: tokens.simulated ?? false,
          token_expires_at: tokenExpiresAt.toISOString(),
        },
        correlationId: input.correlationId ?? null,
      });

      return {
        rotated: true,
        accessToken: tokens.access_token,
        tokenExpiresAt,
      };
    },
    { enforceAppRole: input.enforceAppRole },
  );
}
