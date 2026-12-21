/**
 * Fan-out WebSocket relay (spec §4.1 ws/relay): /ws to Hyperliquid (50 s keepalive) and /aster-stream to Aster
 * (spec headers). One upstream connection per venue, shared by every client; subscriptions are reference-counted,
 * re-sent after an upstream reconnect, and dropped upstream when the last client leaves.
 * Only public market channels are relayed (SPEC_NOTES N-026).
 */
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import { canonical } from "../routes/hl.js";

export type Log = { info: (m: string) => void; warn: (m: string) => void };
export type UpstreamFactory = (url: string, headers: Record<string, string>) => WebSocket;

export type RelayOptions = {
  hlUrl: string;
  asterUrl: string;
  asterHeaders: Record<string, string>;
  /** Allowed browser origins; empty = any (development), as for CORS. */
  allowedOrigins: readonly string[];
  log: Log;
  connect?: UpstreamFactory;
  keepaliveMs?: number;
  clientPingMs?: number;
  maxClients?: number;
  /** The client address of an upgrade request (proxy-aware); default: the socket's remote address. */
  clientIp?: (req: IncomingMessage) => string;
  /** The clock of the per-client message-rate window (tests pass their own); default Date.now. */
  now?: () => number;
};

const MAX_PAYLOAD = 16 * 1024;
const MAX_SUBS_PER_CLIENT = 50;
const MAX_ASTER_STREAMS = 200;
/** Distinct Hyperliquid topics across all clients (one upstream connection carries them all). */
const MAX_HL_TOPICS = 1000;
/** Open relay connections from one client address. */
export const MAX_CONN_PER_IP = 20;
const MAX_MSGS_PER_SEC = 20;
const MAX_BUFFERED = 1024 * 1024;

/** RawData (Buffer, ArrayBuffer or Buffer[]) as UTF-8 text. */
export function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.from(data).toString("utf8");
}

type Client = WebSocket & { alive?: boolean; msgs?: number; windowStart?: number };

/** One upstream socket with reconnect, keepalive and a send queue paced for upstream message limits. */
class Upstream {
  private ws: WebSocket | null = null;
  private retry = 0;
  private timer: NodeJS.Timeout | null = null;
  private keepalive: NodeJS.Timeout | null = null;
  private queue: string[] = [];
  private pump: NodeJS.Timeout | null = null;
  private wanted = false;

  constructor(
    private readonly name: string,
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly connectFn: UpstreamFactory,
    private readonly log: Log,
    private readonly keepaliveMs: number,
    private readonly ping: ((ws: WebSocket) => void) | null,
    private readonly onOpen: () => string[],
    private readonly onMessage: (raw: string) => void,
  ) {}

  /** Opens the connection if it is not open or opening. */
  ensure(): void {
    this.wanted = true;
    if (this.ws || this.timer) return;
    const ws = this.connectFn(this.url, this.headers);
    this.ws = ws;
    ws.on("open", () => {
      this.retry = 0;
      this.log.info(`[WS] ${this.name} upstream connected`);
      this.queue = this.onOpen();
      this.startPump();
      if (this.ping) {
        const ping = this.ping;
        this.keepalive = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ping(ws);
        }, this.keepaliveMs);
      }
    });
    ws.on("message", (data: RawData) => {
      this.onMessage(rawText(data));
    });
    ws.on("error", (e: Error) => {
      this.log.warn(`[WS] Upstream error (${this.name}: ${e.message})`);
    });
    ws.on("close", () => {
      this.cleanup();
      if (!this.wanted) return;
      const delay = Math.min(1000 * 2 ** this.retry, 30_000);
      this.retry++;
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.wanted) this.ensure();
      }, delay);
    });
  }

  /** Sends now if open (queued and paced), otherwise the message is rebuilt by onOpen after connecting. */
  send(msg: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.queue.push(msg);
      this.startPump();
    } else this.ensure();
  }

  private startPump(): void {
    if (this.pump) return;
    this.pump = setInterval(() => {
      const next = this.queue.shift();
      if (next === undefined) {
        if (this.pump) clearInterval(this.pump);
        this.pump = null;
        return;
      }
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(next);
    }, 120);
  }

  private cleanup(): void {
    if (this.keepalive) clearInterval(this.keepalive);
    if (this.pump) clearInterval(this.pump);
    this.keepalive = null;
    this.pump = null;
    this.queue = [];
    this.ws = null;
  }

  /** Closes and stops reconnecting. */
  stop(): void {
    this.wanted = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const ws = this.ws;
    this.cleanup();
    ws?.terminate();
  }

  get open(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }
}

