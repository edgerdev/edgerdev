import { describe, expect, it } from "vitest";
import { UPSTREAM } from "../src/routes/market-data.js";
import { ONEINCH_BASE } from "../src/routes/swap.js";
import { fakeFetch, fixture, json, makeApp } from "./helpers.js";

const KEY_1INCH = "test-1inch-key-value";
const KEY_LIFI = "test-lifi-key-value";

const market = () =>
  fakeFetch((c) => {
    if (c.url.startsWith(UPSTREAM.binance)) return json(JSON.parse(fixture("binance-ticker.json")));
    if (c.url.startsWith(UPSTREAM.coingecko)) return json(JSON.parse(fixture("coingecko-ping.json")));
    if (c.url.startsWith(UPSTREAM.feargreed)) return json(JSON.parse(fixture("feargreed.json")));
    if (c.url.startsWith(UPSTREAM.lifi)) return json(c.method === "POST" ? { routes: [] } : JSON.parse(fixture("lifi-chains.json")));
    if (c.url.startsWith(ONEINCH_BASE)) return c.url.includes("/bad") ? json({ e: 1 }, 400) : json({ dstAmount: "1", tx: c.url.includes("/swap") ? { to: "0x1" } : undefined });
    return json({}, 404);
  });

describe("market data", () => {
  it.each([
    ["/api/binance/api/v3/ticker/price?symbol=BTCUSDT", UPSTREAM.binance],
    ["/api/coingecko/api/v3/ping", UPSTREAM.coingecko],
    ["/api/feargreed/fng/", UPSTREAM.feargreed],
    ["/api/lifi-api/v1/chains?chainTypes=EVM", UPSTREAM.lifi],
  ])("%s is proxied and cached", async (url, base) => {
    const f = market();
    const { app } = await makeApp({}, { fetch: f });
    for (let i = 0; i < 3; i++) expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url.startsWith(base)).toBe(true);
  });

  it("refuses paths outside each allowlist", async () => {
    const f = market();
    const { app } = await makeApp({}, { fetch: f });
    for (const url of ["/api/binance/sapi/v1/account", "/api/coingecko/api/v3/../x", "/api/feargreed/other", "/api/lifi-api/v2/x", "/api/binance/api/v3/ticker%2F..%2F"]) {
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(404);
    }
    expect(f.calls).toHaveLength(0);
  });

  it("adds the LI.FI key server-side only, and never gives it", async () => {
    const f = market();
    const { app } = await makeApp({ LIFI_API_KEY: KEY_LIFI }, { fetch: f });
    const r = await app.inject({ method: "GET", url: "/api/lifi-api/v1/chains" });
    expect(f.calls[0]?.headers["x-lifi-api-key"]).toBe(KEY_LIFI);
    expect(r.body).not.toContain(KEY_LIFI);
    expect(JSON.stringify(r.headers)).not.toContain(KEY_LIFI);
    const p1 = await app.inject({ method: "POST", url: "/api/lifi-api/v1/advanced/routes", payload: { fromChainId: 1 } });
    await app.inject({ method: "POST", url: "/api/lifi-api/v1/advanced/routes", payload: { fromChainId: 1 } });
    expect(p1.statusCode).toBe(200);
    expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(2);
    expect(f.calls.at(-1)?.headers["x-lifi-api-key"]).toBe(KEY_LIFI);
    expect((await app.inject({ method: "POST", url: "/api/lifi-api/v2/x", payload: {} })).statusCode).toBe(404);
  });

  it("never caches LI.FI quotes (the swap the wallet signs, N-129) or status; other reads are cached", async () => {
    const f = market();
    const { app } = await makeApp({ LIFI_API_KEY: KEY_LIFI }, { fetch: f });
    const q = "/api/lifi-api/v1/quote?fromChain=42161&toChain=42161&fromToken=0x1&toToken=0x2&fromAmount=1&fromAddress=0x3";
    for (let i = 0; i < 2; i++) {
      expect((await app.inject({ method: "GET", url: q })).statusCode).toBe(200);
      await app.inject({ method: "GET", url: "/api/lifi-api/v1/status?txHash=0x1" });
      await app.inject({ method: "GET", url: "/api/lifi-api/v1/tokens?chains=42161" });
    }
    expect(f.calls.filter((c) => c.url.includes("/v1/quote?"))).toHaveLength(2);
    expect(f.calls.filter((c) => c.url.includes("/v1/status?"))).toHaveLength(2);
    expect(f.calls.filter((c) => c.url.includes("/v1/tokens?"))).toHaveLength(1);
    expect(f.calls.find((c) => c.url.includes("/v1/quote?"))?.headers["x-lifi-api-key"]).toBe(KEY_LIFI);
    // a trailing slash is refused, and a sub-path of quote is fresh too
    expect((await app.inject({ method: "GET", url: "/api/lifi-api/v1/quote/?a=1" })).statusCode).toBe(404);
    for (let i = 0; i < 2; i++) await app.inject({ method: "GET", url: "/api/lifi-api/v1/quote/toAmount?a=1" });
    expect(f.calls.filter((c) => c.url.includes("/v1/quote/toAmount?"))).toHaveLength(2);
  });

  it("sends no LI.FI key header when none is set", async () => {
    const f = market();
    const { app } = await makeApp({}, { fetch: f });
    await app.inject({ method: "GET", url: "/api/lifi-api/v1/chains" });
    expect(f.calls[0]?.headers["x-lifi-api-key"]).toBeUndefined();
  });
});

