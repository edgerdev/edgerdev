/** Build 3 units: alerts (playbook 06b), the monitor and uptime, the status page, screening lists, IP-country. */
import { NETWORKS } from "../src/card/izipay-api.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createAlerts, formatAlert, NO_ALERTS, redact } from "../src/alerts/alerts.js";
import { createMonitor, uptimeDays, VENUE_FAILS_TO_ALERT } from "../src/alerts/monitor.js";
import { createGeoip, EEA, GEOIP_FILE, geofence, GeoTable } from "../src/card/geoip.js";
import { createScreening, parseAddressJson, parseOfac, SCREENING_SOURCES } from "../src/card/screening.js";
import { memoryStore, type Store } from "../src/lib/store.js";
import { clock, makeApp } from "./helpers.js";
import { alertRecorder } from "./card-helpers.js";

const TOKEN = `123456789:${"A".repeat(35)}`;

/** A fake Telegram: records bodies; `answers` scripts the replies. */
function telegram(answers: (number | "net" | { status: 429; retry?: number })[] = []) {
  const bodies: { chat_id: string; text: string }[] = [];
  const urls: string[] = [];
  const fetch = (url: string, init?: RequestInit) => {
    urls.push(url);
    const a = answers.shift() ?? 200;
    if (a === "net") return Promise.reject(new Error("network down"));
    bodies.push(JSON.parse(init?.body as string) as { chat_id: string; text: string });
    if (typeof a === "object") return Promise.resolve(new Response(JSON.stringify({ ok: false, parameters: a.retry === undefined ? {} : { retry_after: a.retry } }), { status: 429 }));
    return Promise.resolve(new Response("{}", { status: a }));
  };
  return { fetch, bodies, urls };
}

function alertsWith(tg: ReturnType<typeof telegram>, o: { store?: Store; now?: () => number; sleeps?: number[]; perMinute?: number } = {}) {
  const c = clock();
  const sleeps = o.sleeps ?? [];
  return {
    c,
    a: createAlerts({
      token: TOKEN,
      chatId: "-1000000000001",
      staffChatId: "",
      fetch: tg.fetch,
      store: o.store ?? memoryStore(c.now),
      now: o.now ?? c.now,
      sleep: (ms) => {
        sleeps.push(ms);
        c.advance(ms);
        return Promise.resolve();
      },
      log: { warn: () => undefined },
      ...(o.perMinute ? { perMinute: o.perMinute } : {}),
    }),
    sleeps,
  };
}

const INFO = { what: "Something broke.", where: "backend", action: "Dev checks." };

describe("alerts: post style (playbook 06b)", () => {
  it("first line, project name, then what happened, where, what to do", () => {
    const t = formatAlert("alert", "reconcile-stuck", INFO, "red");
    expect(t.split("\n")).toEqual(["🔴 ALERT · reconcile-stuck", "Project: EDGER ONE", "", "What happened: Something broke.", "Where: backend", "What to do: Dev checks."]);
    expect(formatAlert("alert", "x", INFO, "yellow").startsWith("🟡 ALERT · x")).toBe(true);
    expect(formatAlert("cleared", "x", null, "red", "Redis answers again")).toBe("🟢 CLEARED · x\nProject: EDGER ONE\n(Redis answers again)");
  });

  it("never lets a secret, a full address or a URL with a key through", () => {
    const dirty = `token ${TOKEN} bearer abc.def key izpk_live_abcdef addr 0x1234567890abcdef1234567890abcdef12345678 tron TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ url https://api.example.com/v1/x?key=SECRET pk 0x${"ab".repeat(32)}`;
    const clean = redact(dirty);
    for (const bad of [TOKEN, "abc.def", "izpk_live_abcdef", "1234567890abcdef1234567890abcdef12345678", "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ", "SECRET", "/v1/x", "ab".repeat(32)]) expect(clean).not.toContain(bad);
    expect(clean).toContain("0x1234…5678");
    expect(clean).toContain("TJYe…P3iJ");
    expect(clean).toContain("https://api.example.com");
  });
});

