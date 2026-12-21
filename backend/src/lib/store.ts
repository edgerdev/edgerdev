/**
 * Small key-value interface over Redis (keys get the `edger:` prefix from the client, SPEC_NOTES N-009), with an
 * in-memory twin for tests and for single-process fallback when Redis is down.
 */
import type { Redis } from "ioredis";

export type Store = {
  /** False when the backing service cannot be reached. */
  available(): boolean;
  get(key: string): Promise<string | null>;
  /** Stores `value`; with `ttlSec` it expires after that many seconds. */
  set(key: string, value: string, ttlSec?: number): Promise<void>;
  /** Stores only when the key is absent; gives true when stored. */
  setIfAbsent(key: string, value: string, ttlSec: number): Promise<boolean>;
  /** Reads and deletes in one step (single use); null when absent. */
  take(key: string): Promise<string | null>;
  del(key: string): Promise<void>;
  /** Adds 1 and gives the new count; the key expires `ttlSec` after the first increment (fixed window). */
  incr(key: string, ttlSec: number): Promise<number>;
  /**
   * Stores `value` at `key` and `at` at `atKey`, both for `ttlSec`, only when no newer `at` is stored. Gives true when
   * stored. Atomic in Redis (Lua): a late, older delivery can never replace a newer one (spec §7 Apple Pay).
   */
  setIfNewer(key: string, atKey: string, value: string, at: number, ttlSec: number): Promise<boolean>;
};

/** Lua for setIfNewer: KEYS[1] value key, KEYS[2] time key; ARGV value, time (ms), ttl (s). */
export const SET_IF_NEWER_LUA = `
local cur = redis.call('GET', KEYS[2])
if cur and tonumber(cur) >= tonumber(ARGV[2]) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
return 1
`;

/** Lua for incr with a window that starts at the first increment. */
const INCR_LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return n
`;

/** Redis-backed store. `isUp` reflects the redis plugin's `redisOk` flag. */
export function redisStore(redis: Redis, isUp: () => boolean): Store {
  return {
    available: isUp,
    get: (k) => redis.get(k),
    async set(k, v, ttl) {
      if (ttl === undefined) await redis.set(k, v);
      else await redis.set(k, v, "EX", ttl);
    },
    async setIfAbsent(k, v, ttl) {
      return (await redis.set(k, v, "EX", ttl, "NX")) === "OK";
    },
    take: (k) => redis.getdel(k),
    async del(k) {
      await redis.del(k);
    },
    async incr(k, ttl) {
      return Number(await redis.eval(INCR_LUA, 1, k, String(ttl)));
    },
    async setIfNewer(k, atKey, v, at, ttl) {
      return Number(await redis.eval(SET_IF_NEWER_LUA, 2, k, atKey, v, String(at), String(ttl))) === 1;
    },
  };
}

/** In-memory store with expiry. `now` is injectable for tests. */
export function memoryStore(now: () => number = Date.now): Store {
  const m = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => {
    const e = m.get(k);
    if (!e) return undefined;
    if (e.exp <= now()) {
      m.delete(k);
      return undefined;
    }
    return e;
  };
  const sweep = () => {
    if (m.size < 10_000) return;
    for (const k of m.keys()) live(k);
  };
  return {
    available: () => true,
    get: (k) => Promise.resolve(live(k)?.v ?? null),
    set(k, v, ttl) {
      sweep();
      m.set(k, { v, exp: ttl === undefined ? Number.POSITIVE_INFINITY : now() + ttl * 1000 });
      return Promise.resolve();
    },
    setIfAbsent(k, v, ttl) {
      if (live(k)) return Promise.resolve(false);
      sweep();
      m.set(k, { v, exp: now() + ttl * 1000 });
      return Promise.resolve(true);
    },
    take(k) {
      const e = live(k);
      m.delete(k);
      return Promise.resolve(e?.v ?? null);
    },
    del(k) {
      m.delete(k);
      return Promise.resolve();
    },
    incr(k, ttl) {
      const e = live(k);
      const n = (e ? Number(e.v) : 0) + 1;
      m.set(k, { v: String(n), exp: e ? e.exp : now() + ttl * 1000 });
      return Promise.resolve(n);
    },
    setIfNewer(k, atKey, v, at, ttl) {
      const cur = live(atKey);
      if (cur && Number(cur.v) >= at) return Promise.resolve(false);
      const exp = now() + ttl * 1000;
      m.set(k, { v, exp });
      m.set(atKey, { v: String(at), exp });
      return Promise.resolve(true);
    },
  };
}

/** Uses `primary` while it is available, otherwise `fallback` (single-process only). */
export function fallbackStore(primary: Store, fallback: Store): Store {
  const pick = () => (primary.available() ? primary : fallback);
  return {
    available: () => true,
    get: (k) => pick().get(k),
    set: (k, v, t) => pick().set(k, v, t),
    setIfAbsent: (k, v, t) => pick().setIfAbsent(k, v, t),
    take: (k) => pick().take(k),
    del: (k) => pick().del(k),
    incr: (k, t) => pick().incr(k, t),
    setIfNewer: (k, a, v, at, t) => pick().setIfNewer(k, a, v, at, t),
  };
}
