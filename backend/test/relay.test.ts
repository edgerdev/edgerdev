import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { hlKey, hlRoute, isAsterStream, MAX_CONN_PER_IP, rawText, startRelay, type Relay } from "../src/ws/relay.js";

type Fake = { wss: WebSocketServer; url: string; received: unknown[]; headers: Record<string, string | string[] | undefined>[]; send(o: unknown): void; dropAll(): void; close(): Promise<void> };

async function fakeUpstream(): Promise<Fake> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const received: unknown[] = [];
  const headers: Fake["headers"] = [];
  wss.on("connection", (ws, req) => {
    headers.push(req.headers);
    ws.on("message", (d) => received.push(JSON.parse(rawText(d))));
  });
  const port = (wss.address() as AddressInfo).port;
  return {
    wss, url: `ws://127.0.0.1:${String(port)}`, received, headers,
    send: (o) => { for (const c of wss.clients) c.send(JSON.stringify(o)); },
    dropAll: () => { for (const c of wss.clients) c.terminate(); },
    close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }),
  };
}

const until = async (fn: () => boolean, ms = 4000) => {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function setup(o: { allowedOrigins?: string[]; maxClients?: number; keepaliveMs?: number; clientPingMs?: number; clientIp?: (req: import("node:http").IncomingMessage) => string; now?: () => number } = {}) {
  const hl = await fakeUpstream();
  const aster = await fakeUpstream();
  const server: Server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const logs: string[] = [];
  const relay: Relay = startRelay(server, {
    hlUrl: hl.url, asterUrl: aster.url, asterHeaders: { referer: "https://www.asterdex-testnet.com/", origin: "https://www.asterdex-testnet.com", "user-agent": "Mozilla/5.0 test" },
    allowedOrigins: o.allowedOrigins ?? [], log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    keepaliveMs: o.keepaliveMs ?? 60_000, clientPingMs: o.clientPingMs ?? 60_000, maxClients: o.maxClients ?? 100, ...(o.clientIp ? { clientIp: o.clientIp } : {}), ...(o.now ? { now: o.now } : {}),
  });
  const base = `ws://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  cleanup.push(async () => { await relay.close(); await hl.close(); await aster.close(); await new Promise((r) => server.close(r)); });
  const client = async (path: string, headers: Record<string, string> = {}) => {
    const ws = new WebSocket(`${base}${path}`, { headers });
    const msgs: Record<string, unknown>[] = [];
    const waiters: { n: number; done: () => void }[] = [];
    ws.on("message", (d) => {
      msgs.push(JSON.parse(rawText(d)) as Record<string, unknown>);
      for (const w of waiters.filter((x) => msgs.length >= x.n)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.done();
      }
    });
    await new Promise<void>((res, rej) => { ws.on("open", () => res()); ws.on("error", rej); });
    /** Resolves on the message event that brings the count to n (no polling, no sleeps). */
    const received = (n: number) => (msgs.length >= n ? Promise.resolve() : new Promise<void>((done) => waiters.push({ n, done })));
    return { ws, msgs, received, send: (o: unknown) => ws.send(JSON.stringify(o)) };
  };
  return { hl, aster, relay, client, base, logs };
}

const allMids = { type: "allMids" };

/** A rate-window clock that moves 100 ms on every read: each message is well inside the 20-a-second limit, whatever the machine load. */
const steppingClock = () => {
  let t = 0;
  return () => (t += 100);
};

describe("HL relay (/ws)", () => {
  it("fans one upstream subscription out to many clients", async () => {
    const { hl, relay, client } = await setup();
    const a = await client("/ws");
    const b = await client("/ws");
    a.send({ method: "subscribe", subscription: allMids });
    b.send({ method: "subscribe", subscription: allMids });
    await until(() => hl.received.length === 1 && a.msgs.length === 1 && b.msgs.length === 1);
    expect(hl.wss.clients.size).toBe(1);
    expect(hl.received).toEqual([{ method: "subscribe", subscription: allMids }]);
    hl.send({ channel: "allMids", data: { mids: { BTC: "1" } } });
    await until(() => a.msgs.length === 2 && b.msgs.length === 2);
    expect(a.msgs[1]).toEqual({ channel: "allMids", data: { mids: { BTC: "1" } } });
    expect(relay.stats()).toMatchObject({ clients: 2, hlTopics: 1, hlOpen: true });
  });

  it("routes by coin: a client gets only what it asked for", async () => {
    const { hl, client } = await setup();
    const a = await client("/ws");
    const b = await client("/ws");
    a.send({ method: "subscribe", subscription: { type: "l2Book", coin: "BTC" } });
    b.send({ method: "subscribe", subscription: { type: "trades", coin: "ETH" } });
    await until(() => hl.received.length === 2);
    hl.send({ channel: "l2Book", data: { coin: "BTC", levels: [] } });
    hl.send({ channel: "trades", data: [{ coin: "ETH", px: "1" }] });
    hl.send({ channel: "l2Book", data: { coin: "SOL", levels: [] } });
    hl.send({ channel: "userFills", data: { user: "0x1" } });
    await until(() => a.msgs.length === 2 && b.msgs.length === 2);
    await new Promise((r) => setTimeout(r, 100));
    expect(a.msgs.map((m) => m.channel)).toEqual(["subscriptionResponse", "l2Book"]);
    expect(b.msgs.map((m) => m.channel)).toEqual(["subscriptionResponse", "trades"]);
  });

  it("refuses user channels, unknown methods, extra fields and junk", async () => {
    const { hl, client } = await setup();
    const a = await client("/ws");
    a.send({ method: "subscribe", subscription: { type: "userFills", user: "0x1" } });
    a.send({ method: "subscribe", subscription: { type: "l2Book", coin: "BTC", nSigFigs: 5 } });
    a.send({ method: "post", request: {} });
    a.ws.send("not json");
    a.send({ method: "ping" });
    await until(() => a.msgs.length === 5);
    expect(a.msgs.slice(0, 4).every((m) => m.channel === "error")).toBe(true);
    expect(a.msgs[4]).toEqual({ channel: "pong" });
    expect(hl.received).toHaveLength(0);
  });

  it("unsubscribes upstream when the last client leaves, then closes the upstream", async () => {
    const { hl, client, relay } = await setup();
    const a = await client("/ws");
    const b = await client("/ws");
    a.send({ method: "subscribe", subscription: allMids });
    b.send({ method: "subscribe", subscription: allMids });
    await until(() => hl.received.length === 1 && b.msgs.length === 1);
    a.send({ method: "unsubscribe", subscription: allMids });
    await until(() => a.msgs.length === 2);
    expect(hl.received).toHaveLength(1);
    b.ws.close();
    await until(() => relay.stats().hlTopics === 0 && !relay.stats().hlOpen);
  });

  it("sends the keepalive ping upstream", async () => {
    const { hl, client } = await setup({ keepaliveMs: 100 });
    const a = await client("/ws");
    a.send({ method: "subscribe", subscription: allMids });
    await until(() => hl.received.some((m) => JSON.stringify(m) === JSON.stringify({ method: "ping" })), 3000);
  });

  it("reconnects after an upstream drop and subscribes again", async () => {
    const { hl, client, logs } = await setup();
    const a = await client("/ws");
    a.send({ method: "subscribe", subscription: { type: "candle", coin: "BTC", interval: "1m" } });
    await until(() => hl.received.length === 1);
    hl.dropAll();
    await until(() => hl.received.length === 2, 5000);
    expect(hl.received[1]).toEqual({ method: "subscribe", subscription: { type: "candle", coin: "BTC", interval: "1m" } });
    hl.send({ channel: "candle", data: { s: "BTC", i: "1m", c: "1" } });
    await until(() => a.msgs.some((m) => m.channel === "candle"));
    expect(logs.filter((l) => l.includes("upstream connected"))).toHaveLength(2);
  });

  it("limits subscriptions per client", async () => {
    const { client } = await setup({ now: steppingClock() });
    const a = await client("/ws");
    for (let i = 0; i < 51; i++) a.send({ method: "subscribe", subscription: { type: "l2Book", coin: `C${String(i)}` } });
    await a.received(51);
    expect(a.msgs[50]).toEqual({ channel: "error", data: "too many subscriptions" });
  });

  it("closes a client that floods messages", async () => {
    const { client } = await setup();
    const a = await client("/ws");
    const closed = new Promise<number>((r) => a.ws.on("close", (code) => r(code)));
    for (let i = 0; i < 40; i++) a.send({ method: "ping" });
    expect(await closed).toBe(1008);
  });
});

describe("Aster relay (/aster-stream)", () => {
  it("subscribes from the query, routes by stream, sends the spec headers upstream", async () => {
    const { aster, client } = await setup();
    const a = await client("/aster-stream?streams=btcusdt@markPrice/ethusdt@depth5");
    await until(() => aster.received.length === 1);
    expect(aster.received[0]).toMatchObject({ method: "SUBSCRIBE", params: ["btcusdt@markPrice", "ethusdt@depth5"] });
    expect(aster.headers[0]?.origin).toBe("https://www.asterdex-testnet.com");
    expect(aster.headers[0]?.["user-agent"]).toBe("Mozilla/5.0 test");
    aster.send({ stream: "btcusdt@markPrice", data: { p: "1" } });
    aster.send({ stream: "solusdt@markPrice", data: { p: "2" } });
    await until(() => a.msgs.length === 2);
    expect(a.msgs[1]).toEqual({ stream: "btcusdt@markPrice", data: { p: "1" } });
  });

  it("handles SUBSCRIBE, LIST and UNSUBSCRIBE messages and refuses bad streams", async () => {
    const { aster, client } = await setup();
    const a = await client("/aster-stream");
    a.send({ method: "SUBSCRIBE", params: ["!markPrice@arr@1s"], id: 7 });
    await until(() => aster.received.length === 1 && a.msgs.length === 1);
    expect(a.msgs[0]).toEqual({ result: null, id: 7 });
    a.send({ method: "LIST_SUBSCRIPTIONS", id: 8 });
    a.send({ method: "SUBSCRIBE", params: ["listenkeyabcdefghijklmnopqrstuvwxyz0123456789"], id: 9 });
    a.send({ method: "SUBSCRIBE", params: [{ x: 1 }], id: 10 });
    a.send({ method: "OTHER", id: 11 });
    a.ws.send("junk");
    a.send({ method: "UNSUBSCRIBE", params: ["!markPrice@arr@1s"], id: 12 });
    await until(() => a.msgs.length === 7);
    expect(a.msgs[1]).toEqual({ result: ["!markPrice@arr@1s"], id: 8 });
    expect(a.msgs[2]).toHaveProperty("error");
    expect(a.msgs[3]).toHaveProperty("error");
    expect(a.msgs[4]).toHaveProperty("error");
    expect(a.msgs[5]).toHaveProperty("error");
    expect(a.msgs[6]).toEqual({ result: null, id: 12 });
  });

  it("caps streams per client", async () => {
    const { client } = await setup();
    const a = await client("/aster-stream");
    a.send({ method: "SUBSCRIBE", params: Array.from({ length: 51 }, (_, i) => `c${String(i)}usdt@markPrice`), id: 1 });
    await until(() => a.msgs.length === 1);
    expect(a.msgs[0]).toMatchObject({ error: { msg: "too many streams" } });
  });
});

describe("relay gate", () => {
  it("checks the browser origin when ALLOWED_ORIGINS is set", async () => {
    const { client } = await setup({ allowedOrigins: ["https://app.example"] });
    await expect(client("/ws", { origin: "https://evil.example" })).rejects.toThrow();
    await expect(client("/ws")).rejects.toThrow();
    const ok = await client("/ws", { origin: "https://app.example" });
    expect(ok.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("refuses unknown paths and too many clients", async () => {
    const { client } = await setup({ maxClients: 1 });
    await expect(client("/other")).rejects.toThrow();
    await client("/ws");
    await expect(client("/ws")).rejects.toThrow();
  });

  it("drops clients that stop answering pings", async () => {
    const { client, relay } = await setup({ clientPingMs: 50 });
    const a = await client("/ws");
    (a.ws as unknown as { pong: () => void }).pong = () => undefined;
    a.ws.removeAllListeners("ping");
    // the ws client auto-answers pings; simulate a dead client by pausing its socket
    (a.ws as unknown as { _socket: { pause: () => void } })._socket.pause();
    await until(() => relay.stats().clients === 0, 3000);
  });
});

describe("relay connection limits (Build 1 fix)", () => {
  it("one address cannot take every slot, even with a forged Origin; a closed slot is given back", async () => {
    const { client } = await setup({ allowedOrigins: ["https://app.example"], maxClients: 100 });
    const mine = [];
    for (let i = 0; i < MAX_CONN_PER_IP; i++) mine.push(await client("/ws", { origin: "https://app.example" }));
    await expect(client("/ws", { origin: "https://app.example" })).rejects.toThrow(/429/);
    mine[0]?.ws.close();
    await new Promise((r) => setTimeout(r, 100));
    const again = await client("/ws", { origin: "https://app.example" });
    expect(again.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("other addresses still connect while one is at its cap", async () => {
    const { client } = await setup({ clientIp: (req) => String(req.headers["x-test-ip"] ?? "x") });
    for (let i = 0; i < MAX_CONN_PER_IP; i++) await client("/ws", { "x-test-ip": "1.1.1.1" });
    await expect(client("/ws", { "x-test-ip": "1.1.1.1" })).rejects.toThrow(/429/);
    const other = await client("/ws", { "x-test-ip": "2.2.2.2" });
    expect(other.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("caps distinct Hyperliquid topics across all clients", async () => {
    // no real sleeps: a stepping clock keeps every client under its message rate, and each client waits on the
    // message event of its 50th answer (Build 6: reliable under full load)
    const { client } = await setup({ clientIp: (req) => String(req.headers["x-test-ip"] ?? "x"), now: steppingClock() });
    let refused = 0;
    let clients = 0;
    for (let n = 0; n < 21 && refused === 0; n++) {
      const c = await client("/ws", { "x-test-ip": `10.0.0.${String(n)}` });
      clients++;
      for (let i = 0; i < 50; i++) c.send({ method: "subscribe", subscription: { type: "l2Book", coin: `C${String(n)}x${String(i)}` } });
      await c.received(50);
      refused = c.msgs.filter((m) => m.data === "relay is at its subscription limit").length;
    }
    // 1,000 topics = 20 clients of 50: the 21st client's every subscription is refused
    expect(clients).toBe(21);
    expect(refused).toBe(50);
  }, 30_000);
});

describe("relay helpers", () => {
  it("hlKey and hlRoute agree", () => {
    for (const sub of [allMids, { type: "l2Book", coin: "BTC" }, { type: "trades", coin: "ETH" }, { type: "candle", coin: "BTC", interval: "1h" }, { type: "bbo", coin: "SOL" }, { type: "activeAssetCtx", coin: "BTC" }]) {
      const k = hlKey(sub);
      expect("key" in k).toBe(true);
    }
    expect(hlKey(null)).toHaveProperty("error");
    expect(hlKey([1])).toHaveProperty("error");
    expect(hlKey({ type: "candle", coin: "BTC" })).toHaveProperty("error");
    expect(hlRoute(null)).toBeNull();
    expect(hlRoute({ channel: "trades", data: [] })).toBeNull();
    expect(hlRoute({ channel: "l2Book", data: [] })).toBeNull();
    expect(hlRoute({ channel: "candle", data: { s: 1 } })).toBeNull();
    expect(hlRoute({ channel: "bbo", data: { coin: "BTC" } })).toBe((hlKey({ type: "bbo", coin: "BTC" }) as { key: string }).key);
    expect(isAsterStream("btcusdt@kline_1m")).toBe(true);
    expect(isAsterStream("!bookTicker")).toBe(true);
    expect(isAsterStream("BTCUSDT@x")).toBe(false);
    expect(isAsterStream(5)).toBe(false);
  });
});