describe("Binance fallback (N-027)", () => {
  const url = "/api/binance/api/v3/ticker/price?symbol=BTCUSDT";
  const ticker = () => json(JSON.parse(fixture("binance-ticker.json")));

  it("uses api.binance.com when it answers", async () => {
    const f = fakeFetch((c) => (c.url.startsWith(UPSTREAM.binance) ? ticker() : json({}, 500)));
    const { app } = await makeApp({}, { fetch: f });
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
    expect(f.calls.map((c) => new URL(c.url).host)).toEqual(["api.binance.com"]);
  });

  it.each([
    ["unreachable", () => Promise.reject(new Error("ENOTFOUND"))],
    ["5xx", () => json({}, 502)],
    ["region refusal 451", () => json({ msg: "restricted location" }, 451)],
    ["region refusal 403", () => json({}, 403)],
  ] as const)("falls back to data-api.binance.vision when the first host is %s", async (_n, primary) => {
    const f = fakeFetch((c) => (c.url.startsWith(UPSTREAM.binanceData) ? ticker() : primary()));
    const { app } = await makeApp({}, { fetch: f });
    const r = await app.inject({ method: "GET", url });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ symbol: "BTCUSDT" });
    expect(f.calls.map((c) => new URL(c.url).host)).toEqual(["api.binance.com", "data-api.binance.vision"]);
    expect(f.calls[1]?.url).toBe(`${UPSTREAM.binanceData}/api/v3/ticker/price?symbol=BTCUSDT`);
    await app.inject({ method: "GET", url });
    expect(f.calls).toHaveLength(2);
  });

  it("passes a 4xx from the first host through (no fallback for a bad request)", async () => {
    const f = fakeFetch(() => json({ code: -1121, msg: "Invalid symbol." }, 400));
    const { app } = await makeApp({}, { fetch: f });
    expect((await app.inject({ method: "GET", url: "/api/binance/api/v3/ticker/price?symbol=NOPE" })).statusCode).toBe(400);
    expect(f.calls).toHaveLength(1);
  });

  it("answers 502 when both hosts fail", async () => {
    const f = fakeFetch(() => Promise.reject(new Error("down")));
    const { app } = await makeApp({}, { fetch: f });
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(502);
  });
});

describe("1inch swap", () => {
  it("uses 1inch's current host and Classic Swap version (N-130)", () => {
    expect(ONEINCH_BASE).toBe("https://api.1inch.com/swap/v6.1");
  });

  it("answers 503 without ONEINCH_API_KEY", async () => {
    const f = market();
    const { app } = await makeApp({}, { fetch: f });
    for (const op of ["quote", "build", "tokens"]) expect((await app.inject({ method: "GET", url: `/api/swap/42161/${op}` })).statusCode).toBe(503);
    expect(f.calls).toHaveLength(0);
  });

  it("injects the key, caches quote and tokens, never caches build", async () => {
    const f = market();
    const { app } = await makeApp({ ONEINCH_API_KEY: KEY_1INCH }, { fetch: f });
    for (let i = 0; i < 2; i++) {
      for (const op of ["quote", "tokens", "build"]) {
        const r = await app.inject({ method: "GET", url: `/api/swap/42161/${op}?src=0x1&dst=0x2&amount=1` });
        expect(r.statusCode).toBe(200);
        expect(r.body).not.toContain(KEY_1INCH);
      }
    }
    expect(f.calls.filter((c) => c.url.includes("/quote"))).toHaveLength(1);
    expect(f.calls.filter((c) => c.url.includes("/tokens"))).toHaveLength(1);
    expect(f.calls.filter((c) => c.url.includes("/swap?"))).toHaveLength(2);
    expect(f.calls[0]?.headers.authorization).toBe(`Bearer ${KEY_1INCH}`);
    expect(f.calls[0]?.url).toBe(`${ONEINCH_BASE}/42161/quote?src=0x1&dst=0x2&amount=1`);
  });

  it("refuses bad chains, ops and long queries; passes upstream errors uncached", async () => {
    const f = market();
    const { app } = await makeApp({ ONEINCH_API_KEY: KEY_1INCH }, { fetch: f });
    expect((await app.inject({ method: "GET", url: "/api/swap/abc/quote" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/swap/1/approve" })).statusCode).toBe(404);
    for (const op of ["constructor", "toString", "__proto__", "hasOwnProperty"]) expect((await app.inject({ method: "GET", url: `/api/swap/1/${op}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/swap/1/quote?${"a".repeat(3000)}` })).statusCode).toBe(414);
    expect(f.calls).toHaveLength(0);
  });
});
