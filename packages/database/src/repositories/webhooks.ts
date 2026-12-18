import type { PoolClient } from "pg";

export interface WebhookSubscriptionRow {
  id: string;
  tenant_id: string;
  target_url: string;
  encrypted_signing_secret: string;
  encryption_key_version: string;
  subscribed_events: string[];
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface WebhookDeliveryRow {
  id: string;
  tenant_id: string;
  subscription_id: string;
  canonical_event_id: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  next_retry_at: Date | null;
  last_status_code: number | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface WebhookDeliveryDispatchContext {
  delivery: WebhookDeliveryRow;
  target_url: string;
  encrypted_signing_secret: string;
  encryption_key_version: string;
  event_type: string;
  correlation_id: string;
  parent_correlation_id: string | null;
  event_payload: Record<string, unknown>;
}

export async function createWebhookSubscription(
  client: PoolClient,
  input: {
    id?: string;
    tenantId: string;
    targetUrl: string;
    encryptedSigningSecret: string;
    encryptionKeyVersion: string;
    subscribedEvents: string[];
  },
): Promise<WebhookSubscriptionRow> {
  const res = await client.query<WebhookSubscriptionRow>(
    `INSERT INTO webhook_subscriptions (
       id, tenant_id, target_url, encrypted_signing_secret, encryption_key_version, subscribed_events
     )
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6::text[])
     RETURNING id, tenant_id, target_url, encrypted_signing_secret, encryption_key_version,
               subscribed_events, is_active, created_at, updated_at`,
    [
      input.id ?? null,
      input.tenantId,
      input.targetUrl,
      input.encryptedSigningSecret,
      input.encryptionKeyVersion,
      input.subscribedEvents,
    ],
  );
  return res.rows[0]!;
}

export async function listWebhookSubscriptions(
  client: PoolClient,
  tenantId: string,
): Promise<WebhookSubscriptionRow[]> {
  const res = await client.query<WebhookSubscriptionRow>(
    `SELECT id, tenant_id, target_url, encrypted_signing_secret, encryption_key_version,
            subscribed_events, is_active, created_at, updated_at
     FROM webhook_subscriptions
     WHERE tenant_id = $1
     ORDER BY created_at DESC`,
    [tenantId],
  );
  return res.rows;
}

export async function findActiveSubscriptionsForEvent(
  client: PoolClient,
  tenantId: string,
  eventType: string,
): Promise<WebhookSubscriptionRow[]> {
  const res = await client.query<WebhookSubscriptionRow>(
    `SELECT id, tenant_id, target_url, encrypted_signing_secret, encryption_key_version,
            subscribed_events, is_active, created_at, updated_at
     FROM webhook_subscriptions
     WHERE tenant_id = $1 AND is_active = true AND $2 = ANY(subscribed_events)`,
    [tenantId, eventType],
  );
  return res.rows;
}

export async function createWebhookDelivery(
  client: PoolClient,
  input: {
    tenantId: string;
    subscriptionId: string;
    canonicalEventId: string;
    maxAttempts?: number;
  },
): Promise<WebhookDeliveryRow> {
  const res = await client.query<WebhookDeliveryRow>(
    `INSERT INTO webhook_deliveries (
       tenant_id, subscription_id, canonical_event_id, status, attempt_count, max_attempts
     )
     VALUES ($1, $2, $3, 'pending', 0, $4)
     RETURNING id, tenant_id, subscription_id, canonical_event_id, status,
               attempt_count, max_attempts, next_retry_at, last_status_code,
               last_error, created_at, updated_at`,
    [input.tenantId, input.subscriptionId, input.canonicalEventId, input.maxAttempts ?? 5],
  );
  return res.rows[0]!;
}

export async function getWebhookDeliveryWithContext(
  client: PoolClient,
  tenantId: string,
  deliveryId: string,
): Promise<WebhookDeliveryDispatchContext | null> {
  const res = await client.query<{
    id: string;
    tenant_id: string;
    subscription_id: string;
    canonical_event_id: string;
    status: string;
    attempt_count: number;
    max_attempts: number;
    next_retry_at: Date | null;
    last_status_code: number | null;
    last_error: string | null;
    created_at: Date;
    updated_at: Date;
    target_url: string;
    encrypted_signing_secret: string;
    encryption_key_version: string;
    event_type: string;
    correlation_id: string;
    parent_correlation_id: string | null;
    event_payload: Record<string, unknown>;
  }>(
    `SELECT d.id, d.tenant_id, d.subscription_id, d.canonical_event_id, d.status,
            d.attempt_count, d.max_attempts, d.next_retry_at, d.last_status_code,
            d.last_error, d.created_at, d.updated_at,
            s.target_url, s.encrypted_signing_secret, s.encryption_key_version,
            e.event_type, e.correlation_id, e.parent_correlation_id, e.payload AS event_payload
     FROM webhook_deliveries d
     JOIN webhook_subscriptions s ON s.id = d.subscription_id AND s.tenant_id = d.tenant_id
     JOIN canonical_events e ON e.id = d.canonical_event_id AND e.tenant_id = d.tenant_id
     WHERE d.tenant_id = $1 AND d.id = $2`,
    [tenantId, deliveryId],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    delivery: {
      id: row.id,
      tenant_id: row.tenant_id,
      subscription_id: row.subscription_id,
      canonical_event_id: row.canonical_event_id,
      status: row.status,
      attempt_count: row.attempt_count,
      max_attempts: row.max_attempts,
      next_retry_at: row.next_retry_at,
      last_status_code: row.last_status_code,
      last_error: row.last_error,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
    target_url: row.target_url,
    encrypted_signing_secret: row.encrypted_signing_secret,
    encryption_key_version: row.encryption_key_version,
    event_type: row.event_type,
    correlation_id: row.correlation_id,
    parent_correlation_id: row.parent_correlation_id,
    event_payload: row.event_payload,
  };
}

export async function updateWebhookDeliveryResult(
  client: PoolClient,
  input: {
    tenantId: string;
    deliveryId: string;
    status: "delivered" | "retrying" | "failed";
    attemptCount: number;
    nextRetryAt?: Date | null;
    lastStatusCode?: number | null;
    lastError?: string | null;
  },
): Promise<void> {
  await client.query(
    `UPDATE webhook_deliveries
     SET status = $3,
         attempt_count = $4,
         next_retry_at = $5,
         last_status_code = $6,
         last_error = $7,
         updated_at = NOW()
     WHERE tenant_id = $1 AND id = $2`,
    [
      input.tenantId,
      input.deliveryId,
      input.status,
      input.attemptCount,
      input.nextRetryAt ?? null,
      input.lastStatusCode ?? null,
      input.lastError ?? null,
    ],
  );
}
