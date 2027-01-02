import { randomUUID } from "node:crypto";
import {
  InventoryError,
  type CacheInvalidationEvent,
  type InventoryMutationEventType,
} from "./types.js";

export type CacheEventListener = (event: CacheInvalidationEvent) => void;

export interface VersionedEntityMeta {
  version: number;
  updated_at: string;
  /** Optional short TTL in ms (ONLY for low-churn config metadata; NEVER for stock/orders/costs). */
  ttlMs?: number;
}

/**
 * UT-CACHE-01: Event-Driven Cache & Real-Time Invalidation Manager (TechNotes Section 2).
 * - NEVER uses blind TTL for mutable stock, price, or cost data.
 * - Supports optional short-TTL entries strictly for low-churn config/metadata (e.g. menu_visibility, sys_config).
 * - Immediately invalidates affected cache keys on mutation events.
 * - Tracks entity updated_at / version to prevent stale-write overwrites across concurrent sessions.
 */
export class InventoryCacheManager {
  private readonly cache = new Map<
    string,
    { data: unknown; version: number; updated_at: string; expiresAt: number | null }
  >();
  private readonly entityVersions = new Map<string, VersionedEntityMeta>();
  private readonly listeners = new Set<CacheEventListener>();
  private readonly eventLog: CacheInvalidationEvent[] = [];

  public subscribe(listener: CacheEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public get<T>(key: string): { data: T; version: number; updated_at: string } | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    return {
      data: entry.data as T,
      version: entry.version,
      updated_at: entry.updated_at,
    };
  }

  public set(key: string, data: unknown, meta: VersionedEntityMeta): void {
    const expiresAt =
      typeof meta.ttlMs === "number" && meta.ttlMs > 0 ? Date.now() + meta.ttlMs : null;
    this.cache.set(key, {
      data,
      version: meta.version,
      updated_at: meta.updated_at,
      expiresAt,
    });
  }

  public assertFreshVersion(
    entityKey: string,
    expectedVersion?: number,
    expectedUpdatedAt?: string,
  ): void {
    const current = this.entityVersions.get(entityKey);
    if (!current) return;

    if (typeof expectedVersion === "number" && current.version !== expectedVersion) {
      throw new InventoryError(
        "STALE_VERSION_CONFLICT",
        `Dữ liệu đã thay đổi ở phiên khác (expected version ${expectedVersion}, actual ${current.version}). Vui lòng tải lại.`,
        409,
      );
    }
    if (expectedUpdatedAt && current.updated_at !== expectedUpdatedAt) {
      throw new InventoryError(
        "STALE_TIMESTAMP_CONFLICT",
        `Dữ liệu đã được cập nhật lúc ${current.updated_at}. Vui lòng tải lại trước khi lưu.`,
        409,
      );
    }
  }

  /**
   * Emits an invalidation event immediately on any mutation, purges matching cache entries,
   * records updated_at/version, and notifies all Realtime/SSE subscribers.
   */
  public invalidateOnMutation(params: {
    type: InventoryMutationEventType;
    entityId: string;
    entityKey?: string;
    prefixes: string[];
    version: number;
    updated_at: string;
  }): CacheInvalidationEvent {
    const invalidatedKeys: string[] = [];
    for (const key of Array.from(this.cache.keys())) {
      if (params.prefixes.some((prefix) => key === prefix || key.startsWith(prefix))) {
        this.cache.delete(key);
        invalidatedKeys.push(key);
      }
    }

    if (params.entityKey) {
      this.entityVersions.set(params.entityKey, {
        version: params.version,
        updated_at: params.updated_at,
      });
    }

    const event: CacheInvalidationEvent = {
      event_id: randomUUID(),
      type: params.type,
      entity_id: params.entityId,
      invalidated_keys: invalidatedKeys,
      version: params.version,
      updated_at: params.updated_at,
      occurred_at: new Date().toISOString(),
    };

    this.eventLog.push(event);
    if (this.eventLog.length > 500) {
      this.eventLog.shift();
    }

    for (const listener of this.listeners) {
      listener(event);
    }

    return event;
  }

  public getEntityVersion(entityKey: string): VersionedEntityMeta | undefined {
    return this.entityVersions.get(entityKey);
  }

  public getRecentEvents(limit = 50): CacheInvalidationEvent[] {
    return this.eventLog.slice(-limit);
  }

  public clearAll(): void {
    this.cache.clear();
    this.entityVersions.clear();
    this.eventLog.length = 0;
  }
}
