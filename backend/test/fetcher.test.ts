import { describe, expect, it } from "vitest";
import { fetchWithRetry, isIdempotent, readCapped, UpstreamError } from "../src/lib/fetcher.js";
import { fakeFetch, json } from "./helpers.js";

describe("fetcher", () => {
  it("retries a GET on 503 and gives the later answer", async () => {
    let n = 0;
    const f = fakeFetch(() => (++n < 3 ? json({}, 503) : json({ ok: true })));
    const res = await fetchWithRetry(f, "https://x.example/a", {}, { retries: 2, backoffMs: 1 });
    expect(res.status).toBe(200);
    expect(f.calls).toHaveLength(3);
  });

  it("gives the last retryable answer when attempts run out", async () => {
    const f = fakeFetch(() => json({}, 503));
    const res = await fetchWithRetry(f, "https://x.example/a", {}, { retries: 1, backoffMs: 1 });
    expect(res.status).toBe(503);
    expect(f.calls).toHaveLength(2);
  });

  it("never retries a POST", async () => {
    const f = fakeFetch(() => json({}, 500));
    const res = await fetchWithRetry(f, "https://x.example/order", { method: "POST" }, { retries: 3, backoffMs: 1 });
    expect(res.status).toBe(500);
    expect(f.calls).toHaveLength(1);
    const g = fakeFetch(() => Promise.reject(new Error("reset")));
    await expect(fetchWithRetry(g, "https://x.example/order", { method: "POST" }, { retries: 3, backoffMs: 1 })).rejects.toThrow("upstream unreachable");
    expect(g.calls).toHaveLength(1);
  });

  it("maps a timeout to an upstream error", async () => {
    const f = fakeFetch(() => Promise.reject(Object.assign(new Error("t"), { name: "TimeoutError" })));
    await expect(fetchWithRetry(f, "https://x.example", {}, { retries: 0 })).rejects.toMatchObject({ message: "upstream timed out", status: 502 });
  });

  it("knows which methods are idempotent", () => {
    expect(isIdempotent(undefined)).toBe(true);
    expect(isIdempotent("get")).toBe(true);
    expect(isIdempotent("HEAD")).toBe(true);
    expect(isIdempotent("POST")).toBe(false);
    expect(isIdempotent("DELETE")).toBe(false);
  });

  it("caps response bodies", async () => {
    expect(new TextDecoder().decode(await readCapped(new Response("hello"), 10))).toBe("hello");
    await expect(readCapped(new Response("x".repeat(20)), 10)).rejects.toBeInstanceOf(UpstreamError);
    await expect(readCapped(new Response("x", { headers: { "content-length": "999" } }), 10)).rejects.toThrow("too large");
    expect((await readCapped(new Response(null), 10)).byteLength).toBe(0);
  });

  it("a body that times out or breaks while being read is a 502, not a 500", async () => {
    const broken = (err: Error) =>
      new Response(new ReadableStream<Uint8Array>({ start: (c) => { c.enqueue(new Uint8Array([1])); }, pull: (c) => { c.error(err); } }));
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    await expect(readCapped(broken(timeout), 10)).rejects.toMatchObject({ status: 502, message: "upstream timed out" });
    await expect(readCapped(broken(new Error("socket hang up")), 10)).rejects.toMatchObject({ status: 502, message: "upstream unreachable" });
  });
});
