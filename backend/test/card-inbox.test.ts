/**
 * Spec §10 card tests against Postgres: webhook HMAC (valid, mangled, truncated, stretched, wrong secret, replay,
 * race), 64 KB cap, allowlist, lossless pay_amount, card.otp kept out of the DB, Apple Pay late-older-code guard,
 * reveal never writes a plaintext secret, and the reconcile timers (by clock jump).
 */
import { createHmac } from "node:crypto";
import { Writable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applePay } from "../src/card/apple-pay.js";
import { cardCrypto } from "../src/card/crypto.js";
import { cardOperations, cards, cardWebhookEvents, relayOrders } from "../src/card/db.js";
import { SIGNATURE_HEADER } from "../src/card/webhooks.js";
import { CARD_TIMERS } from "../src/config.js";
import { memoryStore, redisStore } from "../src/lib/store.js";
import { cardApp, FAST_TIMERS, ISSUE, pgAvailable, schemaDb, WEBHOOK_SECRET } from "./card-helpers.js";

const up = await pgAvailable();
/** izipay's X-Izipay-Signature: the plain hex HMAC-SHA256 of the raw body (SPEC_NOTES N-065). */
const sign = (raw: string | Buffer, secret = WEBHOOK_SECRET) => createHmac("sha256", secret).update(raw).digest("hex");
const post = (app: Awaited<ReturnType<typeof cardApp>>["app"], raw: string | Buffer, sig: string | undefined) =>
  app.inject({ method: "POST", url: "/v1/webhooks/izipay", payload: raw, headers: { "content-type": "application/json", ...(sig === undefined ? {} : { [SIGNATURE_HEADER]: sig }) } });
const TRON_SENDER = "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ";

/** An issued card for a new user. */
async function issuedCard(t: Awaited<ReturnType<typeof cardApp>>) {
  const u = await t.user();
  const r = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ card: { id: string }; operation: { id: string } }>();
  const plane = t.cards;
  if (!plane?.mock) throw new Error("no plane");
  const [op] = await dbRef.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
  plane.mock.payInvoice(op?.providerPaymentId ?? "");
  await plane.tickNow();
  return { u, cardId: r.card.id, opId: r.operation.id, plane, mock: plane.mock };
}
let dbRef: Awaited<ReturnType<typeof schemaDb>>;

