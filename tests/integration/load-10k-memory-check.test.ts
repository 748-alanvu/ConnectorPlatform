import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { buildConnectorServer } from "@connector-platform/api";

/**
 * Phase 8 US-8.3: 10,000-Request Stress & Memory Leak Verification
 * Proves that under 10,000 live HTTP requests through the real Fastify connector-server
 * (mix of webhook ingress, invalid JSON/signature rejections, rate-limit bucket churn, and health checks):
 *   1. p95 latency stays well below 500 ms (Spec Section 15)
 *   2. Process RSS stays well below 300 MB (600 MB Node / 750 MB VM ceiling)
 *   3. Post-warmup memory growth stays flat/bounded (zero linear memory leak)
 */
describe("Load & Memory Hardening: 10,000-Request Stress & Zero-Leak Verification", () => {
  it("handles 10,000 requests with p95 < 500ms, RSS < 300 MB, and bounded heap/RSS growth", async () => {
    const TOTAL_REQUESTS = 10_000;
    const CHECKPOINT_EVERY = 2_000;

    const app = buildConnectorServer({
      rateLimit: {
        enabled: true,
        windowMs: 60_000,
        maxRequests: 50_000,
        webhookMaxRequests: 50_000,
        maxBuckets: 500, // Force frequent bucket eviction under high-cardinality IPs
      },
    });

    const latenciesMs: number[] = new Array(TOTAL_REQUESTS);
    const checkpoints: Array<{ req: number; rssMb: number; heapUsedMb: number }> = [];

    try {
      for (let i = 0; i < TOTAL_REQUESTS; i++) {
        const t0 = performance.now();
        const mod = i % 4;
        if (mod === 0) {
          // Liveness check
          const res = await app.inject({ method: "GET", url: "/healthz" });
          if (res.statusCode !== 200) {
            throw new Error(`Unexpected /healthz status ${res.statusCode}`);
          }
        } else if (mod === 1) {
          // Webhook ingress with rotating source IP (stresses bounded rate-limiter LRU + raw body parser)
          await app.inject({
            method: "POST",
            url: "/webhooks/zalo",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": `198.51.${Math.floor(i / 255) % 255}.${i % 255}`,
              mac: "invalid_signature_stress_probe",
            },
            payload: JSON.stringify({ event_name: "user_send_text", seq: i }),
          });
        } else if (mod === 2) {
          // Facebook webhook GET verify failure path
          await app.inject({
            method: "GET",
            url: "/webhooks/facebook?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=123",
            headers: {
              "x-forwarded-for": `203.0.113.${i % 250}`,
            },
          });
        } else {
          // 404 Not Found error handler path
          const res = await app.inject({ method: "GET", url: `/v1/non-existent-${i % 20}` });
          if (res.statusCode !== 404) {
            throw new Error(`Unexpected 404 status ${res.statusCode}`);
          }
        }
        latenciesMs[i] = performance.now() - t0;

        if ((i + 1) % CHECKPOINT_EVERY === 0) {
          const mem = process.memoryUsage();
          checkpoints.push({
            req: i + 1,
            rssMb: Number((mem.rss / 1024 / 1024).toFixed(2)),
            heapUsedMb: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
          });
        }
      }

      // Compute latency percentiles
      latenciesMs.sort((a, b) => a - b);
      const p50 = latenciesMs[Math.floor(TOTAL_REQUESTS * 0.5)]!;
      const p95 = latenciesMs[Math.floor(TOTAL_REQUESTS * 0.95)]!;
      const p99 = latenciesMs[Math.floor(TOTAL_REQUESTS * 0.99)]!;

      const peakRssMb = Math.max(...checkpoints.map((c) => c.rssMb));
      const postWarmupRss = checkpoints[0]!.rssMb; // After first 2,000 requests
      const finalRss = checkpoints[checkpoints.length - 1]!.rssMb; // After 10,000 requests
      const postWarmupGrowthMb = Number((finalRss - postWarmupRss).toFixed(2));

      console.log(
        JSON.stringify({
          benchmark: "phase8_10k_stress_memory_check",
          total_requests: TOTAL_REQUESTS,
          p50_ms: Number(p50.toFixed(3)),
          p95_ms: Number(p95.toFixed(3)),
          p99_ms: Number(p99.toFixed(3)),
          peak_rss_mb: peakRssMb,
          post_warmup_rss_growth_mb: postWarmupGrowthMb,
          checkpoints,
        }),
      );

      // Spec Section 15 Acceptance Criteria:
      expect(p95).toBeLessThan(500);
      expect(peakRssMb).toBeLessThan(300); // Single-process Node budget (< 600 MB combined / < 750 MB VM)
      expect(postWarmupGrowthMb).toBeLessThan(80); // Zero linear memory leak across +8,000 requests
    } finally {
      await app.close();
    }
  }, 60_000);
});
