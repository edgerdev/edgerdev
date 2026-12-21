/**
 * Build 3: provider-scope matching, production refusal, retiring events without a time, the fresh balance cap,
 * every spec §9 cap, screening, the geofence, provider B and the BIN switch, and the card-side alarms.
 */
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { assertCardIsolation } from "../src/card/adapter.js";
import { cardOperations, cardProgramState, cards as cardsTable, cardTransactions, relayOrders } from "../src/card/db.js";
import { providerBScope } from "../src/card/plane.js";
import { loadConfig } from "../src/config.js";
import { signIn } from "./helpers.js";
import { cardApp, FAST_TIMERS, ISSUE, pgAvailable, PROVIDER_B_SECRET, schemaDb } from "./card-helpers.js";

const up = await pgAvailable();
const TRON_SENDER = "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ";
const tronHash = (n: number) => n.toString(16).padStart(64, "0");
type App = Awaited<ReturnType<typeof cardApp>>;
type User = Awaited<ReturnType<App["user"]>>;

const json = { "content-type": "application/json" };

// one schema for the whole file (every test uses its own users)
let db: Awaited<ReturnType<typeof schemaDb>>;
beforeAll(async () => {
  if (up) db = await schemaDb();
});
afterAll(async () => {
  if (up) await db.drop();
});

/** Orders a card and lets the mock provider pay and issue it. */
async function issuedCard(t: App, u: User, which: "a" | "b" = "a") {
  const plane = t.cards;
  const mock = which === "a" ? plane?.mock : plane?.mockB;
  if (!plane || !mock) throw new Error("no plane");
  const r = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
  expect(r.statusCode).toBe(201);
  const b = r.json<{ card: { id: string }; operation: { id: string } }>();
  const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, b.operation.id));
  mock.payInvoice(op?.providerPaymentId ?? "");
  await plane.tickNow();
  return { cardId: b.card.id, opId: b.operation.id };
}

/** Starts a top-up and pays its invoice straight at the provider (no Relay). */
async function paidTopup(t: App, u: User, cardId: string, cents: number, which: "a" | "b" = "a") {
  const plane = t.cards;
  const mock = which === "a" ? plane?.mock : plane?.mockB;
  if (!plane || !mock) throw new Error("no plane");
  const r = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: cents } });
  expect(r.statusCode, r.body).toBe(201);
  const op = r.json<{ operation: { id: string; invoice: { depositAddress: string } } }>().operation;
  mock.receiveFunds(op.invoice.depositAddress, cents);
  await plane.tickNow();
  return op.id;
}

