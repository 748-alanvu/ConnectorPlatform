import type { Pool } from "@connector-platform/database";
import { PgmqQueueClient } from "./pgmq-client.js";
import { TransactionalQueueClient } from "./transactional-client.js";
import type { QueueClient } from "./types.js";

export async function isPgmqExtensionInstalled(pool: Pool): Promise<boolean> {
  try {
    const res = await pool.query<{ installed: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgmq') AS installed",
    );
    return res.rows[0]?.installed === true;
  } catch {
    return false;
  }
}

export interface QueueFactoryOptions {
  preferredBackend?: "pgmq" | "transactional";
  enforceAppRoleOnEnqueue?: boolean;
}

/**
 * Selects Supabase `pgmq` when installed & preferred, automatically falling back
 * to transactional `queue_jobs` (FOR UPDATE SKIP LOCKED) per OQ-05.
 */
export async function createQueueClient(
  pool: Pool,
  options: QueueFactoryOptions = {},
): Promise<QueueClient> {
  const preferred =
    options.preferredBackend ??
    (process.env.QUEUE_BACKEND === "transactional" ? "transactional" : "pgmq");

  if (preferred === "pgmq" && (await isPgmqExtensionInstalled(pool))) {
    return new PgmqQueueClient(pool);
  }

  return new TransactionalQueueClient(pool, {
    enforceAppRoleOnEnqueue: options.enforceAppRoleOnEnqueue,
  });
}