describe("alerts: delivery and limits", () => {
  it("is off with no token or chat id, and the staff group gets nothing", async () => {
    const tg = telegram();
    const off = createAlerts({ token: "", chatId: "-1", fetch: tg.fetch, store: memoryStore(Date.now), now: Date.now, sleep: () => Promise.resolve(), log: { warn: () => undefined } });
    expect(off.enabled).toBe(false);
    off.sink.event("x", INFO);
    await off.flush();
    expect(await off.test("hi")).toBe(false);
    expect(tg.bodies).toHaveLength(0);
    NO_ALERTS.event("x", INFO);
    NO_ALERTS.open("x", INFO);
    NO_ALERTS.clear("x", "y");

    const tg2 = telegram();
    const { a } = alertsWith(tg2);
    a.sink.event("x", INFO);
    await a.flush();
    expect(tg2.bodies.map((b) => b.chat_id)).toEqual(["-1000000000001"]);
  });

  it("rate-limits each alarm type: one post per 15 minutes, then a count of the ones in between", async () => {
    const tg = telegram();
    const { a, c } = alertsWith(tg);
    for (let i = 0; i < 5; i++) a.sink.event("topup-failed", INFO);
    a.sink.event("screening-hit", INFO);
    await a.flush();
    expect(tg.bodies).toHaveLength(2);
    c.advance(15 * 60_000);
    a.sink.event("topup-failed", INFO);
    await a.flush();
    expect(tg.bodies).toHaveLength(3);
    expect(tg.bodies[2]?.text).toContain("(4 more since the last post.)");
  });

  it("a condition posts once when it opens and once when it clears; red repeats every 30 minutes", async () => {
    const tg = telegram();
    const { a, c } = alertsWith(tg);
    a.sink.open("redis-down", INFO);
    a.sink.open("redis-down", INFO);
    await a.flush();
    expect(tg.bodies).toHaveLength(1);
    c.advance(29 * 60_000);
    a.repeat();
    await a.flush();
    expect(tg.bodies).toHaveLength(1);
    c.advance(2 * 60_000);
    a.repeat();
    await a.flush();
    expect(tg.bodies[1]?.text).toMatch(/^🔴 STILL OPEN · redis-down/);
    expect(tg.bodies[1]?.text).toContain("Still open after 31m.");
    a.sink.clear("redis-down", "Redis answers again");
    a.sink.clear("redis-down", "again");
    await a.flush();
    expect(tg.bodies).toHaveLength(3);
    expect(tg.bodies[2]?.text).toMatch(/^🟢 CLEARED · redis-down\nProject: EDGER ONE\n\(Redis answers again, after 31m\)$/);
  });

  it("an open condition survives a restart: not posted twice, and the clear still comes", async () => {
    const store = memoryStore(Date.now);
    const tg = telegram();
    const first = alertsWith(tg, { store });
    first.a.sink.open("postgres-down", INFO);
    await new Promise((r) => setTimeout(r, 0));
    await first.a.flush();
    const second = alertsWith(tg, { store });
    second.a.sink.open("postgres-down", INFO);
    await new Promise((r) => setTimeout(r, 0));
    await second.a.flush();
    expect(tg.bodies).toHaveLength(1);
    const third = alertsWith(tg, { store });
    third.a.sink.clear("postgres-down", "Postgres answers again");
    await new Promise((r) => setTimeout(r, 0));
    await third.a.flush();
    expect(tg.bodies).toHaveLength(2);
    expect(tg.bodies[1]?.text).toMatch(/^🟢 CLEARED · postgres-down/);
  });

  it("quiet period: alarms that follow from a store outage are held, then reported as one count", async () => {
    const tg = telegram();
    const { a } = alertsWith(tg);
    a.sink.open("postgres-down", INFO);
    a.sink.event("topup-failed", INFO);
    a.sink.event("topup-failed", INFO);
    a.sink.open("reconcile-stuck", INFO, "yellow");
    a.sink.event("screening-hit", INFO, "red"); // never held
    await new Promise((r) => setTimeout(r, 0));
    await a.flush();
    expect(tg.bodies.map((b) => b.text.split("\n")[0]).sort()).toEqual(["🔴 ALERT · postgres-down", "🔴 ALERT · screening-hit"].sort());
    a.sink.clear("postgres-down", "back");
    await a.flush();
    const texts = tg.bodies.map((b) => b.text);
    expect(texts.some((t) => t.includes("2 topup-failed alarm(s) were held while postgres-down was open."))).toBe(true);
    expect(texts.some((t) => t.includes("1 reconcile-stuck alarm(s) were held"))).toBe(true);
  });

  it("on 429 waits retry_after + 1 s (5 s when missing); network errors back off 2, 4, 6 s; a failed post stays queued", async () => {
    const tg = telegram([{ status: 429, retry: 3 }, { status: 429 }, 200]);
    const { a, sleeps } = alertsWith(tg);
    expect(await a.test("hello")).toBe(true);
    expect(sleeps).toEqual([4000, 5000]);

    const tg2 = telegram(["net", "net", "net", "net"]);
    const two = alertsWith(tg2);
    two.a.sink.event("x", INFO);
    await two.a.flush();
    expect(two.sleeps).toEqual([2000, 4000, 6000, 8000]);
    expect(two.a.pending()).toBe(1); // kept for the next try
    await two.a.flush(); // Telegram answers now
    expect(two.a.pending()).toBe(0);
    expect(tg2.bodies).toHaveLength(1);
  });

  it("a refusal that retrying cannot fix (bad chat) is logged and dropped; a 5xx is kept", async () => {
    const tg = telegram([400, 503, 503, 503, 503]);
    const { a } = alertsWith(tg);
    a.sink.event("x", INFO);
    await a.flush();
    expect(a.pending()).toBe(0);
    a.sink.event("y", INFO);
    await a.flush();
    expect(a.pending()).toBe(1);
  });

  it("at most 18 posts a minute per group", async () => {
    const tg = telegram();
    const { a, sleeps } = alertsWith(tg);
    for (let i = 0; i < 20; i++) a.sink.event(`type-${String(i)}`, INFO);
    await a.flush();
    expect(tg.bodies).toHaveLength(20);
    expect(sleeps.some((s) => s > 50_000)).toBe(true);
  });

  it("the bot token only ever goes in the request URL, never in a post", async () => {
    const tg = telegram();
    const { a } = alertsWith(tg);
    a.sink.event("x", { what: `leak ${TOKEN}`, where: "w", action: "a" });
    await a.flush();
    expect(tg.urls[0]).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(JSON.stringify(tg.bodies)).not.toContain(TOKEN);
  });
});

