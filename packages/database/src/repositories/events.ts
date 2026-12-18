import type { PoolClient } from "pg";

export interface ProviderEventRow {
  id: string;
  tenant_id: string;
  connection_id: string | null;
  provider: string;
  provider_event_id: string | null;
  idempotency_fingerprint: string;
  raw_payload: Record<string, unknown>;
  headers: Record<string, unknown>;
  signature_status: string;
  status: string;
  schema_version: string;
  created_at: Date;
}

export interface InsertProviderEventInput {
  tenantId: string;
  connectionId: string | null;
  provider: string;
  providerEventId?: string | null;
  idempotencyFingerprint: string;
  rawPayload: Record<string, unknown>;
  headers: Record<string, unknown>;
  signatureStatus: "valid" | "invalid" | "skipped";
  schemaVersion?: string;
}

export interface InsertProviderEventResult {
  inserted: boolean;
  eventId: string | null;
}

/**
 * Layer-1 Ingestion Deduplication (Spec Section 9.2):
 * Enforces uniqueness on both (tenant_id, idempotency_fingerprint) and
 * (tenant_id, provider, provider_event_id) WHERE provider_event_id IS NOT NULL.
 */
export async function insertProviderEventIdempotent(
  client: PoolClient,
  input: InsertProviderEventInput,
): Promise<InsertProviderEventResult> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO provider_events (
       tenant_id, connection_id, provider, provider_event_id,
       idempotency_fingerprint, raw_payload, headers, signature_status, status, schema_version
     )
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, 'pending', $9)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      input.tenantId,
      input.connectionId,
      input.provider,
      input.providerEventId ?? null,
      input.idempotencyFingerprint,
      JSON.stringify(input.rawPayload),
      JSON.stringify(input.headers),
      input.signatureStatus,
      input.schemaVersion ?? "2.0",
    ],
  );

  const id = res.rows[0]?.id ?? null;
  return {
    inserted: id !== null,
    eventId: id,
  };
}

export async function getProviderEventById(
  client: PoolClient,
  tenantId: string,
  eventId: string,
): Promise<ProviderEventRow | null> {
  const res = await client.query<ProviderEventRow>(
    `SELECT id, tenant_id, connection_id, provider, provider_event_id,
            idempotency_fingerprint, raw_payload, headers, signature_status,
            status, schema_version, created_at
     FROM provider_events
     WHERE tenant_id = $1 AND id = $2`,
    [tenantId, eventId],
  );
  return res.rows[0] ?? null;
}

export async function markProviderEventStatus(
  client: PoolClient,
  tenantId: string,
  eventId: string,
  status: "pending" | "processed" | "failed",
): Promise<void> {
  await client.query(
    `UPDATE provider_events SET status = $3 WHERE tenant_id = $1 AND id = $2`,
    [tenantId, eventId, status],
  );
}

export interface CanonicalEventRow {
  id: string;
  tenant_id: string;
  event_type: string;
  correlation_id: string;
  parent_correlation_id: string | null;
  provider_event_id: string | null;
  payload: Record<string, unknown>;
  schema_version: string;
  created_at: Date;
}

export async function insertCanonicalEvent(
  client: PoolClient,
  input: {
    id?: string;
    tenantId: string;
    eventType: string;
    correlationId: string;
    parentCorrelationId?: string | null;
    providerEventId?: string | null;
    payload: Record<string, unknown>;
    schemaVersion?: string;
  },
): Promise<CanonicalEventRow> {
  const res = await client.query<CanonicalEventRow>(
    `INSERT INTO canonical_events (
       id, tenant_id, event_type, correlation_id, parent_correlation_id,
       provider_event_id, payload, schema_version
     )
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7::jsonb, $8)
     RETURNING id, tenant_id, event_type, correlation_id, parent_correlation_id,
               provider_event_id, payload, schema_version, created_at`,
    [
      input.id ?? null,
      input.tenantId,
      input.eventType,
      input.correlationId,
      input.parentCorrelationId ?? null,
      input.providerEventId ?? null,
      JSON.stringify(input.payload),
      input.schemaVersion ?? "2.0",
    ],
  );
  return res.rows[0]!;
}

export interface EventExplorerRow {
  provider_event_id: string;
  provider: string;
  external_event_id: string | null;
  signature_status: string;
  ingestion_status: string;
  raw_payload: Record<string, unknown>;
  created_at: Date;
  canonical_event_id: string | null;
  event_type: string | null;
  correlation_id: string | null;
  parent_correlation_id: string | null;
  canonical_payload: Record<string, unknown> | null;
}

