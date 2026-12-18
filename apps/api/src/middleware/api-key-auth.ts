import type { FastifyReply, FastifyRequest } from "fastify";
import { hasRequiredScopes, hashApiKey } from "@connector-platform/auth";
import { createErrorEnvelope } from "@connector-platform/contracts";
import { resolveApiKeyAuthByHash, type Pool } from "@connector-platform/database";
import { generateCorrelationId } from "@connector-platform/observability";

export interface TenantAuthContext {
  tenantId: string;
  apiKeyId: string;
  scopes: string[];
}

declare module "fastify" {
  interface FastifyRequest {
    tenantAuth?: TenantAuthContext;
  }
}

export function createApiKeyAuthHook(options: {
  pool: Pool;
  enforceAppRole?: boolean;
  requiredScopes?: readonly string[];
}) {
  return async function apiKeyAuthPreHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const correlationId = generateCorrelationId("auth");
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      await reply
        .code(401)
        .send(
          createErrorEnvelope(
            "UNAUTHORIZED",
            "Missing or malformed Authorization: Bearer <tenant_api_key> header.",
            correlationId,
          ),
        );
      return;
    }

    const rawKey = authHeader.slice("Bearer ".length).trim();
    if (!rawKey) {
      await reply
        .code(401)
        .send(createErrorEnvelope("UNAUTHORIZED", "API key must not be empty.", correlationId));
      return;
    }

    const keyHash = hashApiKey(rawKey);
    const resolved = await resolveApiKeyAuthByHash(options.pool, keyHash, {
      enforceAppRole: options.enforceAppRole,
    });

    if (!resolved || resolved.status !== "active") {
      await reply
        .code(401)
        .send(createErrorEnvelope("UNAUTHORIZED", "Invalid or revoked API key.", correlationId));
      return;
    }

    if (resolved.expires_at && new Date(resolved.expires_at).getTime() <= Date.now()) {
      await reply
        .code(401)
        .send(createErrorEnvelope("API_KEY_EXPIRED", "API key has expired.", correlationId));
      return;
    }

    if (
      options.requiredScopes &&
      options.requiredScopes.length > 0 &&
      !hasRequiredScopes(resolved.scopes, options.requiredScopes)
    ) {
      await reply
        .code(403)
        .send(
          createErrorEnvelope(
            "INSUFFICIENT_SCOPE",
            "API key does not possess required scopes for this operation.",
            correlationId,
          ),
        );
      return;
    }

    request.tenantAuth = {
      tenantId: resolved.tenant_id,
      apiKeyId: resolved.api_key_id,
      scopes: resolved.scopes,
    };
  };
}