describe("monitor: condition alarms and uptime", () => {
  const setup = (o: { redis?: boolean; pg?: boolean } = {}) => {
    const c = clock();
    const rec = alertRecorder();
    let redisUp = o.redis ?? true;
    const base = memoryStore(c.now);
    const store: Store = { ...base, available: () => redisUp };
    const state = { hl: true, aster: true, pg: o.pg ?? true, lastOk: c.now() };
    const m = createMonitor({
      store,
      alerts: rec.sink,
      now: c.now,
      venues: { hyperliquid: () => Promise.resolve(state.hl), aster: () => Promise.resolve(state.aster) },
      postgres: () => Promise.resolve(state.pg),
      reconcile: { lastOkAt: () => state.lastOk, stuckAfterMs: 60_000 },
    });
    return { c, rec, store: base, state, m, setRedis: (v: boolean) => (redisUp = v) };
  };

  it("opens and clears Redis down, Postgres down and reconcile stuck", async () => {
    const s = setup();
    await s.m.check();
    expect(s.rec.posts.filter((p) => p.kind === "open")).toHaveLength(0);
    s.setRedis(false);
    s.state.pg = false;
    s.c.advance(61_000);
    await s.m.check();
    expect(s.rec.names()).toEqual(expect.arrayContaining(["open:redis-down", "open:postgres-down", "open:reconcile-stuck"]));
    s.setRedis(true);
    s.state.pg = true;
    s.state.lastOk = s.c.now();
    await s.m.check();
    expect(s.rec.names()).toEqual(expect.arrayContaining(["clear:redis-down", "clear:postgres-down", "clear:reconcile-stuck"]));
  });

  it("a venue is down only after 3 failed checks in a row", async () => {
    const s = setup();
    s.state.aster = false;
    for (let i = 1; i < VENUE_FAILS_TO_ALERT; i++) await s.m.check();
    expect(s.rec.names()).not.toContain("open:venue-down-aster");
    await s.m.check();
    expect(s.rec.names()).toContain("open:venue-down-aster");
    expect(s.m.venues()).toEqual({ hyperliquid: true, aster: false });
    s.state.aster = true;
    await s.m.check();
    expect(s.rec.names()).toContain("clear:venue-down-aster");
  });

  it("uptime counts a minute as up only when both venues answered; down minutes count as down", async () => {
    const s = setup();
    for (let i = 0; i < 10; i++) {
      await s.m.check();
      s.c.advance(60_000);
    }
    let up = await uptimeDays(s.store, s.c.now(), 7);
    expect(up.days[0]).toMatchObject({ upMinutes: 10, minutes: 10, percent: 100 });
    s.state.hl = false;
    for (let i = 0; i < 10; i++) {
      await s.m.check();
      s.c.advance(60_000);
    }
    up = await uptimeDays(s.store, s.c.now(), 7);
    expect(up.days[0]).toMatchObject({ upMinutes: 10, minutes: 20, percent: 50 });
    // the server was off for 20 minutes: those minutes count as down
    s.c.advance(20 * 60_000);
    up = await uptimeDays(s.store, s.c.now(), 7);
    expect(up.days[0]?.percent).toBe(25);
    expect(up.days[1]).toMatchObject({ minutes: 0, percent: null });
  });

  it("a second check in the same minute is not counted twice", async () => {
    const s = setup();
    await s.m.check();
    await s.m.check();
    s.c.advance(60_000);
    const up = await uptimeDays(s.store, s.c.now(), 1);
    expect(up.days[0]?.upMinutes).toBe(1);
  });
});

