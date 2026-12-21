/**
 * Redis TTL read-through cache (spec §4.1): `cache.get(key, ttl, fn)`. When Redis is down the value is fetched
 * directly (spec §2, graceful degradation). Concurrent misses for one key share a single upstream call
 * (single-flight), so a burst never multiplies upstream traffic.
 */
import type { Store } from "./store.js";

export type Cache = {
  /** Gives the cached value for `key`, or runs `fn`, stores its result for `ttlSec` seconds and gives it. */
  get<T>(key: string, ttlSec: number, fn: () => Promise<T>): Promise<T>;
};

/** Builds a cache over a key-value store. A store failure never fails the request: it falls back to `fn`. */
export function createCache(store: Store): Cache {
  const inflight = new Map<string, Promise<unknown>>();
  return {
    async get<T>(key: string, ttlSec: number, fn: () => Promise<T>): Promise<T> {
      const k = `cache:${key}`;
      if (store.available()) {
        try {
          const hit = await store.get(k);
          if (hit !== null) return JSON.parse(hit) as T;
        } catch {
          // store failed mid-request: fall through to the upstream
        }
      }
      const running = inflight.get(k);
      if (running) return running as Promise<T>;
      const p = (async () => {
        try {
          const value = await fn();
          if (store.available()) {
            try {
              await store.set(k, JSON.stringify(value), ttlSec);
            } catch {
              // caching is best effort
            }
          }
          return value;
        } finally {
          inflight.delete(k);
        }
      })();
      inflight.set(k, p);
      return p;
    },
  };
}
