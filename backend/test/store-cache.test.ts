import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createCache } from "../src/lib/cache.js";
import { fallbackStore, memoryStore, type Store } from "../src/lib/store.js";
import { clock } from "./helpers.js";

const down = (): Store => ({ ...memoryStore(), available: () => false });
const broken = (): Store => ({
  available: () => true,
  get: () => Promise.reject(new Error("x")),
  set: () => Promise.reject(new Error("x")),
  setIfAbsent: () => Promise.reject(new Error("x")),
  take: () => Promise.reject(new Error("x")),
  del: () => Promise.reject(new Error("x")),
  incr: () => Promise.reject(new Error("x")),
  setIfNewer: () => Promise.reject(new Error("x")),
});

describe("memory store", () => {
  it("expires, sets once, takes once", async () => {
    const c = clock();
    const s = memoryStore(c.now);
    await s.set("a", "1", 10);
    await s.set("forever", "2");
    expect(await s.get("a")).toBe("1");
    expect(await s.setIfAbsent("a", "x", 10)).toBe(false);
    c.advance(10_001);
    expect(await s.get("a")).toBeNull();
    expect(await s.setIfAbsent("a", "3", 10)).toBe(true);
    expect(await s.take("a")).toBe("3");
    expect(await s.take("a")).toBeNull();
    await s.del("forever");
    expect(await s.get("forever")).toBeNull();
  });

  it("sweeps expired keys when large", async () => {
    const c = clock();
    const s = memoryStore(c.now);
    for (let i = 0; i < 10_001; i++) await s.set(`k${String(i)}`, "v", 1);
    c.advance(2000);
    await s.set("new", "v", 1);
    expect(await s.get("k0")).toBeNull();
  });

  it("falls back to memory while the primary is down", async () => {
    const primary = memoryStore();
    let up = true;
    const p: Store = { ...primary, available: () => up };
    const f = fallbackStore(p, memoryStore());
    await f.set("a", "primary");
    up = false;
    expect(await f.get("a")).toBeNull();
    await f.set("a", "memory", 10);
    expect(await f.setIfAbsent("a", "x", 10)).toBe(false);
    expect(await f.take("a")).toBe("memory");
    await f.del("a");
    up = true;
    expect(await f.get("a")).toBe("primary");
    expect(f.available()).toBe(true);
  });
});

describe("cache", () => {
  it("reads through and serves hits", async () => {
    const cache = createCache(memoryStore());
    let n = 0;
    const fn = () => Promise.resolve({ n: ++n });
    expect(await cache.get("k", 60, fn)).toEqual({ n: 1 });
    expect(await cache.get("k", 60, fn)).toEqual({ n: 1 });
    expect(n).toBe(1);
  });

  it("shares one upstream call between concurrent misses", async () => {
    const cache = createCache(down());
    let n = 0;
    const fn = () => new Promise<number>((r) => setTimeout(() => r(++n), 20));
    const all = await Promise.all([cache.get("k", 60, fn), cache.get("k", 60, fn), cache.get("k", 60, fn)]);
    expect(all).toEqual([1, 1, 1]);
    expect(n).toBe(1);
  });

  it("goes direct when the store is down or failing", async () => {
    for (const s of [down(), broken()]) {
      const cache = createCache(s);
      let n = 0;
      await cache.get("k", 60, () => Promise.resolve(++n));
      await cache.get("k", 60, () => Promise.resolve(++n));
      expect(n).toBe(2);
    }
  });

  it("does not cache failures", async () => {
    const cache = createCache(memoryStore());
    await expect(cache.get("k", 60, () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await cache.get("k", 60, () => Promise.resolve(7))).toBe(7);
  });

  it("property: always gives what the loader returned on a miss", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.jsonValue(), async (key, value) => {
        const cache = createCache(memoryStore());
        const v = JSON.parse(JSON.stringify(value)) as unknown;
        expect(await cache.get(key, 60, () => Promise.resolve(v))).toEqual(v);
        expect(await cache.get(key, 60, () => Promise.resolve("other"))).toEqual(v);
      }),
      { numRuns: 200 },
    );
  });
});