describe("status page (spec §4.2, §10)", () => {
  it("public, plain: trading-plane uptime, card program off, no float section when no float is used", async () => {
    const c = clock();
    const { app, ops } = await makeApp({}, { now: c.now, venues: { hyperliquid: () => Promise.resolve(true), aster: () => Promise.resolve(true) } });
    await ops.monitor.check();
    c.advance(60_000);
    const r = await app.inject({ method: "GET", url: "/status.json" });
    expect(r.statusCode).toBe(200);
    const b = r.json<Record<string, unknown> & { tradingPlane: { venuesNow: Record<string, boolean>; uptimePercent: { last7Days: number } }; card: { enabled: boolean } }>();
    expect(b.tradingPlane.venuesNow).toEqual({ hyperliquid: true, aster: true });
    expect(b.tradingPlane.uptimePercent.last7Days).toBe(100);
    expect(b.card.enabled).toBe(false);
    expect(b).not.toHaveProperty("operatorFloat");
    const h = await app.inject({ method: "GET", url: "/status" });
    expect(h.headers["content-type"]).toMatch(/text\/html/);
    expect(h.body).toContain("<h1>EDGER ONE status</h1>");
    expect(h.body).toContain("IP geolocation by DB-IP");
    expect(h.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    // built at most once every 30 s
    const g1 = (await app.inject({ method: "GET", url: "/status.json" })).json<{ generatedAt: string }>().generatedAt;
    c.advance(10_000);
    expect((await app.inject({ method: "GET", url: "/status.json" })).json<{ generatedAt: string }>().generatedAt).toBe(g1);
    c.advance(30_000);
    expect((await app.inject({ method: "GET", url: "/status.json" })).json<{ generatedAt: string }>().generatedAt).not.toBe(g1);
    await app.close();
  });

  it("shows the float balance read from the settlement chain only when a float address is set", async () => {
    const calls: string[] = [];
    const targets: string[] = [];
    let chain = 137;
    const fetch = (_u: string, init?: RequestInit) => {
      const req = JSON.parse(init?.body as string) as { method: string; params: [{ data: string; to: string }] };
      if (req.method === "eth_chainId") return Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: `0x${chain.toString(16)}` })));
      const data = req.params[0].data;
      calls.push(data.slice(0, 10));
      targets.push(req.params[0].to);
      const result = data.startsWith("0x313ce567") ? `0x${(6).toString(16).padStart(64, "0")}` : `0x${(1_234_567_890n).toString(16).padStart(64, "0")}`;
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result })));
    };
    // settlement is USDT (SPEC_NOTES N-066): the RPC's chain picks the USDT contract; USDG_ADDRESS is not used
    const { app } = await makeApp({ OPERATOR_FLOAT_ADDRESS: "0x1111111111111111111111111111111111111111", SETTLEMENT_RPC_URL: "https://rpc.example", USDG_ADDRESS: "0x2222222222222222222222222222222222222222" }, { fetch });
    const b = (await app.inject({ method: "GET", url: "/status.json" })).json<{ operatorFloat: { address: string; balance: string; asset: string } }>();
    expect(b.operatorFloat).toEqual({ address: "0x1111…1111", balance: "1234.56", asset: "USDT", note: null });
    expect(calls).toEqual(["0x70a08231", "0x313ce567"]);
    expect(targets).toEqual([NETWORKS.polygon.usdt, NETWORKS.polygon.usdt]);
    await app.close();
    chain = 42161;
    const { app: a1 } = await makeApp({ OPERATOR_FLOAT_ADDRESS: "0x1111111111111111111111111111111111111111", SETTLEMENT_RPC_URL: "https://rpc.example" }, { fetch });
    expect((await a1.inject({ method: "GET", url: "/status.json" })).json<{ operatorFloat: { note: string } }>().operatorFloat.note).toMatch(/not on BSC, Ethereum or Polygon/);
    await a1.close();
    const { app: a2 } = await makeApp({ OPERATOR_FLOAT_ADDRESS: "0x1111111111111111111111111111111111111111" });
    expect((await a2.inject({ method: "GET", url: "/status.json" })).json<{ operatorFloat: { note: string } }>().operatorFloat.note).toMatch(/settlement chain not set/);
    await a2.close();
  });
});