/** Reference-counted topic → clients map. */
class Topics {
  readonly byKey = new Map<string, Set<Client>>();
  readonly byClient = new Map<Client, Set<string>>();

  /** Adds; gives true when this is the first client on the key. */
  add(c: Client, key: string): boolean {
    let set = this.byKey.get(key);
    const first = !set;
    if (!set) this.byKey.set(key, (set = new Set()));
    set.add(c);
    let mine = this.byClient.get(c);
    if (!mine) this.byClient.set(c, (mine = new Set()));
    mine.add(key);
    return first;
  }

  /** Removes; gives true when the key has no clients left. */
  remove(c: Client, key: string): boolean {
    this.byClient.get(c)?.delete(key);
    const set = this.byKey.get(key);
    if (!set?.delete(c)) return false;
    if (set.size === 0) {
      this.byKey.delete(key);
      return true;
    }
    return false;
  }

  /** Removes a client everywhere; gives the keys that became empty. */
  drop(c: Client): string[] {
    const keys = [...(this.byClient.get(c) ?? [])];
    this.byClient.delete(c);
    return keys.filter((k) => this.remove(c, k));
  }

  count(c: Client): number {
    return this.byClient.get(c)?.size ?? 0;
  }
}

function deliver(clients: Iterable<Client>, raw: string): void {
  for (const c of clients) {
    if (c.readyState !== WebSocket.OPEN) continue;
    if (c.bufferedAmount > MAX_BUFFERED) {
      c.terminate();
      continue;
    }
    c.send(raw);
  }
}

const reply = (c: Client, obj: unknown) => {
  if (c.readyState === WebSocket.OPEN) c.send(JSON.stringify(obj));
};

/** True when a client is over its message rate; resets each second. */
function overRate(c: Client, clock: () => number): boolean {
  const now = clock();
  if (c.windowStart === undefined || now - c.windowStart >= 1000) {
    c.windowStart = now;
    c.msgs = 0;
  }
  c.msgs = (c.msgs ?? 0) + 1;
  return c.msgs > MAX_MSGS_PER_SEC;
}

/** Allowed HL subscriptions: public types only, with exactly these fields (SPEC_NOTES N-026). */
const HL_FIELDS: Record<string, string[]> = { allMids: [], l2Book: ["coin"], trades: ["coin"], candle: ["coin", "interval"], bbo: ["coin"], activeAssetCtx: ["coin"] };

/** Validates an HL subscription; gives its canonical key or an error. */
export function hlKey(sub: unknown): { key: string } | { error: string } {
  if (typeof sub !== "object" || sub === null || Array.isArray(sub)) return { error: "subscription must be an object" };
  const s = sub as Record<string, unknown>;
  const fields = typeof s.type === "string" ? HL_FIELDS[s.type] : undefined;
  if (!fields) return { error: "only public market channels are relayed" };
  const keys = Object.keys(s).filter((k) => k !== "type");
  if (keys.length !== fields.length || !fields.every((f) => typeof s[f] === "string" && /^[A-Za-z0-9:@/_-]{1,40}$/.test(s[f]))) {
    return { error: `${s.type as string} takes exactly: ${fields.join(", ") || "no fields"}` };
  }
  return { key: canonical(s) };
}

/** The subscription key an HL upstream message belongs to, or null. */
export function hlRoute(msg: unknown): string | null {
  if (typeof msg !== "object" || msg === null) return null;
  const { channel, data } = msg as { channel?: unknown; data?: unknown };
  const d = data as Record<string, unknown> | unknown[] | undefined;
  switch (channel) {
    case "allMids":
      return canonical({ type: "allMids" });
    case "l2Book":
    case "bbo":
    case "activeAssetCtx":
      return d && !Array.isArray(d) && typeof d.coin === "string" ? canonical({ type: channel, coin: d.coin }) : null;
    case "trades": {
      const first = Array.isArray(d) ? (d[0] as Record<string, unknown> | undefined) : undefined;
      return first && typeof first.coin === "string" ? canonical({ type: "trades", coin: first.coin }) : null;
    }
    case "candle":
      return d && !Array.isArray(d) && typeof d.s === "string" && typeof d.i === "string" ? canonical({ type: "candle", coin: d.s, interval: d.i }) : null;
    default:
      return null;
  }
}