describe.skipIf(!up)("webhook inbox (spec §7, §8, §10)", () => {
  beforeAll(async () => {
    dbRef = await schemaDb();
  });
  afterAll(async () => {
    await dbRef.drop();
  });

  it("HMAC: valid passes; mangled, truncated, stretched, wrong secret, missing and malformed headers fail", async () => {
    const t = await cardApp({ db: dbRef });
    const raw = '{"id":"evt_h1","type":"card.created","created_at":"2026-12-18T12:00:00Z","data":{"card_id":"c","client_card_ref":"none"}}';
    const good = sign(raw);
    const mangled = raw.replace("evt_h1", "evt_h2");
    for (const [body, sig] of [
      [mangled, good],
      [raw.slice(0, -1), good],
      [raw + " ", good],
      [raw, sign(raw, "another-secret-0123456789abcdef0123")],
      [raw, undefined],
      [raw, `sha256=${good}`],
      [raw, good.slice(0, -2)],
      [raw, good + "00"],
      [raw, "z".repeat(64)],
    ] as const)
      expect((await post(t.app, body, sig)).statusCode, `${body.slice(-12)} ${String(sig).slice(-6)}`).toBe(401);
    expect((await post(t.app, raw, good)).statusCode).toBe(200);
    expect((await post(t.app, raw, good.toUpperCase())).statusCode).toBe(200);
    await t.app.close();
  });

  it("replay: an identical redelivery is a no-op for the inbox but still kicks reconcile; same id with a new body is refused", async () => {
    const t = await cardApp({ db: dbRef });
    let kicks = 0;
    const plane = t.cards;
    if (!plane) throw new Error("no plane");
    const realKick = plane.kick.bind(plane);
    plane.kick = () => {
      kicks++;
      realKick();
    };
    const raw = '{"id":"evt_r1","type":"card.transaction","data":{"card_id":"nobody"}}';
    const a = await post(t.app, raw, sign(raw));
    const b = await post(t.app, raw, sign(raw));
    expect(a.json()).toMatchObject({ ok: true, duplicate: false });
    expect(b.json()).toMatchObject({ ok: true, duplicate: true });
    expect(kicks).toBe(2);
    const rows = await dbRef.db.select().from(cardWebhookEvents).where(eq(cardWebhookEvents.providerEventId, "evt_r1"));
    expect(rows).toHaveLength(1);
    const other = '{"id":"evt_r1","type":"card.transaction","data":{"card_id":"someone"}}';
    expect((await post(t.app, other, sign(other))).statusCode).toBe(409);
    await t.app.close();
  });

  it("has no rate limit (spec §6): 230 deliveries in a minute are all answered on their merits", async () => {
    const t = await cardApp({ db: dbRef, env: { RATE_LIMIT_MAX: "200" } });
    const raw = '{"id":"evt_burst","type":"card.transaction","data":{"card_id":"nobody"}}';
    const codes = new Set<number>();
    for (let i = 0; i < 230; i++) codes.add((await post(t.app, raw, i % 2 ? sign(raw) : "0".repeat(64))).statusCode);
    expect([...codes].sort()).toEqual([200, 401]);
    await t.app.close();
  });

  it("race: 25 parallel deliveries of one event store exactly one row", async () => {
    const t = await cardApp({ db: dbRef });
    const raw = '{"id":"evt_race","type":"card.transaction","data":{"card_id":"nobody"}}';
    const res = await Promise.all(Array.from({ length: 25 }, () => post(t.app, raw, sign(raw))));
    expect(res.every((r) => r.statusCode === 200)).toBe(true);
    expect(res.filter((r) => !r.json<{ duplicate: boolean }>().duplicate)).toHaveLength(1);
    expect(await dbRef.db.select().from(cardWebhookEvents).where(eq(cardWebhookEvents.providerEventId, "evt_race"))).toHaveLength(1);
    await t.app.close();
  });

  it("caps the body at 64 KB, refuses bad JSON and ignores types outside the allowlist", async () => {
    const t = await cardApp({ db: dbRef });
    const big = `{"id":"evt_big","type":"card.created","pad":"${"x".repeat(64 * 1024)}"}`;
    expect((await post(t.app, big, sign(big))).statusCode).toBe(413);
    const bad = "{not json";
    expect((await post(t.app, bad, sign(bad))).statusCode).toBe(400);
    const noId = '{"type":"card.created"}';
    expect((await post(t.app, noId, sign(noId))).statusCode).toBe(400);
    for (const type of ["card.deleted", "account.withdraw", "relay.redirect", "CARD.PAID"]) {
      const raw = `{"id":"evt_${type}","type":"${type}","data":{}}`;
      const r = await post(t.app, raw, sign(raw));
      expect(r.statusCode).toBe(202);
      expect(r.json()).toMatchObject({ ignored: true });
    }
    expect(await dbRef.db.select().from(cardWebhookEvents).where(eq(cardWebhookEvents.type, "card.deleted"))).toHaveLength(0);
    await t.app.close();
  });

  it("pay_amount never rounds: a payment one 10^-18 short goes to review, the exact amount to processing", async () => {
    const t = await cardApp({ db: dbRef });
    const u = await t.user();
    const r = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ operation: { id: string; invoice: { payAmount: string } } }>();
    expect(r.operation.invoice.payAmount).toBe("10.000001");
    const [op] = await dbRef.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    // 10.000000999999999999 equals 10.000001 as a float; the lossless reader sees it is short
    const raw = `{"id":"evt_short","type":"card.paid","data":{"payment_id":"${op?.providerPaymentId ?? ""}","pay_amount":10.000000999999999999}}`;
    expect(Number("10.000000999999999999")).toBe(Number("10.000001"));
    expect((await post(t.app, raw, sign(raw))).statusCode).toBe(200);
    await t.cards?.tickNow();
    const [after] = await dbRef.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    expect(after?.status).toBe("review");
    const [ev] = await dbRef.db.select().from(cardWebhookEvents).where(eq(cardWebhookEvents.providerEventId, "evt_short"));
    expect(JSON.stringify(ev?.payload)).toContain('"10.000000999999999999"');
    await t.app.close();
  });

  it("card.otp goes to Redis only: the DB row has the code removed and is processed at once", async () => {
    const t = await cardApp({ db: dbRef });
    const { cardId, mock } = await issuedCard(t);
    const [card] = await dbRef.db.select().from(cards).where(eq(cards.id, cardId));
    const raw = `{"id":"evt_otp1","type":"card.otp","created_at":"2026-12-18T12:00:01Z","data":{"card_id":"${card?.providerCardId ?? ""}","code":"QX4WKZ","kind":"wallet_provision"}}`;
    expect((await post(t.app, raw, mock.sign(raw))).statusCode).toBe(200);
    const [row] = await dbRef.db.select().from(cardWebhookEvents).where(eq(cardWebhookEvents.providerEventId, "evt_otp1"));
    expect(row?.processedAt).not.toBeNull();
    expect(JSON.stringify(row)).not.toContain("QX4WKZ");
    const all = await dbRef.pool.query("SELECT * FROM card_webhook_events");
    expect(JSON.stringify(all.rows)).not.toContain("QX4WKZ");
    expect(dbRef.queries.some((q) => JSON.stringify(q.params).includes("QX4WKZ"))).toBe(false);
    await t.app.close();
  });
});

