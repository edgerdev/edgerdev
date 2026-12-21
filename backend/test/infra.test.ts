import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { Wallet } from "ethers";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { buildServer, VERSION } from "../src/index.js";
import { memoryStore } from "../src/lib/store.js";
import { fakeFetch, json, makeApp, signIn } from "./helpers.js";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

describe("/health (M1)", () => {
  it("gives status, uptime, timestamp and the package.json version", async () => {
    const { app } = await makeApp();
    const r = await app.inject({ method: "GET", url: "/health" });
    expect(r.statusCode).toBe(200);
    const b = r.json<{ status: string; uptime: number; timestamp: string; version: string }>();
    expect(Object.keys(b).sort()).toEqual(["status", "timestamp", "uptime", "version"]);
    expect(b.status).toBe("ok");
    expect(b.version).toBe((JSON.parse(read("../package.json")) as { version: string }).version);
    expect(VERSION).toBe(b.version);
    expect((await app.inject({ method: "POST", url: "/health" })).statusCode).toBe(404);
  });
});

describe(".env.example matches the code exactly (M1)", () => {
  const example = read("../.env.example");
  const [live = "", card = ""] = example.split("# --- Card plane");
  const keys = (s: string) => [...s.matchAll(/^([A-Z0-9_]+)=(.*)$/gm)].map((m) => ({ k: m[1] ?? "", v: m[2] ?? "" }));
  const code = [...read("../src/config.ts").matchAll(/(?:(?:str|int|oneOf|secret|httpsOrEmpty)\(env, |follow\()"([A-Z0-9_]+)"/g)].map((m) => m[1]);

  it("every variable the code reads is listed, and nothing else", () => {
    expect(keys(example).map((x) => x.k).sort()).toEqual([...new Set(code)].sort());
  });

  it("the card section is the spec §12 card-plane list plus CARDS_ENABLED and DATABASE_URL (N-037, N-038)", () => {
    expect(keys(card).map((x) => x.k)).toEqual(["CARDS_ENABLED", "DATABASE_URL", "IZIPAY_MODE", "IZIPAY_LIVE_WRITES", "IZIPAY_BASE_URL", "IZIPAY_API_KEY", "IZIPAY_API_SECRET", "IZIPAY_WEBHOOK_SECRET", "IZIPAY_WEBHOOK_URL", "IZIPAY_ACCOUNT_REF", "IZIPAY_RATE_BUDGET_PER_MIN", "CARD_DATA_ENC_KEY", "RELAY_MODE", "RELAY_API_URL", "RELAY_API_KEY", "RELAY_ALLOWED_TARGETS", "RELAY_ORIGIN_CHAIN_ID", "USDG_ADDRESS"]);
    expect(live).not.toContain("IZIPAY_");
  });

  it("every value is empty", () => {
    expect(keys(example).filter((x) => x.v !== "")).toEqual([]);
  });
});

describe("boot", () => {
  it("registers in the spec order: CORS, rate-limit, Redis, routes under /api; listen, then the WS relay", () => {
    const src = read("../src/index.ts");
    const at = (s: string) => {
      const i = src.indexOf(s);
      expect(i).toBeGreaterThan(-1);
      return i;
    };
    const order = [at("await registerCors(app"), at("await registerRateLimit(app"), at("store = await registerRedis(app"), at('{ prefix: "/api" }'), at("await app.listen("), at("const relay = bootRelay(")];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("keeps running with Redis down (redisOk false)", async () => {
    const { app } = await buildServer(loadConfig({ NODE_ENV: "test", REDIS_URL: "redis://127.0.0.1:1/11" }), { logger: false });
    expect(app.redisOk).toBe(false);
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    await app.close();
  });

  it("CORS: allow all when empty, only the list when set", async () => {
    const open = (await makeApp()).app;
    const a = await open.inject({ method: "GET", url: "/health", headers: { origin: "https://any.example" } });
    expect(a.headers["access-control-allow-origin"]).toBe("https://any.example");
    const { app } = await makeApp({ ALLOWED_ORIGINS: "https://app.example" });
    const ok = await app.inject({ method: "GET", url: "/health", headers: { origin: "https://app.example" } });
    const no = await app.inject({ method: "GET", url: "/health", headers: { origin: "https://evil.example" } });
    expect(ok.headers["access-control-allow-origin"]).toBe("https://app.example");
    expect(no.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("warns when production runs with every origin allowed", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write: (c: Buffer, _e, cb) => { lines.push(c.toString()); cb(); } });
    await buildServer(loadConfig({ NODE_ENV: "production" }), { store: memoryStore(), logger: true, logStream: stream });
    expect(lines.join("")).toContain("ALLOWED_ORIGINS is empty");
  });

  it("rate-limits per IP", async () => {
    const { app } = await makeApp({ RATE_LIMIT_MAX: "3" });
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await app.inject({ method: "GET", url: "/health" })).statusCode);
    expect(codes).toEqual([200, 200, 200, 429]);
    expect((await app.inject({ method: "GET", url: "/health", remoteAddress: "10.0.0.9" })).statusCode).toBe(200);
  });

  it("hides internal errors and maps upstream failures to 502", async () => {
    const broken = new ReadableStream({ pull: (c) => c.error(new Error("internal detail")) });
    const { app } = await makeApp({}, { fetch: fakeFetch(() => new Response(broken)) });
    const r = await app.inject({ method: "POST", url: "/api/hl/info", payload: { type: "clearinghouseState" } });
    expect(r.statusCode).toBe(502); // a body that breaks while being read is the upstream's failure
    expect(r.body).not.toContain("internal detail");
    const big = await makeApp({}, { fetch: fakeFetch(() => new Response("x", { headers: { "content-length": String(10 * 1024 * 1024) } })) });
    expect((await big.app.inject({ method: "POST", url: "/api/hl/info", payload: { type: "x" } })).statusCode).toBe(502);
    expect((await big.app.inject({ method: "POST", url: "/api/hl/info", payload: "{bad json", headers: { "content-type": "application/json" } })).statusCode).toBe(400);
  });
});

describe("keys never reach a response or a log (spec §2)", () => {
  it("1inch, LI.FI, agent and session secrets stay out of logs and responses", async () => {
    const secrets = { ONEINCH_API_KEY: "oneinch-secret-value-123", LIFI_API_KEY: "lifi-secret-value-456", AGENT_KEY_ENCRYPTION_SECRET: "agent-enc-secret-value-0123456789abcd", SESSION_JWT_SECRET: "session-secret-value-0123456789abcdef" };
    const lines: string[] = [];
    const stream = new Writable({ write: (c: Buffer, _e, cb) => { lines.push(c.toString()); cb(); } });
    const f = fakeFetch(() => json({ ok: true }));
    const { app } = await makeApp(secrets, { fetch: f, logger: true, logStream: stream });
    const user = Wallet.createRandom();
    const token = await signIn(app, user, new Date().toISOString());
    const bodies: string[] = [];
    for (const [method, url] of [["GET", "/api/swap/1/quote"], ["GET", "/api/lifi-api/v1/chains"], ["GET", "/api/auth/session"], ["POST", "/api/aster-agent"], ["GET", "/api/aster-agent"]] as const) {
      bodies.push((await app.inject({ method, url, headers: { authorization: `Bearer ${token}` } })).body);
    }
    const out = lines.join("\n") + bodies.join("\n");
    for (const v of Object.values(secrets)) expect(out).not.toContain(v);
    expect(lines.join("\n")).not.toContain(token);
  });
});

describe("Build 1 fixes", () => {
  it("every answer has nosniff; non-JSON answers get a sandbox policy; upstream HTML is sent as text", async () => {
    const f = fakeFetch(() => new Response("<script>alert(1)</script>", { headers: { "content-type": "text/html" } }));
    const { app } = await makeApp({}, { fetch: f });
    const j = await app.inject({ method: "GET", url: "/health" });
    expect(j.headers["x-content-type-options"]).toBe("nosniff");
    expect(j.headers["content-security-policy"]).toBeUndefined();
    const h = await app.inject({ method: "GET", url: "/api/coingecko/api/v3/ping" });
    expect(h.headers["content-type"]).toMatch(/^text\/plain/);
    expect(h.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
  });

  it("TRUST_PROXY: the client IP comes from X-Forwarded-For only when the hop is trusted", async () => {
    const trusted = (await makeApp({ RATE_LIMIT_MAX: "1", TRUST_PROXY: "10.0.0.1" })).app;
    const via = (ip: string) => ({ method: "GET" as const, url: "/health", remoteAddress: "10.0.0.1", headers: { "x-forwarded-for": ip } });
    expect((await trusted.inject(via("1.1.1.1"))).statusCode).toBe(200);
    expect((await trusted.inject(via("2.2.2.2"))).statusCode).toBe(200);
    expect((await trusted.inject(via("1.1.1.1"))).statusCode).toBe(429);
    const untrusted = (await makeApp({ RATE_LIMIT_MAX: "1" })).app;
    expect((await untrusted.inject(via("1.1.1.1"))).statusCode).toBe(200);
    expect((await untrusted.inject(via("2.2.2.2"))).statusCode).toBe(429);
  });
});

describe("relay client address (Build 1 fix)", () => {
  it("uses X-Forwarded-For only from a TRUST_PROXY hop", async () => {
    const { createServer } = await import("node:net");
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const a = s.address();
    const port = typeof a === "object" && a ? a.port : 0;
    await new Promise((r) => s.close(r));
    const { start } = await import("../src/index.js");
    const { stop } = await start(loadConfig({ NODE_ENV: "test", PORT: String(port), TRUST_PROXY: "127.0.0.1" }), { store: memoryStore(), logger: false }, "127.0.0.1");
    const WebSocket = (await import("ws")).default;
    const open = (ip: string) => new Promise<boolean>((ok) => {
      const w = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`, { headers: { "x-forwarded-for": ip } });
      w.on("open", () => ok(true));
      w.on("error", () => ok(false));
    });
    for (let i = 0; i < 20; i++) expect(await open("9.9.9.9")).toBe(true);
    expect(await open("9.9.9.9")).toBe(false);
    expect(await open("8.8.8.8")).toBe(true);
    await stop();
  });
});
