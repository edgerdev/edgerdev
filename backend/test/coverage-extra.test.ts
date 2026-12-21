import { createServer } from "node:net";
import type { IncomingMessage } from "node:http";
import { PassThrough as Stream } from "node:stream";
import { Redis as IORedis, type Redis } from "ioredis";
import { Wallet } from "ethers";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadConfig, REDIS_KEY_PREFIX } from "../src/config.js";
import { AGENT_SECRET, freshAuth, SECRET, siweMessage } from "./helpers.js";
import { start } from "../src/index.js";
import { IMAGE_MAX_BYTES, ImageRefused, readImageResponse } from "../src/lib/image-guard.js";
import { redisStore } from "../src/lib/store.js";
import { memoryStore } from "../src/lib/store.js";

function fakeRes(status: number, headers: Record<string, string>, chunks: Buffer[], fail = false): IncomingMessage {
  const s = new Stream() as unknown as IncomingMessage & Stream;
  Object.assign(s, { statusCode: status, headers });
  setTimeout(() => {
    if (fail) {
      s.emit("error", new Error("reset"));
      return;
    }
    for (const c of chunks) s.write(c);
    s.end();
  }, 5);
  return s;
}
const read = (res: IncomingMessage) => new Promise<{ contentType: string; body: Buffer }>((ok, no) => readImageResponse(res, ok, no));

describe("image response checks", () => {
  it("accepts a small png", async () => {
    const r = await read(fakeRes(200, { "content-type": "image/png; charset=binary" }, [Buffer.from("png")]));
    expect(r.contentType).toBe("image/png");
    expect(r.body.toString()).toBe("png");
  });
  it.each([
    [() => fakeRes(404, { "content-type": "image/png" }, []), 502],
    [() => fakeRes(200, { "content-type": "text/html" }, []), 415],
    [() => fakeRes(200, { "content-type": "image/svg+xml" }, []), 415],
    [() => fakeRes(200, { "content-type": "image/png", "content-length": String(IMAGE_MAX_BYTES + 1) }, []), 413],
    [() => fakeRes(200, { "content-type": "image/png" }, [Buffer.alloc(IMAGE_MAX_BYTES), Buffer.alloc(10)]), 413],
    [() => fakeRes(200, { "content-type": "image/png" }, [], true), 502],
  ])("refuses bad answers (%#)", async (make, status) => {
    await expect(read(make())).rejects.toSatisfy((e) => e instanceof ImageRefused && e.status === status);
  });
});

describe("redis store", () => {
  it("maps calls to redis commands", async () => {
    const calls: unknown[][] = [];
    const fake = {
      get: (...a: unknown[]) => (calls.push(["get", ...a]), Promise.resolve("v")),
      set: (...a: unknown[]) => (calls.push(["set", ...a]), Promise.resolve(a.includes("NX") ? null : "OK")),
      getdel: (...a: unknown[]) => (calls.push(["getdel", ...a]), Promise.resolve("t")),
      del: (...a: unknown[]) => (calls.push(["del", ...a]), Promise.resolve(1)),
    } as unknown as Redis;
    const s = redisStore(fake, () => true);
    expect(s.available()).toBe(true);
    expect(await s.get("a")).toBe("v");
    await s.set("a", "1");
    await s.set("a", "1", 5);
    expect(await s.setIfAbsent("a", "1", 5)).toBe(false);
    expect(await s.take("a")).toBe("t");
    await s.del("a");
    expect(calls).toEqual([["get", "a"], ["set", "a", "1"], ["set", "a", "1", "EX", 5], ["set", "a", "1", "EX", 5, "NX"], ["getdel", "a"], ["del", "a"]]);
  });
});

const testRedis = process.env.TEST_REDIS_URL ?? "";

/** A direct client with the app's key prefix, for checks and for removing the keys this test made. */
function realStore(url: string) {
  const r = new IORedis(url, { keyPrefix: REDIS_KEY_PREFIX, lazyConnect: false, maxRetriesPerRequest: 1 });
  return { get: (k: string) => r.get(k), del: (k: string) => r.del(k), close: () => r.quit() };
}
describe.runIf(testRedis !== "")("real redis (TEST_REDIS_URL)", () => {
  it("runs sign-in, fresh-auth, the agent keystore and the cache on real Redis", async () => {
    const config = loadConfig({ NODE_ENV: "test", PORT: String(await freePort()), REDIS_URL: testRedis, SESSION_JWT_SECRET: SECRET, AGENT_KEY_ENCRYPTION_SECRET: AGENT_SECRET, SIWE_DOMAIN: "app.example", SIWE_URI: "https://app.example" });
    const { app, stop } = await start(config, { logger: false }, "127.0.0.1");
    expect(app.redisOk).toBe(true);
    const wallet = Wallet.createRandom();
    const owner = wallet.address.toLowerCase();
    try {
      // sign-in: the nonce lives in Redis and is taken once (GETDEL)
      const { nonce } = (await app.inject({ method: "GET", url: "/api/auth/nonce" })).json<{ nonce: string }>();
      const message = siweMessage({ address: wallet.address, nonce, issuedAt: new Date().toISOString() });
      const signature = await wallet.signMessage(message);
      const ok = await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message, signature } });
      expect(ok.statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message, signature } })).statusCode).toBe(401);
      const token = ok.json<{ token: string }>().token;
      // fresh-auth marks in Redis unlock the canary
      await freshAuth(app, wallet, token);
      expect((await app.inject({ method: "POST", url: "/api/auth/canary/reveal", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
      // agent keystore stored encrypted in Redis
      const created = await app.inject({ method: "POST", url: "/api/aster-agent", headers: { authorization: `Bearer ${token}` } });
      expect(created.statusCode).toBe(200);
      const info = await app.inject({ method: "GET", url: "/api/aster-agent", headers: { authorization: `Bearer ${token}` } });
      expect(info.json()).toMatchObject({ status: "pending" });
      const raw = await realStore(testRedis).get(`aster:agent:${owner}`);
      expect(raw).not.toBeNull();
      expect(raw).not.toMatch(/0x[0-9a-f]{64}/i);
    } finally {
      const st = realStore(testRedis);
      await st.del(`aster:agent:${owner}`);
      await st.close();
      await stop();
    }
  });
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const a = s.address();
  await new Promise((r) => s.close(r));
  return typeof a === "object" && a ? a.port : 0;
}

describe("start()", () => {
  it("listens, answers /health and opens the relay", async () => {
    const config = loadConfig({ NODE_ENV: "test", PORT: String(await freePort()) });
    const { app, relay, stop } = await start(config, { store: memoryStore(), logger: false }, "127.0.0.1");
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const r = await fetch(`http://127.0.0.1:${String(port)}/health`);
    expect(r.status).toBe(200);
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
    await new Promise<void>((ok, no) => { ws.on("open", () => ok()); ws.on("error", no); });
    expect(relay.stats().clients).toBe(1);
    ws.close();
    await stop();
  });

  it("refuses to start when the port is taken (hard exit, never another port)", async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const addr = blocker.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    await expect(start(loadConfig({ NODE_ENV: "test", PORT: String(port) }), { store: memoryStore(), logger: false }, "127.0.0.1")).rejects.toThrow(/EADDRINUSE/);
    await new Promise((r) => blocker.close(r));
  });
});
