import type { SimulatedWebhookEvent } from "./generators.js";

export interface DispatchTransportResult {
  statusCode: number;
  body: Record<string, unknown> | string;
}

export type SimulatorDispatchTransport = (
  event: SimulatedWebhookEvent,
) => Promise<DispatchTransportResult>;

export interface DispatchedEventOutcome {
  index: number;
  provider: string;
  event_kind: string;
  signature_mode: string;
  expected_valid: boolean;
  status_code: number;
  accepted: boolean;
  duplicate: boolean;
  latency_ms: number;
}

export interface SimulatorDispatchSummary {
  total: number;
  accepted: number;
  rejected: number;
  duplicates: number;
  errors: number;
  latency_ms_p95: number;
  results: DispatchedEventOutcome[];
}

export function createHttpSimulatorTransport(
  targetBaseUrl: string,
  timeoutMs = 10_000,
): SimulatorDispatchTransport {
  const normalizedBase = targetBaseUrl.replace(/\/+$/, "");
  return async (event: SimulatedWebhookEvent): Promise<DispatchTransportResult> => {
    const url = `${normalizedBase}/webhooks/${event.provider}`;
    const response = await fetch(url, {
      method: "POST",
      headers: event.headers,
      body: new Uint8Array(event.rawBody),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text().catch(() => "");
    let body: Record<string, unknown> | string = text;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // keep raw text
    }
    return { statusCode: response.status, body };
  };
}

export function computePercentile(sortedValues: number[], percentile: number): number {
  if (sortedValues.length === 0) {
    return 0;
  }
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sortedValues.length) - 1),
  );
  return Number((sortedValues[index] ?? 0).toFixed(2));
}

/**
 * Dispatches simulated events sequentially (friendly to Oracle VM 1 OCPU / 1 GB RAM)
 * and computes exact acceptance, rejection, duplicate, and p95 latency metrics.
 */
export async function dispatchSimulatedBatch(
  events: readonly SimulatedWebhookEvent[],
  transport: SimulatorDispatchTransport,
): Promise<SimulatorDispatchSummary> {
  const results: DispatchedEventOutcome[] = [];
  const latencies: number[] = [];

  let accepted = 0;
  let rejected = 0;
  let duplicates = 0;
  let errors = 0;

  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    const started = performance.now();
    try {
      const res = await transport(event);
      const latencyMs = Number((performance.now() - started).toFixed(2));
      latencies.push(latencyMs);

      const isAccepted = res.statusCode >= 200 && res.statusCode < 300;
      const isDuplicate =
        isAccepted &&
        typeof res.body === "object" &&
        res.body !== null &&
        (res.body as { duplicate?: unknown }).duplicate === true;

      if (isAccepted) {
        accepted += 1;
        if (isDuplicate) duplicates += 1;
      } else if (res.statusCode === 401 || res.statusCode === 403) {
        rejected += 1;
      } else {
        errors += 1;
      }

      results.push({
        index: i + 1,
        provider: event.provider,
        event_kind: event.eventKind,
        signature_mode: event.signatureMode,
        expected_valid: event.signatureValid,
        status_code: res.statusCode,
        accepted: isAccepted,
        duplicate: isDuplicate,
        latency_ms: latencyMs,
      });
    } catch {
      const latencyMs = Number((performance.now() - started).toFixed(2));
      latencies.push(latencyMs);
      errors += 1;
      results.push({
        index: i + 1,
        provider: event.provider,
        event_kind: event.eventKind,
        signature_mode: event.signatureMode,
        expected_valid: event.signatureValid,
        status_code: 0,
        accepted: false,
        duplicate: false,
        latency_ms: latencyMs,
      });
    }
  }

  latencies.sort((a, b) => a - b);

  return {
    total: events.length,
    accepted,
    rejected,
    duplicates,
    errors,
    latency_ms_p95: computePercentile(latencies, 95),
    results,
  };
}