export async function listEventsForExplorer(
  client: PoolClient,
  tenantId: string,
  filters: {
    provider?: string;
    correlationId?: string;
    limit: number;
  },
): Promise<EventExplorerRow[]> {
  const conditions: string[] = ["pe.tenant_id = $1"];
  const params: unknown[] = [tenantId];

  if (filters.provider) {
    params.push(filters.provider);
    conditions.push(`pe.provider = $${params.length}`);
  }
  if (filters.correlationId) {
    params.push(filters.correlationId);
    conditions.push(
      `(ce.correlation_id = $${params.length} OR ce.parent_correlation_id = $${params.length})`,
    );
  }

  params.push(filters.limit);
  const res = await client.query<EventExplorerRow>(
    `SELECT pe.id AS provider_event_id,
            pe.provider,
            pe.provider_event_id AS external_event_id,
            pe.signature_status,
            pe.status AS ingestion_status,
            pe.raw_payload,
            pe.created_at,
            ce.id AS canonical_event_id,
            ce.event_type,
            ce.correlation_id,
            ce.parent_correlation_id,
            ce.payload AS canonical_payload
     FROM provider_events pe
     LEFT JOIN canonical_events ce
       ON ce.provider_event_id = pe.id AND ce.tenant_id = pe.tenant_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY pe.created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function getEventPairById(
  client: PoolClient,
  tenantId: string,
  eventId: string,
): Promise<EventExplorerRow | null> {
  const res = await client.query<EventExplorerRow>(
    `SELECT pe.id AS provider_event_id,
            pe.provider,
            pe.provider_event_id AS external_event_id,
            pe.signature_status,
            pe.status AS ingestion_status,
            pe.raw_payload,
            pe.created_at,
            ce.id AS canonical_event_id,
            ce.event_type,
            ce.correlation_id,
            ce.parent_correlation_id,
            ce.payload AS canonical_payload
     FROM provider_events pe
     LEFT JOIN canonical_events ce
       ON ce.provider_event_id = pe.id AND ce.tenant_id = pe.tenant_id
     WHERE pe.tenant_id = $1 AND (pe.id = $2::uuid OR ce.id = $2::uuid)
     LIMIT 1`,
    [tenantId, eventId],
  );
  return res.rows[0] ?? null;
}

export interface TenantMetricsSummary {
  connections: {
    total: number;
    active: number;
    degraded: number;
    reauthorization_required: number;
    disconnected: number;
  };
  events_24h: {
    provider_events: number;
    canonical_events: number;
  };
  queue_and_dlq: {
    pending_deliveries: number;
    retrying_deliveries: number;
    open_dlq_jobs: number;
  };
}

export async function getTenantMetricsSummary(
  client: PoolClient,
  tenantId: string,
): Promise<TenantMetricsSummary> {
  const connRes = await client.query<{ status: string; cnt: string }>(
    `SELECT status, COUNT(*)::text AS cnt
     FROM connections WHERE tenant_id = $1 GROUP BY status`,
    [tenantId],
  );
  const counts = {
    total: 0,
    active: 0,
    degraded: 0,
    reauthorization_required: 0,
    disconnected: 0,
  };
  for (const row of connRes.rows) {
    const n = Number(row.cnt);
    counts.total += n;
    if (row.status === "active") counts.active = n;
    else if (row.status === "degraded") counts.degraded = n;
    else if (row.status === "reauthorization_required") counts.reauthorization_required = n;
    else if (row.status === "disconnected") counts.disconnected = n;
  }

  const evRes = await client.query<{ pe_cnt: string; ce_cnt: string }>(
    `SELECT
       (SELECT COUNT(*)::text FROM provider_events WHERE tenant_id = $1 AND created_at >= NOW() - INTERVAL '24 hours') AS pe_cnt,
       (SELECT COUNT(*)::text FROM canonical_events WHERE tenant_id = $1 AND created_at >= NOW() - INTERVAL '24 hours') AS ce_cnt`,
    [tenantId],
  );

  const qRes = await client.query<{ pending_cnt: string; retrying_cnt: string; dlq_cnt: string }>(
    `SELECT
       (SELECT COUNT(*)::text FROM webhook_deliveries WHERE tenant_id = $1 AND status = 'pending') AS pending_cnt,
       (SELECT COUNT(*)::text FROM webhook_deliveries WHERE tenant_id = $1 AND status = 'retrying') AS retrying_cnt,
       (SELECT COUNT(*)::text FROM dead_letter_jobs WHERE tenant_id = $1 AND status = 'open') AS dlq_cnt`,
    [tenantId],
  );

  return {
    connections: counts,
    events_24h: {
      provider_events: Number(evRes.rows[0]?.pe_cnt ?? 0),
      canonical_events: Number(evRes.rows[0]?.ce_cnt ?? 0),
    },
    queue_and_dlq: {
      pending_deliveries: Number(qRes.rows[0]?.pending_cnt ?? 0),
      retrying_deliveries: Number(qRes.rows[0]?.retrying_cnt ?? 0),
      open_dlq_jobs: Number(qRes.rows[0]?.dlq_cnt ?? 0),
    },
  };
}
