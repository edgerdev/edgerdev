import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonical, HL_BASE } from "../src/routes/hl.js";
import { fakeFetch, fixture, json, liveEnv, makeApp } from "./helpers.js";

const upstream = () =>
  fakeFetch((c) => {
    if (c.url.endsWith("/info")) {
      const body = JSON.parse(c.body) as { type: string };
      if (body.type === "meta") return json(JSON.parse(fixture("hl-meta.json")));
      if (body.type === "allMids") return json(JSON.parse(fixture("hl-allmids.json")));
      if (body.type === "broken") return json({ error: "x" }, 500);
      return json({ echo: body });
    }
    return json({ status: "ok", response: { type: "order" } });
  });

describe("hl routes", () => {
  it("caches public /info types per request body", async () => {
    const f = upstream();
    const { app } = await makeApp({}, { fetch: f });
    for (let i = 0; i < 3; i++) {
      const r = await app.inject({ method: "POST", url: "/api/hl/info", payload: { type: "allMids" } });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toHaveProperty("BTC");
    }
    expect(f.calls).toHaveLength(1);
    await app.inject({ method: "POST", url: "/api/hl/info", payload: { type: "l2Book", coin: "BTC" } });
    await app.inject({ method: "POST", url: "/api/hl/info", payload: { type: "l2Book", coin: "ETH" } });
    await app.inject({ method: "POST", url: "/api/hl/info", payload: { coin: "ETH", type: "l2Book" } });
    expect(f.calls).toHaveLength(3);
    // the test/live switch: /api/hl/* is the HL testnet until NETWORK_MODE=live (SPEC_NOTES N-059)
    expect(f.calls[0]?.url).toBe(`${HL_BASE.testnet}/info`);
  });

  it("/hl/* goes to HL mainnet only in live mode (NETWORK_MODE=live, confirmed)", async () => {
    const live = upstream();
    const { app } = await makeApp(liveEnv(), { fetch: live, logger: false });
    await app.inject({ method: "POST", url: "/api/hl/info", payload: { type: "meta" } });
    await app.inject({ method: "POST", url: "/api/hl/exchange", payload: { action: { type: "x" }, nonce: 1, signature: {} } });
    await app.inject({ method: "POST", url: "/api/hl-testnet/info", payload: { type: "meta" } });
    expect(live.calls.map((c) => c.url)).toEqual([`${HL_BASE.mainnet}/info`, `${HL_BASE.mainnet}/exchange`, `${HL_BASE.testnet}/info`]);
  });

  it("never caches user-specific /info types", async () => {
    const f = upstream();
    const { app } = await makeApp({}, { fetch: f });
    const user = "0x0000000000000000000000000000000000000001";
    for (let i = 0; i < 2; i++) await app.inject({ method: "POST", url: "/api/hl/info", payload: { type: "clearinghouseState", user } });
    expect(f.calls).toHaveLength(2);
  });

  it("does not cache an upstream error", async () => {
    const f = upstream();
    const { app } = await makeApp({}, { fetch: f });
    const { HL_PUBLIC_TTL } = await import("../src/routes/hl.js");
    HL_PUBLIC_TTL.broken = 60;
    for (let i = 0; i < 2; i++) expect((await app.inject({ method: "POST", url: "/api/hl/info", payload: { type: "broken" } })).statusCode).toBe(500);
    expect(f.calls).toHaveLength(2);
    delete HL_PUBLIC_TTL.broken;
  });

  it("refuses a malformed /info body", async () => {
    const { app } = await makeApp({}, { fetch: upstream() });
    for (const payload of [[1], { type: 5 }, { type: "a b" }, {}]) expect((await app.inject({ method: "POST", url: "/api/hl/info", payload })).statusCode).toBe(400);
  });

  it("/exchange is a pure passthrough: unchanged, never cached, sent once", async () => {
    const f = fakeFetch(() => json({ status: "err" }, 500));
    const { app } = await makeApp({}, { fetch: f });
    const signed = { action: { type: "order", orders: [] }, nonce: 1797550000000, signature: { r: "0x1", s: "0x2", v: 27 } };
    for (let i = 0; i < 2; i++) expect((await app.inject({ method: "POST", url: "/api/hl/exchange", payload: signed })).statusCode).toBe(500);
    expect(f.calls).toHaveLength(2);
    expect(JSON.parse(f.calls[0]?.body ?? "")).toEqual(signed);
    expect(f.calls[0]?.url).toBe(`${HL_BASE.testnet}/exchange`);
  });

  it("refuses an unsigned /exchange body", async () => {
    const f = upstream();
    const { app } = await makeApp({}, { fetch: f });
    for (const payload of [{ action: {} }, { action: {}, nonce: "1", signature: {} }, { action: [], nonce: 1, signature: {} }]) {
      expect((await app.inject({ method: "POST", url: "/api/hl/exchange", payload })).statusCode).toBe(400);
    }
    expect(f.calls).toHaveLength(0);
  });

  it("/hl-testnet/* goes to the HL testnet", async () => {
    const f = upstream();
    const { app } = await makeApp({}, { fetch: f });
    await app.inject({ method: "POST", url: "/api/hl-testnet/info", payload: { type: "meta" } });
    await app.inject({ method: "POST", url: "/api/hl-testnet/exchange", payload: { action: { type: "x" }, nonce: 1, signature: {} } });
    expect(f.calls.map((c) => c.url)).toEqual([`${HL_BASE.testnet}/info`, `${HL_BASE.testnet}/exchange`]);
  });

  it("maps an unreachable upstream to 502", async () => {
    const f = fakeFetch(() => Promise.reject(new Error("down")));
    const { app } = await makeApp({}, { fetch: f });
    const r = await app.inject({ method: "POST", url: "/api/hl/info", payload: { type: "clearinghouseState" } });
    expect(r.statusCode).toBe(502);
  });

  it("property: canonical ignores key order", () => {
    fc.assert(fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (o) => {
      const rev = Object.fromEntries(Object.entries(o).reverse());
      expect(canonical(rev)).toBe(canonical(o));
    }));
  });
});