describe.skipIf(!up)("Build 3: provider scope (spec §8, SPEC_NOTES N-045)", () => {

  it("every card row carries its provider scope", async () => {
    const t = await cardApp({ db });
    const u = await t.user();
    const { cardId } = await issuedCard(t, u);
    const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    expect(card?.providerScope).toBe("izipay:mock:primary");
    expect(card?.status).toBe("issued");
    await t.app.close();
  });

  it("a test-mode event never matches a live record", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const r = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ card: { id: string }; operation: { id: string } }>();
    // the record now belongs to the live scope; the events below come through the test-mode inbox
    await db.db.update(cardsTable).set({ providerScope: "izipay:live:primary" }).where(eq(cardsTable.id, r.card.id));
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    plane.mock.payInvoice(op?.providerPaymentId ?? "");
    await plane.tickNow();
    const [after] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    expect(after?.status).toBe("awaiting_payment");
    const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, r.card.id));
    expect(card?.status).toBe("pending_payment");
    // a card.transaction and a card.otp for that card are not applied either
    const pc = card?.providerCardId ?? "";
    for (const raw of [
      `{"id":"evt_tx_live","type":"card.transaction","created_at":"${new Date(t.clock.now()).toISOString()}","data":{"card_id":"${pc}","transaction_id":"tx_live_1","amount":1.00,"is_credit":false,"occurred_at":"${new Date(t.clock.now()).toISOString()}"}}`,
      `{"id":"evt_otp_live","type":"card.otp","data":{"card_id":"${pc}","code":"123456"}}`,
    ])
      expect((await t.app.inject({ method: "POST", url: "/v1/webhooks/izipay", payload: raw, headers: { ...json, "x-izipay-signature": plane.mock.sign(raw) } })).statusCode).toBe(200);
    await plane.tickNow();
    expect(await db.db.select().from(cardTransactions).where(eq(cardTransactions.id, "tx_live_1"))).toHaveLength(0);
    expect(await t.store.get(`cards:applepay:code:${plane.scope}:${r.card.id}`)).toBeNull();
    await t.app.close();
  });

  it("a live event never matches a test-mode record", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const r = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ operation: { id: string } }>();
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    const payload = { id: "evt_live_paid", type: "card.paid", data: { payment_id: op?.providerPaymentId, pay_amount: "10.00" } };
    await plane.service.recordEvent({ scope: "izipay:live:primary", eventId: "evt_live_paid", payloadHash: "x", type: "card.paid", eventAt: null, payload, processed: false });
    expect(await plane.service.applyEvents("izipay:live:primary")).toBe(0);
    const [after] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    expect(after?.status).toBe("awaiting_payment");
    await t.app.close();
  });

  it("provider B's inbox cannot touch provider A's cards, and A's inbox cannot touch B's", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock || !plane.mockB) throw new Error("no plane");
    const u = await t.user();
    const { cardId } = await issuedCard(t, u);
    const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    const at = new Date(t.clock.now()).toISOString();
    const raw = `{"id":"evt_cross","type":"card.transaction","created_at":"${at}","data":{"card_id":"${card?.providerCardId ?? ""}","transaction_id":"tx_cross","amount":1.00,"is_credit":false,"occurred_at":"${at}"}}`;
    expect((await t.app.inject({ method: "POST", url: "/v1/webhooks/provider-b", payload: raw, headers: { ...json, "x-izipay-signature": plane.mockB.sign(raw) } })).statusCode).toBe(200);
    // A's signature is refused at B's inbox and B's at A's
    expect((await t.app.inject({ method: "POST", url: "/v1/webhooks/provider-b", payload: raw, headers: { ...json, "x-izipay-signature": plane.mock.sign(raw) } })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "POST", url: "/v1/webhooks/izipay", payload: raw, headers: { ...json, "x-izipay-signature": plane.mockB.sign(raw) } })).statusCode).toBe(401);
    await plane.tickNow();
    expect(await db.db.select().from(cardTransactions).where(eq(cardTransactions.id, "tx_cross"))).toHaveLength(0);
    await t.app.close();
  });
});

describe.skipIf(!up)("Build 3: a transaction id repeated across providers (independent check F-1)", () => {
  it("provider B's event with the same transaction id never changes provider A's row", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock || !plane.mockB) throw new Error("no plane");
    const ua = await t.user();
    const a = await issuedCard(t, ua, "a");
    await db.db.update(cardProgramState).set({ activeProvider: "b" });
    const ub = await t.user();
    const b = await issuedCard(t, ub, "b");
    await db.db.update(cardProgramState).set({ activeProvider: "a" });
    const [ca] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, a.cardId));
    const [cb] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, b.cardId));
    const at = new Date(t.clock.now()).toISOString();
    const ev = (pc: string, status: string, n: string) => `{"id":"evt_dup_${n}","type":"card.transaction","created_at":"${at}","data":{"card_id":"${pc}","transaction_id":"tx_same","amount":1.00,"is_credit":false,"status":"${status}","occurred_at":"${at}"}}`;
    const ra = ev(ca?.providerCardId ?? "", "settled", "a");
    const rb = ev(cb?.providerCardId ?? "", "declined", "b");
    expect((await t.app.inject({ method: "POST", url: "/v1/webhooks/izipay", payload: ra, headers: { ...json, "x-izipay-signature": plane.mock.sign(ra) } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: "/v1/webhooks/provider-b", payload: rb, headers: { ...json, "x-izipay-signature": plane.mockB.sign(rb) } })).statusCode).toBe(200);
    await plane.tickNow();
    const rows = await db.db.select().from(cardTransactions).where(eq(cardTransactions.id, "tx_same"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cardId: a.cardId, status: "settled" });
    await t.app.close();
  });
});

