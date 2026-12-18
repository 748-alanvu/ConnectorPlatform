import { describe, expect, it } from "vitest";
import {
  InMemoryRateLimiter,
  buildConnectorServer,
} from "../../apps/api/src/index.js";

describe("Unit: Phase 8 In-Memory Per-Tenant Rate Limiter & Memory Bound", () => {
  it("enforces per-tenant isolation, emits Retry-After, and resets cleanly after window", () => {
    const limiter = new InMemoryRateLimiter({
      maxRequests: 3,
      windowMs: 10_000,
      maxBuckets: 100,
    });

    try {
      const t0 = 1_700_000_000_000;
      // Tenant A consumes 3 requests -> allowed
      expect(limiter.consume("tenant:A", t0).allowed).toBe(true);
      expect(limiter.consume("tenant:A", t0 + 100).allowed).toBe(true);
      const third = limiter.consume("tenant:A", t0 + 200);
      expect(third.allowed).toBe(true);
      expect(third.remaining).toBe(0);

      // 4th request for Tenant A -> blocked with Retry-After >= 1
      const fourth = limiter.consume("tenant:A", t0 + 300);
      expect(fourth.allowed).toBe(false);
      expect(fourth.retryAfterSec).toBeGreaterThanOrEqual(1);

      // Tenant B is completely unaffected by Tenant A hitting its limit
      const tenantB = limiter.consume("tenant:B", t0 + 300);
      expect(tenantB.allowed).toBe(true);
      expect(tenantB.remaining).toBe(2);

      // After window expires, Tenant A is allowed again and expired buckets sweep to 0
      const removed = limiter.sweepExpired(t0 + 10_500);
      expect(removed).toBe(2);
      expect(limiter.size()).toBe(0);

      const afterReset = limiter.consume("tenant:A", t0 + 10_500);
      expect(afterReset.allowed).toBe(true);
      expect(afterReset.remaining).toBe(2);
    } finally {
      limiter.dispose();
    }
  });

  it("caps bucket cardinality strictly at maxBuckets to guarantee zero unbounded RAM growth", () => {
    const limiter = new InMemoryRateLimiter({
      maxRequests: 10,
      windowMs: 60_000,
      maxBuckets: 100,
    });

    try {
      const now = 1_700_000_000_000;
      for (let i = 0; i < 500; i++) {
        limiter.consume(`ip:10.0.${Math.floor(i / 255)}.${i % 255}`, now + i);
      }
      expect(limiter.size()).toBeLessThanOrEqual(100);
    } finally {
      limiter.dispose();
    }
  });

  it("returns 429 RATE_LIMIT_EXCEEDED + Retry-After on webhook flood while keeping /healthz exempt", async () => {
    const app = buildConnectorServer({
      rateLimit: {
        enabled: true,
        windowMs: 60_000,
        maxRequests: 5,
        webhookMaxRequests: 2,
      },
    });

    try {
      // First 2 webhook hits are not rate-limited (return 400/401/503 from gateway, not 429)
      const r1 = await app.inject({ method: "POST", url: "/webhooks/zalo", payload: {} });
      const r2 = await app.inject({ method: "POST", url: "/webhooks/zalo", payload: {} });
      expect(r1.statusCode).not.toBe(429);
      expect(r2.statusCode).not.toBe(429);

      // 3rd webhook hit exceeds limit -> 429 RATE_LIMIT_EXCEEDED + Retry-After
      const r3 = await app.inject({ method: "POST", url: "/webhooks/zalo", payload: {} });
      expect(r3.statusCode).toBe(429);
      expect(Number(r3.headers["retry-after"])).toBeGreaterThanOrEqual(1);
      expect(r3.headers["x-ratelimit-limit"]).toBe("2");
      expect(r3.headers["x-ratelimit-remaining"]).toBe("0");
      expect((r3.json() as { error: { code: string } }).error.code).toBe("RATE_LIMIT_EXCEEDED");

      // /healthz remains 200 OK even when webhook ingress is throttled
      const health = await app.inject({ method: "GET", url: "/healthz" });
      expect(health.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