describe("screening lists (spec §9, SPEC_NOTES N-052)", () => {
  it("reads OFAC's digital currency addresses and the ScamSniffer JSON list", () => {
    const csv = `1,"X",-0- ,"SDN","Digital Currency Address - TRX TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81; alt. Digital Currency Address - ETH 0xAbCdEf0123456789aBcDeF0123456789AbCdEf01; Digital Currency Address - XBT 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"`;
    expect(parseOfac(csv).sort()).toEqual(["0xabcdef0123456789abcdef0123456789abcdef01", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", "TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81"].sort());
    expect(parseAddressJson(`["0xAbCdEf0123456789aBcDeF0123456789AbCdEf01", "junk", 5]`)).toEqual(["0xabcdef0123456789abcdef0123456789abcdef01"]);
    expect(() => parseAddressJson(`{"a":1}`)).toThrow();
    expect(SCREENING_SOURCES.map((s) => s.name)).toEqual(["OFAC SDN", "ScamSniffer blacklist"]);
    expect(SCREENING_SOURCES.every((s) => s.url.startsWith("https://"))).toBe(true);
  });

  it("refreshes, persists the lists, keeps the last good copy on failure, and fails closed with no list", async () => {
    const c = clock();
    const store = memoryStore(c.now);
    let ofacUp = true;
    const failed: string[] = [];
    const fetch = (url: string) => {
      if (url.includes("ofac")) return ofacUp ? Promise.resolve(new Response(`"Digital Currency Address - TRX TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81"`)) : Promise.resolve(new Response("", { status: 503 }));
      return Promise.resolve(new Response(`["0xabcdef0123456789abcdef0123456789abcdef01"]`));
    };
    const log = { warn: () => undefined, info: () => undefined };
    const empty = createScreening({ store: memoryStore(c.now), fetch, now: c.now, log });
    expect(await empty.screener.check([{ chain: "tron", address: "TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81" }])).toEqual({ status: "unavailable" });
    // one list loaded and one missing is still "unavailable": every source must have a copy
    ofacUp = false;
    const half = createScreening({ store: memoryStore(c.now), fetch, now: c.now, log });
    await half.refresh();
    expect(await half.missing()).toEqual(["OFAC SDN"]);
    expect(await half.screener.check([{ chain: "evm", address: "0x0000000000000000000000000000000000000001" }])).toEqual({ status: "unavailable" });
    ofacUp = true;
    await half.refresh();
    expect(await half.missing()).toEqual([]);

    const s = createScreening({ store, fetch, now: c.now, log, onRefreshFailed: (n) => failed.push(n) });
    expect(await s.refresh()).toEqual({ "OFAC SDN": 1, "ScamSniffer blacklist": 1 });
    expect(await s.screener.check([{ chain: "tron", address: "TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81" }])).toMatchObject({ status: "hit", source: "OFAC SDN" });
    expect(await s.screener.check([{ chain: "evm", address: "0xABCDEF0123456789ABCDEF0123456789ABCDEF01" }])).toMatchObject({ status: "hit", source: "ScamSniffer blacklist" });
    expect(await s.screener.check([{ chain: "evm", address: "0x0000000000000000000000000000000000000001" }])).toEqual({ status: "clear" });
    ofacUp = false;
    expect(await s.refresh()).toEqual({ "ScamSniffer blacklist": 1 });
    expect(failed).toEqual(["OFAC SDN"]);
    expect(await s.screener.check([{ chain: "tron", address: "TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81" }])).toMatchObject({ status: "hit" });
    // a restarted server screens with the stored copy before its first refresh
    const restarted = createScreening({ store, fetch, now: c.now, log });
    expect(await restarted.screener.check([{ chain: "tron", address: "TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81" }])).toMatchObject({ status: "hit" });
    expect(restarted.info().map((x) => x.name).sort()).toEqual(["OFAC SDN", "ScamSniffer blacklist"]);
  });
});

describe("IP to country (spec §9, SPEC_NOTES N-053)", () => {
  const rows: [string, string, string][] = [
    ["1.0.0.0", "1.0.0.255", "AU"],
    ["181.64.0.0", "181.67.255.255", "PE"],
    ["2001:db8::", "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff", "PE"],
    ["2a00::", "2a00:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "DE"],
    ["9.9.9.9", "9.9.9.9", "ZZZ"],
  ];
  it("finds IPv4, IPv6 and mapped addresses; unknown gives null", () => {
    const t = GeoTable.fromRows(rows);
    expect(t.rows).toBe(4);
    expect(t.lookup("181.65.1.2")).toBe("PE");
    expect(t.lookup("1.0.0.0")).toBe("AU");
    expect(t.lookup("1.0.1.0")).toBeNull();
    expect(t.lookup("::ffff:181.66.0.1")).toBe("PE");
    expect(t.lookup("2001:db8::1")).toBe("PE");
    expect(t.lookup("2a00:1450::200e")).toBe("DE");
    expect(t.lookup("2b00::1")).toBeNull();
    expect(t.lookup("127.0.0.1")).toBeNull();
    expect(t.lookup("not an ip")).toBeNull();
    expect(t.lookup("0.0.0.1")).toBeNull();
  });

  it("the geofence rule: empty list blocks; not ready pauses; off-list refused", () => {
    const t = GeoTable.fromRows(rows);
    const l = (ip: string) => t.lookup(ip);
    expect(geofence([], true, l, "181.65.1.2")).toMatchObject({ ok: false, status: 403 });
    expect(geofence(["PE"], false, l, "181.65.1.2")).toMatchObject({ ok: false, status: 503 });
    expect(geofence(["PE"], true, l, "1.0.0.1")).toMatchObject({ ok: false, status: 403 });
    expect(geofence(["PE"], true, l, "127.0.0.1")).toMatchObject({ ok: false, status: 403 });
    expect(geofence(["PE"], true, l, "181.65.1.2")).toEqual({ ok: true, country: "PE" });
    expect(EEA).toHaveLength(30);
  });

  it("loads the gz file from disk and downloads a fresh one (this month, else last month)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "edger-geo-"));
    const c = clock();
    const log = { warn: () => undefined, info: () => undefined };
    const csv = rows.map((r) => r.join(",")).join("\n");
    const urls: string[] = [];
    const fetch = (url: string) => {
      urls.push(url);
      return Promise.resolve(url.includes("2026-12") ? new Response("", { status: 404 }) : new Response(gzipSync(csv)));
    };
    const g = createGeoip({ dir, fetch, now: c.now, log });
    expect(await g.load()).toBe(false);
    expect(g.ready()).toBe(false);
    expect(g.fileAgeMs()).toBe(Number.POSITIVE_INFINITY);
    expect(await g.refresh()).toBe(true);
    expect(urls).toEqual(["https://download.db-ip.com/free/dbip-country-lite-2026-12.csv.gz", "https://download.db-ip.com/free/dbip-country-lite-2026-11.csv.gz"]);
    expect(g.lookup("181.65.1.2")).toBe("PE");
    expect(g.info().rows).toBe(4);
    const again = createGeoip({ dir, fetch, now: c.now, log });
    expect(await again.load()).toBe(true);
    writeFileSync(join(dir, GEOIP_FILE), "not gzip");
    expect(await createGeoip({ dir, fetch, now: c.now, log }).load()).toBe(false);
    const down = createGeoip({ dir: mkdtempSync(join(tmpdir(), "edger-geo-")), fetch: () => Promise.reject(new Error("offline")), now: c.now, log });
    expect(await down.refresh()).toBe(false);
  });
});
