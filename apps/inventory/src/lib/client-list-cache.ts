export const DEFAULT_LIST_STALE_TIME_MS = 25_000;

export const CLIENT_CACHE_WIPE_STORAGE_KEY = "binh_an_inventory_cache_wipe_ts";

export interface ClientCacheScope {
  tenantId: string;
  warehouseId: string;
  userId: string;
}

export type ClientCacheResource =
  | "nxt"
  | "available-stock"
  | "orders"
  | "products"
  | "inbound"
  | "outbound"
  | "disposal"
  | "eod"
  | "users"
  | "notifications";

export type MutationCacheGroup =
  | "order"
  | "inbound"
  | "outbound"
  | "product"
  | "disposal"
  | "eod"
  | "user"
  | "notification"
  | "all";

/**
 * Exact invalidation matrix for mutations across the inventory app:
 * - Order mutations -> orders, available-stock, nxt, outbound, notifications
 * - GRN/GIN mutations -> inbound/outbound, available-stock, nxt, products
 * - Product mutations -> products, available-stock, nxt
 * - Demo seed/cleanup, Logout, 401, SESSION_REVOKED -> clearAll()
 */
export const MUTATION_INVALIDATION_MATRIX: Readonly<
  Record<Exclude<MutationCacheGroup, "all">, readonly ClientCacheResource[]>
> = {
  order: ["orders", "available-stock", "nxt", "outbound", "notifications"],
  inbound: ["inbound", "available-stock", "nxt", "products"],
  outbound: ["outbound", "available-stock", "nxt", "products", "orders", "disposal"],
  product: ["products", "available-stock", "nxt"],
  disposal: ["disposal", "outbound", "available-stock", "nxt", "products"],
  eod: ["eod", "nxt", "available-stock"],
  user: ["users", "notifications"],
  notification: ["notifications"],
};

function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableSerialize(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(",")}}`;
}

export function buildClientCacheKey(
  scope: ClientCacheScope,
  resource: ClientCacheResource,
  filters: Record<string, unknown> = {},
): string {
  const tenant = scope.tenantId.trim() || "default-tenant";
  const wh = scope.warehouseId.trim() || "default-wh";
  const user = scope.userId.trim() || "anonymous";
  return `${tenant}::${wh}::${user}::${resource}::${stableSerialize(filters)}`;
}

export function resolveMutationGroupFromPath(apiPath: string): MutationCacheGroup | null {
  const clean = apiPath.split("?")[0] ?? "";
  if (clean.includes("/orders")) return "order";
  if (clean.includes("/inbound")) return "inbound";
  if (clean.includes("/outbound")) return "outbound";
  if (clean.includes("/products")) return "product";
  if (clean.includes("/disposals")) return "disposal";
  if (clean.includes("/jobs/") || clean.includes("/retroactive-requests")) return "eod";
  if (clean.includes("/users") || clean.includes("/roles")) return "user";
  if (clean.includes("/notifications")) return "notification";
  if (clean.includes("/demo/")) return "all";
  return null;
}

interface CacheRecord<T = unknown> {
  resource: ClientCacheResource;
  data: T;
  fetchedAt: number;
}

export interface CacheLookupResult<T> {
  data: T;
  fetchedAt: number;
  isStale: boolean;
}

export class ClientListCache {
  private readonly store = new Map<string, CacheRecord>();
  private readonly staleTimeMs: number;

  constructor(staleTimeMs: number = DEFAULT_LIST_STALE_TIME_MS) {
    this.staleTimeMs = staleTimeMs;
  }

  public get<T>(key: string, now: number = Date.now()): CacheLookupResult<T> | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    return {
      data: entry.data as T,
      fetchedAt: entry.fetchedAt,
      isStale: now - entry.fetchedAt >= this.staleTimeMs,
    };
  }

  public set<T>(
    key: string,
    data: T,
    resource: ClientCacheResource,
    now: number = Date.now(),
  ): void {
    this.store.set(key, { resource, data, fetchedAt: now });
  }

  public invalidateResources(resources: readonly ClientCacheResource[]): number {
    const set = new Set<ClientCacheResource>(resources);
    let removed = 0;
    for (const [key, entry] of this.store.entries()) {
      if (set.has(entry.resource)) {
        this.store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public invalidateForMutation(group: MutationCacheGroup): number {
    if (group === "all") {
      const count = this.store.size;
      this.clearAll();
      return count;
    }
    return this.invalidateResources(MUTATION_INVALIDATION_MATRIX[group]);
  }

  public invalidateForApiPath(apiPath: string): number {
    const group = resolveMutationGroupFromPath(apiPath);
    if (!group) return 0;
    return this.invalidateForMutation(group);
  }

  public patchResourceData<T>(
    resource: ClientCacheResource,
    updater: (current: T) => T,
  ): number {
    let patched = 0;
    for (const [key, entry] of this.store.entries()) {
      if (entry.resource !== resource) continue;
      const next = updater(entry.data as T);
      if (next !== entry.data) {
        this.store.set(key, { ...entry, data: next });
        patched += 1;
      }
    }
    return patched;
  }

  public clearAll(broadcast = false): void {
    this.store.clear();
    if (broadcast && typeof window !== "undefined") {
      try {
        window.localStorage.setItem(CLIENT_CACHE_WIPE_STORAGE_KEY, String(Date.now()));
      } catch {
        // Ignore storage errors in private browsing
      }
    }
  }

  public size(): number {
    return this.store.size;
  }
}

export const inventoryListCache = new ClientListCache(DEFAULT_LIST_STALE_TIME_MS);
