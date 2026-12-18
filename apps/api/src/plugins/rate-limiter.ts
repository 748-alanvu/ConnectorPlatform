import type { FastifyReply, FastifyRequest } from "fastify";
import { createErrorEnvelope } from "@connector-platform/contracts";
import { generateCorrelationId } from "@connector-platform/observability";

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtUnixSec: number;
  retryAfterSec: number;
}

interface RateBucket {
  count: number;
  resetAtMs: number;
}

export interface InMemoryRateLimiterOptions {
  maxRequests: number;
  windowMs: number;
  maxBuckets?: number;
  sweepIntervalMs?: number;
}

/**
 * Lightweight, bounded in-memory Fixed-Window Rate Limiter (Zero Redis, safe for 1 GB RAM VM).
 * Automatically sweeps expired buckets and caps map cardinality (`maxBuckets`) to prevent memory leaks.
 */
export class InMemoryRateLimiter {
  private readonly buckets = new Map<string, RateBucket>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxBuckets: number;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: InMemoryRateLimiterOptions) {
    this.maxRequests = Math.max(1, Math.floor(options.maxRequests));
    this.windowMs = Math.max(100, Math.floor(options.windowMs));
    this.maxBuckets = Math.max(100, Math.floor(options.maxBuckets ?? 10_000));

    const sweepIntervalMs = Math.max(1_000, Math.floor(options.sweepIntervalMs ?? Math.min(this.windowMs, 30_000)));
    this.sweepTimer = setInterval(() => {
      this.sweepExpired();
    }, sweepIntervalMs);
    this.sweepTimer.unref();
  }

  public consume(key: string, nowMs = Date.now()): RateLimitDecision {
    const existing = this.buckets.get(key);

    if (!existing || existing.resetAtMs <= nowMs) {
      // Opportunistic sweep & hard cardinality cap before inserting a new bucket
      if (this.buckets.size >= this.maxBuckets) {
        this.sweepExpired(nowMs);
        if (this.buckets.size >= this.maxBuckets) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) {
            this.buckets.delete(oldestKey);
          }
        }
      }

      const resetAtMs = nowMs + this.windowMs;
      this.buckets.set(key, { count: 1, resetAtMs });
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - 1),
        resetAtUnixSec: Math.ceil(resetAtMs / 1000),
        retryAfterSec: 0,
      };
    }

    existing.count += 1;
    // Refresh insertion order for approximate LRU eviction
    this.buckets.delete(key);
    this.buckets.set(key, existing);

    const remaining = Math.max(0, this.maxRequests - existing.count);
    const resetAtUnixSec = Math.ceil(existing.resetAtMs / 1000);

    if (existing.count > this.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000));
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetAtUnixSec,
        retryAfterSec,
      };
    }

    return {
      allowed: true,
      limit: this.maxRequests,
      remaining,
      resetAtUnixSec,
      retryAfterSec: 0,
    };
  }

  public sweepExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.resetAtMs <= nowMs) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public size(): number {
    return this.buckets.size;
  }

  public clear(): void {
    this.buckets.clear();
  }

  public dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.buckets.clear();
  }
}

export function applyRateLimitHeaders(reply: FastifyReply, decision: RateLimitDecision): void {
  reply.header("X-RateLimit-Limit", String(decision.limit));
  reply.header("X-RateLimit-Remaining", String(decision.remaining));
  reply.header("X-RateLimit-Reset", String(decision.resetAtUnixSec));
  if (!decision.allowed) {
    reply.header("Retry-After", String(decision.retryAfterSec));
  }
}

export function createTenantRateLimitHook(limiter: InMemoryRateLimiter) {
  return async function tenantRateLimitPreHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const key = request.tenantAuth?.tenantId
      ? `tenant:${request.tenantAuth.tenantId}`
      : `ip:${request.ip}`;
    const decision = limiter.consume(key);
    applyRateLimitHeaders(reply, decision);

    if (!decision.allowed) {
      const correlationId = generateCorrelationId("rl");
      await reply
        .code(429)
        .send(
          createErrorEnvelope(
            "RATE_LIMIT_EXCEEDED",
            "Too many requests for this tenant. Respect the Retry-After header before retrying.",
            correlationId,
          ),
        );
    }
  };
}

export function createWebhookIngressRateLimitHook(limiter: InMemoryRateLimiter) {
  return async function webhookRateLimitOnRequest(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    if (!request.url.startsWith("/webhooks/")) {
      return;
    }
    const decision = limiter.consume(`webhook_ip:${request.ip}`);
    applyRateLimitHeaders(reply, decision);

    if (!decision.allowed) {
      const correlationId = generateCorrelationId("rl");
      await reply
        .code(429)
        .send(
          createErrorEnvelope(
            "RATE_LIMIT_EXCEEDED",
            "Webhook ingress rate limit exceeded. Respect the Retry-After header.",
            correlationId,
          ),
        );
    }
  };
}