describe("Build 3: a production server refuses test cards and a stand-in Relay (SPEC_NOTES N-046)", () => {
  const base = { CARD_DATA_ENC_KEY: "k".repeat(40) };
  // since Build 4 a mixed state is refused earlier by the launch guard (N-059); the isolation check still holds alone
  const mixed = (env: Record<string, string>, izipayMode: "mock" | "live", relayMode: "stub" | "live") => ({ ...loadConfig(env), izipayMode, relayMode });
  it("refuses IZIPAY_MODE=mock or RELAY_MODE=stub with NODE_ENV=production when cards are on", () => {
    expect(() => assertCardIsolation(mixed({ ...base, NODE_ENV: "production", CARDS_ENABLED: "true" }, "mock", "live"))).toThrow(/IZIPAY_MODE=mock/);
    expect(() => assertCardIsolation(mixed({ ...base, NODE_ENV: "production", CARDS_ENABLED: "true" }, "live", "stub"))).toThrow(/RELAY_MODE=stub/);
    expect(() => assertCardIsolation(loadConfig({ ...base, NODE_ENV: "production", CARDS_ENABLED: "true" }))).toThrow(/refusing to start/);
  });
  it("allows them outside production, and a production trading plane with cards off", () => {
    expect(() => assertCardIsolation(loadConfig({ ...base, NODE_ENV: "development", CARDS_ENABLED: "true" }))).not.toThrow();
    expect(() => assertCardIsolation(loadConfig({ ...base, NODE_ENV: "production" }))).not.toThrow();
    expect(() => assertCardIsolation(loadConfig({ ...base, NODE_ENV: "production", CARDS_ENABLED: "true", NETWORK_MODE: "live" }))).not.toThrow();
  });
  it("the public testnet (N-147): production allows izipay's real sandbox and the Relay stand-in in test mode only", () => {
    const sandbox = { ...base, NODE_ENV: "production", CARDS_ENABLED: "true", IZIPAY_MODE: "sandbox", IZIPAY_API_KEY: "izpk_test_abc", RELAY_MODE: "stub" };
    expect(() => assertCardIsolation(loadConfig(sandbox))).not.toThrow();
    expect(loadConfig(sandbox)).toMatchObject({ networkMode: "test", izipayMode: "sandbox", relayMode: "stub" });
    // the in-process copy stays refused on production, in test mode too
    expect(() => assertCardIsolation(loadConfig({ ...sandbox, IZIPAY_MODE: "mock" }))).toThrow(/IZIPAY_MODE=mock/);
    // a sandbox needs a sandbox key; a live key is refused
    expect(() => assertCardIsolation(loadConfig({ ...sandbox, IZIPAY_API_KEY: "" }))).toThrow(/izpk_test_/);
    expect(() => assertCardIsolation(loadConfig({ ...sandbox, IZIPAY_API_KEY: "izpk_live_abc" }))).toThrow(/live key/);
    // the exception never reaches live mode: a sandbox setting there is a conflict, and the guard holds on its own
    expect(() => assertCardIsolation(mixed({ ...sandbox, NETWORK_MODE: "live" }, "mock", "stub"))).toThrow(/refusing to start/);
    expect(() => assertCardIsolation({ ...loadConfig(sandbox), networkMode: "live" })).toThrow(/IZIPAY_MODE=sandbox with NODE_ENV=production/);
  });
});

describe.skipIf(!up)("Build 3: events without a provider time are retired (SPEC_NOTES N-047)", () => {

  it("an unmatched event with no created_at is retired CARD_EVENT_RETIRE_HOURS after it arrived, not before", async () => {
    const t = await cardApp({ db, env: { CARD_EVENT_RETIRE_HOURS: "2" } });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const raw = `{"id":"evt_no_time","type":"card.transaction","data":{"card_id":"nobody"}}`;
    expect((await t.app.inject({ method: "POST", url: "/v1/webhooks/izipay", payload: raw, headers: { ...json, "x-izipay-signature": plane.mock.sign(raw) } })).statusCode).toBe(200);
    const open = async () => ((await db.pool.query("SELECT count(*)::int AS n FROM card_webhook_events WHERE processed_at IS NULL AND provider_event_id = 'evt_no_time'")).rows[0] as { n: number }).n;
    await plane.tickNow();
    expect(await open()).toBe(1);
    t.clock.advance(2 * 3_600_000 - 1000);
    await plane.tickNow();
    expect(await open()).toBe(1);
    t.clock.advance(2000);
    await plane.tickNow();
    expect(await open()).toBe(0);
    await t.app.close();
  });

  it("the default window is 168 hours (7 days)", () => {
    expect(loadConfig({}).cardEventRetireHours).toBe(168);
    expect(() => loadConfig({ CARD_EVENT_RETIRE_HOURS: "0" })).toThrow();
  });
});

