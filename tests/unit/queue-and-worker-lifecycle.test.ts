import { describe, expect, it } from "vitest";
import {
  signConsumerWebhookPayload,
  verifyConsumerWebhookSignature,
} from "@connector-platform/contracts";
import { DEFAULT_QUEUE_NAME, InMemoryQueueClient } from "@connector-platform/queue";
import { ConnectorWorkerRuntime } from "@connector-platform/worker";

describe("Phase 2 Unit: Queue Visibility Timeout, Worker Graceful Shutdown & Consumer HMAC", () => {
  it("enforces visibility timeout, crash redelivery, nack delay, and ack removal", async () => {
    let fakeNow = 1_700_000_000_000;
    const queue = new InMemoryQueueClient(() => fakeNow);
    const tenantId = "11111111-1111-4111-8111-111111111111";

    const msgId = await queue.enqueue(DEFAULT_QUEUE_NAME, tenantId, {
      job_type: "ingest_provider_event",
      tenant_id: tenantId,
      provider_event_id: "evt_1",
      correlation_id: "corr_1",
    });
    expect(queue.size(DEFAULT_QUEUE_NAME)).toBe(1);

    // Dequeue locks job for 30s visibility timeout
    const batch1 = await queue.dequeue(DEFAULT_QUEUE_NAME, {
      visibilityTimeoutSeconds: 30,
      batchSize: 1,
    });
    expect(batch1).toHaveLength(1);
    expect(batch1[0]?.msgId).toBe(msgId);
    expect(batch1[0]?.readCount).toBe(1);

    // Second dequeue during visibility timeout returns empty
    const batch2 = await queue.dequeue(DEFAULT_QUEUE_NAME, {
      visibilityTimeoutSeconds: 30,
      batchSize: 1,
    });
    expect(batch2).toHaveLength(0);

    // Simulate worker crash (no ack) -> advance clock past 30s -> message becomes visible again
    fakeNow += 31_000;
    const recovered = await queue.dequeue(DEFAULT_QUEUE_NAME, {
      visibilityTimeoutSeconds: 30,
      batchSize: 1,
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.readCount).toBe(2);

    // Nack with 45s backoff delay
    await queue.nack(DEFAULT_QUEUE_NAME, msgId, 45);
    fakeNow += 10_000;
    expect(
      await queue.dequeue(DEFAULT_QUEUE_NAME, { visibilityTimeoutSeconds: 30, batchSize: 1 }),
    ).toHaveLength(0);

    fakeNow += 40_000;
    const retried = await queue.dequeue(DEFAULT_QUEUE_NAME, {
      visibilityTimeoutSeconds: 30,
      batchSize: 1,
    });
    expect(retried).toHaveLength(1);

    // Ack removes message permanently
    await queue.ack(DEFAULT_QUEUE_NAME, msgId);
    expect(queue.size(DEFAULT_QUEUE_NAME)).toBe(0);
  });

  it("awaits in-flight job completion during graceful shutdown (SIGTERM safety)", async () => {
    let jobStarted = false;
    let jobCompleted = false;

    const worker = new ConnectorWorkerRuntime({
      concurrency: 1,
      pollIntervalMs: 5,
      onTick: async () => {
        if (jobStarted) return false;
        jobStarted = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
        jobCompleted = true;
        return false;
      },
    });

    worker.start();
    // Wait until tick starts
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(jobStarted).toBe(true);
    expect(jobCompleted).toBe(false);

    // Stop must wait for the in-flight job to complete before resolving
    await worker.stop();
    expect(jobCompleted).toBe(true);
  });

  it("signs and verifies Consumer Outbound Webhooks with HMAC-SHA256 (v1=<hex>)", () => {
    const secret = "whsec_8f934a781b2e4d0c9f1a238475bcda67";
    const ts = 1765786530;
    const body = JSON.stringify({ event_type: "message.received", schema_version: "2.0" });

    const sig = signConsumerWebhookPayload(ts, body, secret);
    expect(sig.startsWith("v1=")).toBe(true);
    expect(verifyConsumerWebhookSignature(ts, body, secret, sig)).toBe(true);

    // Tampered body or timestamp must fail verification
    expect(verifyConsumerWebhookSignature(ts, `${body} `, secret, sig)).toBe(false);
    expect(verifyConsumerWebhookSignature(ts + 1, body, secret, sig)).toBe(false);
    expect(verifyConsumerWebhookSignature(ts, body, "wrong_secret", sig)).toBe(false);
  });
});