const ASTER_STREAM = /^([a-z0-9]{2,24}@[A-Za-z0-9_@]{2,40}|![A-Za-z]{2,20}@arr(@1s)?|!bookTicker)$/;

/** True for an Aster public market stream name. */
export const isAsterStream = (s: unknown): s is string => typeof s === "string" && ASTER_STREAM.test(s);

export type Relay = { close(): Promise<void>; stats(): { clients: number; hlTopics: number; asterTopics: number; hlOpen: boolean; asterOpen: boolean } };

/** Attaches the relay to an HTTP server's upgrade event. Call after listen (spec §1 boot order). */
export function startRelay(server: Server, o: RelayOptions): Relay {
  const clock = o.now ?? Date.now;
  const connect: UpstreamFactory = o.connect ?? ((url, headers) => new WebSocket(url, { headers, maxPayload: 8 * 1024 * 1024 }));
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  const hlTopics = new Topics();
  const asterTopics = new Topics();
  const maxClients = o.maxClients ?? 2000;
  const clientIp = o.clientIp ?? ((req: IncomingMessage) => req.socket.remoteAddress ?? "unknown");
  const perIp = new Map<string, number>();

  const hl = new Upstream("HL", o.hlUrl, {}, connect, o.log, o.keepaliveMs ?? 50_000, (ws) => {
    ws.send(JSON.stringify({ method: "ping" }));
  }, () => [...hlTopics.byKey.keys()].map((k) => JSON.stringify({ method: "subscribe", subscription: JSON.parse(k) as unknown })), (raw) => {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const key = hlRoute(msg);
    const clients = key === null ? undefined : hlTopics.byKey.get(key);
    if (clients) deliver(clients, raw);
  });

  let asterId = 1;
  const asterBatch = (method: "SUBSCRIBE" | "UNSUBSCRIBE", params: string[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < params.length; i += 50) out.push(JSON.stringify({ method, params: params.slice(i, i + 50), id: asterId++ }));
    return out;
  };
  const aster = new Upstream("Aster", `${o.asterUrl}/stream`, o.asterHeaders, connect, o.log, o.keepaliveMs ?? 50_000, null, () => asterBatch("SUBSCRIBE", [...asterTopics.byKey.keys()]), (raw) => {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const stream = (msg as { stream?: unknown }).stream;
    const clients = typeof stream === "string" ? asterTopics.byKey.get(stream) : undefined;
    if (clients) deliver(clients, raw);
  });

  const maybeStop = () => {
    if (hlTopics.byKey.size === 0) hl.stop();
    if (asterTopics.byKey.size === 0) aster.stop();
  };

  const asterSub = (c: Client, input: unknown[], id: unknown): void => {
    if (!input.every(isAsterStream)) {
      const bad = input.find((s) => !isAsterStream(s));
      return reply(c, { error: { code: 2, msg: `stream not allowed: ${String(bad).slice(0, 60)}` }, id });
    }
    const streams = input;
    if (asterTopics.count(c) + streams.length > MAX_SUBS_PER_CLIENT) return reply(c, { error: { code: 3, msg: "too many streams" }, id });
    const fresh = streams.filter((s) => !asterTopics.byKey.has(s));
    if (asterTopics.byKey.size + fresh.length > MAX_ASTER_STREAMS) return reply(c, { error: { code: 4, msg: "relay is at its stream limit" }, id });
    for (const s of streams) asterTopics.add(c, s);
    if (fresh.length) {
      if (aster.open) for (const m of asterBatch("SUBSCRIBE", fresh)) aster.send(m);
      else aster.ensure();
    }
    reply(c, { result: null, id });
  };

  const onHl = (c: Client) => {
    c.on("message", (data: RawData) => {
      if (overRate(c, clock)) return c.close(1008, "too many messages");
      let m: { method?: unknown; subscription?: unknown };
      try {
        m = JSON.parse(rawText(data)) as typeof m;
      } catch {
        return reply(c, { channel: "error", data: "messages must be JSON" });
      }
      if (m.method === "ping") return reply(c, { channel: "pong" });
      if (m.method !== "subscribe" && m.method !== "unsubscribe") return reply(c, { channel: "error", data: "only subscribe, unsubscribe and ping" });
      const k = hlKey(m.subscription);
      if ("error" in k) return reply(c, { channel: "error", data: k.error });
      if (m.method === "subscribe") {
        if (hlTopics.count(c) >= MAX_SUBS_PER_CLIENT) return reply(c, { channel: "error", data: "too many subscriptions" });
        if (!hlTopics.byKey.has(k.key) && hlTopics.byKey.size >= MAX_HL_TOPICS) return reply(c, { channel: "error", data: "relay is at its subscription limit" });
        if (hlTopics.add(c, k.key)) hl.send(JSON.stringify({ method: "subscribe", subscription: m.subscription }));
      } else if (hlTopics.remove(c, k.key)) {
        hl.send(JSON.stringify({ method: "unsubscribe", subscription: m.subscription }));
        maybeStop();
      }
      reply(c, { channel: "subscriptionResponse", data: { method: m.method, subscription: m.subscription } });
    });
    c.on("close", () => {
      for (const key of hlTopics.drop(c)) hl.send(JSON.stringify({ method: "unsubscribe", subscription: JSON.parse(key) as unknown }));
      maybeStop();
    });
  };

  const onAster = (c: Client, req: IncomingMessage) => {
    const q = new URL(req.url ?? "/", "http://relay").searchParams.get("streams");
    if (q) asterSub(c, q.split("/").filter(Boolean), null);
    c.on("message", (data: RawData) => {
      if (overRate(c, clock)) return c.close(1008, "too many messages");
      let m: { method?: unknown; params?: unknown; id?: unknown };
      try {
        m = JSON.parse(rawText(data)) as typeof m;
      } catch {
        return reply(c, { error: { code: 1, msg: "messages must be JSON" } });
      }
      const params = Array.isArray(m.params) ? (m.params as unknown[]) : [];
      if (m.method === "SUBSCRIBE") return asterSub(c, params, m.id);
      if (m.method === "UNSUBSCRIBE") {
        const gone = params.filter(isAsterStream).filter((s) => asterTopics.remove(c, s));
        if (gone.length && aster.open) for (const msg of asterBatch("UNSUBSCRIBE", gone)) aster.send(msg);
        maybeStop();
        return reply(c, { result: null, id: m.id });
      }
      if (m.method === "LIST_SUBSCRIPTIONS") return reply(c, { result: [...(asterTopics.byClient.get(c) ?? [])], id: m.id });
      return reply(c, { error: { code: 1, msg: "only SUBSCRIBE, UNSUBSCRIBE and LIST_SUBSCRIPTIONS" }, id: m.id });
    });
    c.on("close", () => {
      const gone = asterTopics.drop(c);
      if (gone.length && aster.open) for (const msg of asterBatch("UNSUBSCRIBE", gone)) aster.send(msg);
      maybeStop();
    });
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? "/", "http://relay").pathname;
    if (path !== "/ws" && path !== "/aster-stream") return void socket.destroy();
    const origin = req.headers.origin;
    if (o.allowedOrigins.length > 0 && (origin === undefined || !o.allowedOrigins.includes(origin))) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return void socket.destroy();
    }
    if (wss.clients.size >= maxClients) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return void socket.destroy();
    }
    // one address cannot take every slot: a non-browser client can send any Origin
    const ip = clientIp(req);
    const open = perIp.get(ip) ?? 0;
    if (open >= MAX_CONN_PER_IP) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      return void socket.destroy();
    }
    perIp.set(ip, open + 1);
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      const n = (perIp.get(ip) ?? 1) - 1;
      if (n <= 0) perIp.delete(ip);
      else perIp.set(ip, n);
    };
    socket.once("close", release);
    wss.handleUpgrade(req, socket, head, (ws) => {
      const c = ws as Client;
      c.once("close", release);
      c.alive = true;
      c.on("pong", () => {
        c.alive = true;
      });
      c.on("error", () => {
        c.terminate();
      });
      if (path === "/ws") onHl(c);
      else onAster(c, req);
    });
  };
  server.on("upgrade", onUpgrade);

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      const c = ws as Client;
      if (!c.alive) {
        c.terminate();
        continue;
      }
      c.alive = false;
      c.ping();
    }
  }, o.clientPingMs ?? 30_000);

  return {
    close: () =>
      new Promise((resolve) => {
        clearInterval(heartbeat);
        server.off("upgrade", onUpgrade);
        hl.stop();
        aster.stop();
        for (const c of wss.clients) c.terminate();
        wss.close(() => {
          resolve();
        });
      }),
    stats: () => ({ clients: wss.clients.size, hlTopics: hlTopics.byKey.size, asterTopics: asterTopics.byKey.size, hlOpen: hl.open, asterOpen: aster.open }),
  };
}