describe.skipIf(!up)("Build 3: every spec §9 velocity cap", () => {

  it("max 3 operations a day (the 4th is refused; a day later it is allowed)", async () => {
    const t = await cardApp({ db });
    const u = await t.user();
    const { cardId } = await issuedCard(t, u);
    await paidTopup(t, u, cardId, 1000);
    await paidTopup(t, u, cardId, 1000);
    const fourth = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } });
    expect(fourth.statusCode).toBe(429);
    expect(fourth.json<{ error: string }>().error).toMatch(/daily operation limit/);
    t.clock.advance(86_400_000 + 1000);
    // the 15-minute session ran out meanwhile: the same wallet signs in again
    const token = await signIn(t.app, u.wallet, new Date(t.clock.now()).toISOString());
    expect((await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: { authorization: `Bearer ${token}` }, payload: { payNetwork: "bsc", amountUsdCents: 1000 } })).statusCode).toBe(201);
    await t.app.close();
  });

  it("max $2,000 a day (card fee plus top-ups)", async () => {
    const t = await cardApp({ db });
    const u = await t.user();
    const { cardId } = await issuedCard(t, u); // $10 fee
    await paidTopup(t, u, cardId, 199_000); // total exactly $2,000
    const over = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 500 } });
    expect(over.statusCode).toBe(429);
    expect(over.json<{ error: string }>().error).toMatch(/daily amount limit/);
    await t.app.close();
  });

  it("max 1 unpaid invoice", async () => {
    const t = await cardApp({ db });
    const u = await t.user();
    const { cardId } = await issuedCard(t, u);
    expect((await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } })).statusCode).toBe(201);
    const second = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } });
    expect(second.statusCode).toBe(409);
    await t.app.close();
  });

  it("min $5 top-up", async () => {
    const t = await cardApp({ db });
    const u = await t.user();
    const { cardId } = await issuedCard(t, u);
    expect((await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 499 } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 500 } })).statusCode).toBe(201);
    await t.app.close();
  });

  it("max $10,000 card balance, checked against a fresh provider balance (SPEC_NOTES N-048)", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const { cardId } = await issuedCard(t, u);
    const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    // the stored copy says $0; the provider says $9,990
    plane.mock.setBalance(card?.providerCardId ?? "", 999_000);
    const before = plane.mock.calls.getCardBalance ?? 0;
    const over = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1500 } });
    expect(over.statusCode).toBe(400);
    expect(over.json<{ error: string }>().error).toMatch(/card balance limit/);
    expect((plane.mock.calls.getCardBalance ?? 0) - before).toBe(1);
    const [stored] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    expect(stored?.balanceUsdCents).toBe(999_000);
    expect((await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } })).statusCode).toBe(201);
    await t.app.close();
  });

  it("falls back to the stored balance only when the provider is down, and logs it", async () => {
    const lines: string[] = [];
    const logStream = new Writable({
      write(c: Buffer, _e, cb) {
        lines.push(String(c));
        cb();
      },
    });
    const t = await cardApp({ db, logStream });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const { cardId } = await issuedCard(t, u);
    const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    plane.mock.setBalance(card?.providerCardId ?? "", 999_000);
    plane.mock.killOn("getCardBalance");
    const r = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1500 } });
    expect(r.statusCode).toBe(201); // stored balance $0 used; the provider is down, so the operation waits in submitting
    expect(lines.join("")).toMatch(/provider not answering, top-up cap checked against the stored balance/);
    await t.app.close();
  });

  it("a spent rate budget refuses the top-up for now; it never falls back to the stored balance", async () => {
    const t = await cardApp({ db, env: { IZIPAY_RATE_BUDGET_PER_MIN: "10" } });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const { cardId } = await issuedCard(t, u);
    // pricing is still cached from the card order; reveals use up the user share (70% of 10) of this minute
    await t.fresh(u.wallet, u.token);
    for (let i = 0; i < 8; i++) await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/reveal`, headers: u.auth });
    const r = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } });
    expect(r.statusCode).toBe(503);
    expect(r.json<{ error: string }>().error).toMatch(/busy: try again in a minute/);
    expect(await db.db.select().from(cardOperations).where(eq(cardOperations.cardId, cardId))).toHaveLength(1); // only the card order: no top-up was accepted
    await t.app.close();
  });

  it("30-minute processing grace after invoice expiry, then review (default timers, clock jump)", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    expect(plane.timers.processingGraceMs).toBe(30 * 60_000);
    const u = await t.user();
    const r = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ operation: { id: string } }>();
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    plane.mock.payInvoice(op?.providerPaymentId ?? "", { issue: false });
    await plane.tickNow();
    const status = async () => (await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id)))[0]?.status;
    expect(await status()).toBe("processing");
    const expires = Date.parse(op?.invoice?.expiresAt ?? "");
    t.clock.advance(expires + 30 * 60_000 - t.clock.now() - 1000);
    await plane.tickNow();
    expect(await status()).toBe("processing");
    t.clock.advance(2000);
    await plane.tickNow();
    expect(await status()).toBe("review");
    expect(t.alerts.names()).toContain("event:issuance-review");
    await t.app.close();
  });
});

describe.skipIf(!up)("Build 3: screening (spec §9, SPEC_NOTES N-052)", () => {

  async function awaitingTopup(t: App, u: User) {
    const { cardId } = await issuedCard(t, u);
    const top = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } });
    return top.json<{ operation: { id: string } }>().operation.id;
  }

  it("a listed sender is refused at quote time and raises a screening alert", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS });
    const u = await t.user();
    const opId = await awaitingTopup(t, u);
    t.screen.add(TRON_SENDER);
    const q = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${opId}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } });
    expect(q.statusCode).toBe(403);
    expect(await db.db.select().from(relayOrders).where(eq(relayOrders.operationId, opId))).toHaveLength(0);
    expect(t.alerts.names()).toContain("event:screening-hit");
    expect(JSON.stringify(t.alerts.posts)).not.toContain(TRON_SENDER);
    await t.app.close();
  });

  it("a listed signed-in wallet is refused too (EVM sender path)", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS });
    const u = await t.user();
    const opId = await awaitingTopup(t, u);
    t.screen.add(u.wallet.address);
    const q = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${opId}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } });
    expect(q.statusCode).toBe(403);
    await t.app.close();
  });

  it("a hit before the fill blocks it; the operation ends at its deadline and the reload is refunded", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS });
    const plane = t.cards;
    if (!plane?.stub) throw new Error("no plane");
    const u = await t.user();
    const opId = await awaitingTopup(t, u);
    const q = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${opId}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } })).json<{ relayOrder: { id: string } }>();
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${q.relayOrder.id}/submitted`, headers: u.auth, payload: { step: "approve", txHash: tronHash(1) } })).statusCode).toBe(200);
    t.screen.add(TRON_SENDER); // the list was refreshed between quote and fill
    const dep = await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${q.relayOrder.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: tronHash(2) } });
    expect(dep.statusCode).toBe(403);
    const order = async () => (await db.db.select().from(relayOrders).where(eq(relayOrders.id, q.relayOrder.id)))[0];
    expect((await order())?.status).toBe("blocked");
    expect((await order())?.blockedReason).toBe("screening: OFAC SDN");
    await plane.tickNow();
    // still before the invoice deadline: nothing moves, nothing is filled
    const status = async () => (await db.db.select().from(cardOperations).where(eq(cardOperations.id, opId)))[0]?.status;
    expect(await status()).toBe("awaiting_payment");
    t.clock.advance(31 * 60_000);
    await plane.tickNow();
    expect(await status()).toBe("expired");
    expect((await order())?.status).toBe("refunded");
    expect(plane.stub.refunded.has((await order())?.providerOrderId ?? "")).toBe(true);
    await t.app.close();
  });

  it("a blocked reload is refunded even when the operation is then paid from a clean wallet", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS, invoiceTtlMs: 24 * 3600_000 });
    const plane = t.cards;
    if (!plane?.stub) throw new Error("no plane");
    const u = await t.user();
    const opId = await awaitingTopup(t, u);
    const listed = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${opId}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } })).json<{ relayOrder: { id: string } }>();
    t.screen.add(TRON_SENDER);
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${listed.relayOrder.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: tronHash(31) } })).statusCode).toBe(403);
    const clean = "TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE";
    const q2 = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${opId}/relay-quote`, headers: u.auth, payload: { sender: clean } })).json<{ relayOrder: { id: string } }>();
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${q2.relayOrder.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: tronHash(32) } })).statusCode).toBe(200);
    await plane.tickNow();
    await plane.tickNow();
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, opId));
    expect(op?.status).toBe("completed");
    const [blocked] = await db.db.select().from(relayOrders).where(eq(relayOrders.id, listed.relayOrder.id));
    expect(blocked?.status).toBe("refunded");
    expect(plane.stub.refunded.has(blocked?.providerOrderId ?? "")).toBe(true);
    await t.app.close();
  });

  it("a sender listed after the payment report but before delivery sends the operation to review", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS, invoiceTtlMs: 24 * 3600_000 });
    const plane = t.cards;
    if (!plane?.stub) throw new Error("no plane");
    const u = await t.user();
    const opId = await awaitingTopup(t, u);
    const q = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${opId}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } })).json<{ relayOrder: { id: string } }>();
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${q.relayOrder.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: tronHash(41) } })).statusCode).toBe(200);
    t.screen.add(TRON_SENDER);
    await plane.tickNow();
    // the operation went to review; the provider's own "completed" event may still finish it (spec §5 rule),
    // so the red alert is what makes a person look
    expect(t.alerts.posts.some((p) => p.name === "screening-hit" && p.text.includes("sent to review"))).toBe(true);
    await t.app.close();
  });

  it("screening not available at delivery sends the operation to review (fail closed)", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS, invoiceTtlMs: 24 * 3600_000 });
    const plane = t.cards;
    if (!plane?.stub || !plane.mock) throw new Error("no plane");
    const u = await t.user();
    const opId = await awaitingTopup(t, u);
    const q = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${opId}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } })).json<{ relayOrder: { id: string } }>();
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${q.relayOrder.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: tronHash(51) } })).statusCode).toBe(200);
    t.screen.state.down = true;
    plane.mock.kill(); // the provider's own "completed" cannot arrive in this pass
    await plane.tickNow();
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, opId));
    expect(op?.status).toBe("review");
    expect(t.alerts.posts.some((p) => p.name === "screening-hit" && p.text.includes("not available"))).toBe(true);
    plane.mock.revive();
    await t.app.close();
  });

  it("no list loaded: reloads are refused (fail closed)", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS });
    const u = await t.user();
    const opId = await awaitingTopup(t, u);
    t.screen.state.down = true;
    expect((await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${opId}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } })).statusCode).toBe(503);
    await t.app.close();
  });
});

describe.skipIf(!up)("Build 3: geofence (spec §9, SPEC_NOTES N-053)", () => {

  const order = async (t: App) => {
    const u = await t.user();
    return t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
  };

  it("a country on the list may order a card", async () => {
    const t = await cardApp({ db, country: "MX" });
    expect((await order(t)).statusCode).toBe(201);
    await t.app.close();
  });

  it("a country off the list, or an unknown IP, may not", async () => {
    const t = await cardApp({ db, country: "US" });
    const r = await order(t);
    expect(r.statusCode).toBe(403);
    expect(r.json<{ error: string }>().error).toMatch(/not available in your country/);
    t.geo.country = null;
    expect((await order(t)).statusCode).toBe(403);
    expect(await db.db.select().from(cardsTable).where(eq(cardsTable.product, "never"))).toHaveLength(0);
    await t.app.close();
  });

  it("an empty country list blocks card ordering everywhere", async () => {
    const t = await cardApp({ db, env: { CARD_COUNTRIES: "" }, country: "PE" });
    const r = await order(t);
    expect(r.statusCode).toBe(403);
    expect(r.json<{ error: string }>().error).toMatch(/not open in any country/);
    await t.app.close();
  });

  it("no IP-country data loaded yet: card ordering pauses (503)", async () => {
    const t = await cardApp({ db, geoReady: false });
    expect((await order(t)).statusCode).toBe(503);
    await t.app.close();
  });

  it("only card creation is geofenced: top-ups on an existing card still work", async () => {
    const t = await cardApp({ db, country: "PE" });
    const u = await t.user();
    const { cardId } = await issuedCard(t, u);
    t.geo.country = "US";
    expect((await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } })).statusCode).toBe(201);
    await t.app.close();
  });

  it("CARD_COUNTRIES is checked at boot", () => {
    expect(loadConfig({ CARD_COUNTRIES: "pe, mx ,PE" }).cardCountries).toEqual(["PE", "MX"]);
    expect(() => loadConfig({ CARD_COUNTRIES: "PER" })).toThrow(/CARD_COUNTRIES/);
  });
});

describe.skipIf(!up)("Build 3: provider B and the BIN switch (spec §9, SPEC_NOTES N-051)", () => {
  afterAll(async () => {
    await db.db.update(cardProgramState).set({ activeProvider: "a" });
  });

  it("after the switch, new cards go to provider B with the same reload flow; old cards stay with A", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS, invoiceTtlMs: 24 * 3600_000 });
    const plane = t.cards;
    if (!plane?.mock || !plane.mockB) throw new Error("no plane");
    const u1 = await t.user();
    const old = await issuedCard(t, u1, "a");
    await plane.tickNow();
    expect(t.alerts.names()).not.toContain("event:bin-switch");

    await db.db.update(cardProgramState).set({ activeProvider: "b", reason: "test", changedAt: new Date(t.clock.now()) });
    await plane.tickNow();
    expect(t.alerts.names().filter((n) => n === "event:bin-switch")).toHaveLength(1);
    const status = (await t.app.inject({ method: "GET", url: "/status.json" })).json<{ card: { binStatus: string; newCards: string } }>();
    expect(status.card.binStatus).toMatch(/^switched/);
    expect(status.card.newCards).toBe("open");

    const u2 = await t.user();
    const fresh = await issuedCard(t, u2, "b");
    const [cardB] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, fresh.cardId));
    expect(cardB).toMatchObject({ providerScope: providerBScope(t.config), provider: "provider-b", status: "issued" });
    expect(plane.mockB.calls.createCard).toBe(1);

    // the same reload button: quote, approve, deposit through Relay, delivered to provider B
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${fresh.cardId}/topups`, headers: u2.auth, payload: { payNetwork: "bsc", amountUsdCents: 2500 } })).json<{ operation: { id: string } }>();
    const q = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u2.auth, payload: { sender: TRON_SENDER } })).json<{ relayOrder: { id: string } }>();
    for (const [step, n] of [["approve", 11], ["deposit", 12]] as const)
      expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${q.relayOrder.id}/submitted`, headers: u2.auth, payload: { step, txHash: tronHash(n) } })).statusCode).toBe(200);
    await plane.tickNow();
    await plane.tickNow();
    const [topOp] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, top.operation.id));
    expect(topOp?.status).toBe("completed");
    const [cardBAfter] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, fresh.cardId));
    expect(cardBAfter?.balanceUsdCents).toBe(2375);

    // the old card keeps topping up with provider A
    const aBefore = plane.mock.calls.reloadCard ?? 0;
    await paidTopup(t, u1, old.cardId, 1000, "a");
    expect((plane.mock.calls.reloadCard ?? 0) - aBefore).toBe(1);
    expect(plane.mockB.calls.reloadCard).toBe(1);

    // switching back is posted too (the bin-switch quiet window is one minute)
    t.clock.advance(61_000);
    await db.db.update(cardProgramState).set({ activeProvider: "a" });
    await plane.tickNow();
    expect(t.alerts.names().filter((n) => n === "event:bin-switch")).toHaveLength(2);
    await t.app.close();
  });

  it("with no backup provider wired (as on a production server), the switch pauses new cards", async () => {
    const t = await cardApp({ db, env: { PROVIDER_B_WEBHOOK_SECRET: "" } });
    const plane = t.cards;
    if (!plane) throw new Error("no plane");
    expect(plane.mockB).toBeNull();
    expect((await t.app.inject({ method: "POST", url: "/v1/webhooks/provider-b", payload: "{}" })).statusCode).toBe(404);
    await db.db.update(cardProgramState).set({ activeProvider: "b" });
    const u = await t.user();
    const r = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
    expect(r.statusCode).toBe(503);
    expect(r.json<{ error: string }>().error).toMatch(/paused/);
    const status = (await t.app.inject({ method: "GET", url: "/status.json" })).json<{ card: { newCards: string } }>();
    expect(status.card.newCards).toMatch(/paused/);
    await db.db.update(cardProgramState).set({ activeProvider: "a" });
    await t.app.close();
  });

  it("provider B is never wired on a production server while it is a mock", async () => {
    const { buildCardPlane } = await import("../src/card/plane.js");
    const cfg = loadConfig({ NODE_ENV: "production", CARDS_ENABLED: "true", NETWORK_MODE: "live", CARD_DATA_ENC_KEY: "k".repeat(40), PROVIDER_B_WEBHOOK_SECRET: PROVIDER_B_SECRET });
    const { memoryStore } = await import("../src/lib/store.js");
    const plane = await buildCardPlane(cfg, { now: Date.now, store: memoryStore(Date.now), deliverWebhook: () => Promise.resolve(), log: { warn: () => undefined, error: () => undefined }, db });
    expect(plane?.mockB).toBeNull();
    expect(plane?.scopeB).toBeNull();
    await plane?.close();
  });
});

describe.skipIf(!up)("Build 3: card-side alarms", () => {

  it("webhook signature failures over the threshold raise one alarm", async () => {
    const t = await cardApp({ db });
    const bad = { method: "POST" as const, url: "/v1/webhooks/izipay", payload: `{"id":"x","type":"card.paid"}`, headers: { ...json, "x-izipay-signature": "0".repeat(64) } };
    for (let i = 0; i < 9; i++) expect((await t.app.inject(bad)).statusCode).toBe(401);
    expect(t.alerts.names()).not.toContain("event:webhook-signature-failures");
    expect((await t.app.inject(bad)).statusCode).toBe(401);
    expect(t.alerts.names().filter((n) => n === "event:webhook-signature-failures")).toHaveLength(1);
    await t.app.close();
  });

  it("a failed card order, a failed Relay settle and a spent provider budget each raise an alarm", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS, env: { IZIPAY_RATE_BUDGET_PER_MIN: "3" } });
    const plane = t.cards;
    if (!plane?.mock || !plane.stub) throw new Error("no plane");
    const u = await t.user();
    const r = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ operation: { id: string } }>();
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    plane.mock.failIssuance(op?.providerPaymentId ?? "");
    await plane.tickNow();
    expect(t.alerts.names()).toContain("event:issuance-failed");
    // budget: 3 a minute, 2 for user calls (70%); pricing is cached, so card orders use it up
    for (let i = 0; i < 3; i++) await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: (await t.user()).auth, payload: ISSUE });
    expect(t.alerts.names()).toContain("event:provider-budget-izipay");
    await t.app.close();

    const t2 = await cardApp({ db, timers: FAST_TIMERS, invoiceTtlMs: 24 * 3600_000 });
    const p2 = t2.cards;
    if (!p2?.mock || !p2.stub) throw new Error("no plane");
    const u2 = await t2.user();
    const { cardId } = await issuedCard(t2, u2);
    const top = (await t2.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u2.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } })).json<{ operation: { id: string } }>();
    const q = (await t2.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u2.auth, payload: { sender: TRON_SENDER } })).json<{ relayOrder: { id: string } }>();
    await t2.app.inject({ method: "POST", url: `/v1/app/relay-orders/${q.relayOrder.id}/submitted`, headers: u2.auth, payload: { step: "deposit", txHash: tronHash(77) } });
    const [order] = await db.db.select().from(relayOrders).where(eq(relayOrders.id, q.relayOrder.id));
    p2.stub.fail(order?.providerOrderId ?? "");
    await p2.tickNow();
    expect(t2.alerts.names()).toContain("event:relay-settle-failed");
    expect(JSON.stringify(t2.alerts.posts)).not.toMatch(/0x[0-9a-f]{40}|T[1-9A-HJ-NP-Za-km-z]{33}/);
    await t2.app.close();
  });
});