describe.skipIf(!up)("Apple Pay (spec §7, §10)", () => {
  beforeAll(async () => {
    dbRef = await schemaDb();
  });
  afterAll(async () => {
    await dbRef.drop();
  });

  it("opens a 10-minute window with fresh auth, delivers the code from card.otp, computes expiresInSec", async () => {
    const t = await cardApp({ db: dbRef });
    const { u, cardId, mock } = await issuedCard(t);
    const url = `/v1/app/cards/${cardId}/apple-pay`;
    expect((await t.app.inject({ method: "GET", url, headers: u.auth })).json()).toEqual({ status: "idle" });
    const noFresh = await t.app.inject({ method: "POST", url, headers: u.auth });
    expect(noFresh.statusCode).toBe(401);
    await t.fresh(u.wallet, u.token);
    const opened = await t.app.inject({ method: "POST", url, headers: u.auth });
    expect(opened.json()).toMatchObject({ status: "waiting", expiresInSec: 600 });
    t.clock.advance(60_000);
    expect((await t.app.inject({ method: "GET", url, headers: u.auth })).json()).toMatchObject({ status: "waiting", expiresInSec: 540 });
    const [armed] = await dbRef.db.select().from(cards).where(eq(cards.id, cardId));
    expect(mock.addToWallet(armed?.providerCardId ?? "")).toBe(true); // the user adds the card to the phone wallet
    await mock.flush(); // the provider's card.otp webhook arrives
    const got = await t.app.inject({ method: "GET", url, headers: u.auth });
    expect(got.headers["cache-control"]).toBe("no-store");
    const body = got.json<{ status: string; code: string; expiresInSec: number }>();
    expect(body.status).toBe("delivered");
    expect(body.code).toMatch(/^\d{6}$/);
    expect(body.expiresInSec).toBe(600);
    // the stored value is sealed, not the code
    const stored = await t.store.get(`cards:applepay:code:${t.cards?.scope ?? ""}:${cardId}`);
    expect(stored).not.toContain(body.code);
    t.clock.advance(CARD_TIMERS.otpTtlSec * 1000 + 1000);
    expect((await t.app.inject({ method: "GET", url, headers: u.auth })).json()).toEqual({ status: "idle" });
    await t.app.close();
  });

  it("6 arms per 10 minutes per user (card_apple_pay_user_10m)", async () => {
    const t = await cardApp({ db: dbRef });
    const { u, cardId } = await issuedCard(t);
    await t.fresh(u.wallet, u.token);
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/apple-pay`, headers: u.auth })).statusCode);
    expect(codes).toEqual([200, 200, 200, 200, 200, 200, 429]);
    await t.app.close();
  });

  const lateOlder = async (store: ReturnType<typeof memoryStore>) => {
    let t = 1_000_000;
    const ap = applePay({ store, crypto: cardCrypto("k".repeat(32)), scope: `izipay:mock:test${String(Math.random())}`, windowSec: 600, ttlSec: 600, now: () => t });
    await ap.open("card-1");
    expect(await ap.deliver("card-1", "222222", t + 2000)).toBe(true); // newer code, delivered first
    expect(await ap.deliver("card-1", "111111", t + 1000)).toBe(false); // late retry of an older code
    expect(await ap.deliver("card-1", "222222", t + 2000)).toBe(false); // same delivery again
    t += 5000;
    expect(await ap.state("card-1")).toMatchObject({ status: "delivered", code: "222222", expiresInSec: 595 });
    expect(await ap.deliver("card-1", "333333", t)).toBe(true);
    expect(await ap.state("card-1")).toMatchObject({ code: "333333" });
  };

  it("a code that arrives with no waiting window open is not kept; a session alone sees nothing", async () => {
    const t = 1_000_000;
    const ap = applePay({ store: memoryStore(() => t), crypto: cardCrypto("k".repeat(32)), scope: `izipay:mock:test${String(Math.random())}`, windowSec: 600, ttlSec: 600, now: () => t });
    expect(await ap.deliver("card-1", "123456", t)).toBe(false);
    expect(await ap.state("card-1")).toEqual({ status: "idle" });
    await ap.open("card-1");
    expect(await ap.deliver("card-1", "654321", t + 1)).toBe(true);
    expect(await ap.state("card-1")).toMatchObject({ status: "delivered", code: "654321" });
  });

  it("a late older code never replaces a newer one (memory store)", async () => {
    await lateOlder(memoryStore(() => 1_000_000));
  });

  it.skipIf(!process.env.TEST_REDIS_URL)("a late older code never replaces a newer one (the Redis Lua script)", async () => {
    const { Redis } = await import("ioredis");
    const redis = new Redis(process.env.TEST_REDIS_URL ?? "", { keyPrefix: "edger:test:", db: 11 });
    try {
      await lateOlder(redisStore(redis, () => true));
    } finally {
      redis.disconnect();
    }
  });
});

describe.skipIf(!up)("reveal (spec §3, §7, §8, §10)", () => {
  beforeAll(async () => {
    dbRef = await schemaDb();
  });
  afterAll(async () => {
    await dbRef.drop();
  });

  it("needs fresh auth, answers no-store/no-cache, and never writes the PAN or CVV to a log or the DB", async () => {
    const lines: string[] = [];
    const logStream = new Writable({
      write(chunk: Buffer, _e, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const t = await cardApp({ db: dbRef, logStream });
    const { u, cardId } = await issuedCard(t);
    const url = `/v1/app/cards/${cardId}/reveal`;
    expect((await t.app.inject({ method: "POST", url, headers: u.auth })).statusCode).toBe(401);
    await t.fresh(u.wallet, u.token);
    const before = dbRef.queries.length;
    const res = await t.app.inject({ method: "POST", url, headers: u.auth });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers.pragma).toBe("no-cache");
    const s = res.json<{ number: string; exp: string; cvv: string; holder: string }>();
    expect(s.number).toMatch(/^222300\d{10}$/);
    expect(s.holder).toBe("Ada Lovelace");
    // DB write set during the reveal: no inserts or updates at all, and no secret in any parameter
    const during = dbRef.queries.slice(before);
    expect(during.filter((q) => /^\s*(insert|update|delete)/i.test(q.sql))).toEqual([]);
    expect(JSON.stringify(during)).not.toContain(s.number);
    // logs: the whole run, every line
    const log = lines.join("");
    expect(log.length).toBeGreaterThan(0);
    for (const secret of [s.number, s.number.slice(-8)]) expect(log).not.toContain(secret);
    // a 3-digit CVV can occur by chance inside a timestamp, so it is checked as a value, plus no cvv field at all
    expect(log).not.toMatch(new RegExp(`"${s.cvv}"|:${s.cvv}[,}]`));
    expect(log.toLowerCase()).not.toContain('"cvv"');
    // DB snapshot: no table holds the number or CVV in any form we store
    const dump = JSON.stringify((await dbRef.pool.query("SELECT row_to_json(c) AS r FROM cards c")).rows);
    expect(dump).not.toContain(s.number);
    // 10 reveals per 10 minutes (cards_sensitive)
    const codes: number[] = [];
    for (let i = 0; i < 10; i++) codes.push((await t.app.inject({ method: "POST", url, headers: u.auth })).statusCode);
    expect(codes.filter((c) => c === 429)).toHaveLength(1);
    await t.app.close();
  });
});

describe.skipIf(!up)("reconcile timers (spec §5, §7, §9), short values and the spec defaults by clock jump", () => {
  beforeAll(async () => {
    dbRef = await schemaDb();
  });
  afterAll(async () => {
    await dbRef.drop();
  });

  for (const [label, timers, invoiceTtlMs] of [
    ["short timers", FAST_TIMERS, 20_000],
    ["spec defaults", {}, 30 * 60_000],
  ] as const) {
    it(`${label}: an unpaid invoice expires; a paid one that never issues goes to review after the grace`, async () => {
      const t = await cardApp({ db: dbRef, timers, invoiceTtlMs });
      const g = t.cards?.timers.processingGraceMs ?? 0;
      const a = await t.user();
      const b = await t.user();
      const ra = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: a.auth, payload: ISSUE })).json<{ operation: { id: string } }>();
      const rb = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: b.auth, payload: ISSUE })).json<{ operation: { id: string } }>();
      const [opB] = await dbRef.db.select().from(cardOperations).where(eq(cardOperations.id, rb.operation.id));
      t.cards?.mock?.payInvoice(opB?.providerPaymentId ?? "", { issue: false });
      await t.cards?.tickNow();
      const status = async (id: string) => (await dbRef.db.select().from(cardOperations).where(eq(cardOperations.id, id)))[0]?.status;
      expect(await status(rb.operation.id)).toBe("processing");
      t.clock.advance(invoiceTtlMs - 1000);
      await t.cards?.tickNow();
      expect(await status(ra.operation.id)).toBe("awaiting_payment");
      t.clock.advance(2000);
      await t.cards?.tickNow();
      expect(await status(ra.operation.id)).toBe("expired");
      expect(await status(rb.operation.id)).toBe("processing");
      t.clock.advance(g);
      await t.cards?.tickNow();
      expect(await status(rb.operation.id)).toBe("review");
      // a late card.issued still completes it: review moves forward on authoritative progress
      const cardRef = t.cards?.mock?.cardOfPayment(opB?.providerPaymentId ?? "") ?? "";
      t.cards?.mock?.issue(cardRef);
      await t.cards?.tickNow();
      expect(await status(rb.operation.id)).toBe("completed");
      await t.app.close();
    });

    it(`${label}: a tx that never shows up gets 409 after txVisibleWaitMs; a deposit that never lands expires the relay order and the operation stays awaiting_payment for a re-quote`, async () => {
      const t = await cardApp({ db: dbRef, timers, invoiceTtlMs: 24 * 3600_000 });
      const { u, cardId } = await issuedCard(t);
      const plane = t.cards;
      if (!plane) throw new Error("no plane");
      const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } })).json<{ operation: { id: string } }>();
      const quote = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } })).json<{ relayOrder: { id: string } }>();
      const { stub } = plane;
      if (!stub) throw new Error("no relay stub");
      const hidden = "ab".repeat(32);
      stub.hide(hidden);
      const startedAt = t.clock.now();
      const r = await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${quote.relayOrder.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: hidden } });
      expect(r.statusCode).toBe(409);
      expect(t.clock.now() - startedAt).toBeGreaterThanOrEqual(plane.timers.txVisibleWaitMs);
      // now a deposit that is visible but never delivered
      const [order] = await dbRef.db.select().from(relayOrders).where(eq(relayOrders.id, quote.relayOrder.id));
      stub.stall(order?.providerOrderId ?? "");
      expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${quote.relayOrder.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: "cd".repeat(32) } })).statusCode).toBe(200);
      t.clock.advance(plane.timers.submittedTimeoutMs + 1000);
      await plane.tickNow();
      const [after] = await dbRef.db.select().from(relayOrders).where(eq(relayOrders.id, quote.relayOrder.id));
      expect(after?.status).toBe("expired");
      const [op] = await dbRef.db.select().from(cardOperations).where(eq(cardOperations.id, top.operation.id));
      expect(op?.status).toBe("awaiting_payment");
      // re-quote works (new session: the old one has passed 15 minutes under the spec defaults)
      const u2 = { auth: { authorization: `Bearer ${await (await import("./helpers.js")).signIn(t.app, u.wallet, new Date(t.clock.now()).toISOString())}` } };
      expect((await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u2.auth, payload: { sender: TRON_SENDER } })).statusCode).toBe(201);
      await t.app.close();
    });
  }
});
