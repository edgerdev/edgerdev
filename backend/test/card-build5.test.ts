/**
 * Build 5: the izipay client against izipay's documented API (SPEC_NOTES N-065), the simulator's sandbox limits,
 * the extra webhook events (N-067), webhook redaction, and settlement in USDT straight to izipay (N-066).
 */
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ProviderBusy, ProviderRefused, ProviderUnavailable } from "../src/card/adapter.js";
import { cardOperations, cardTransactions, cardWebhookEvents, cards as cardsTable, relayOrders } from "../src/card/db.js";
import { centsToUsd, IZIPAY_BASE_URL, NETWORKS, signRequest, toBaseUnits, usdToCents } from "../src/card/izipay-api.js";
import { IzipayClient, type HttpFetch, type HttpResponse } from "../src/card/izipay-client.js";
import { MOCK_API_KEY, MOCK_API_SECRET, MockIzipay } from "../src/card/mock-provider.js";
import { base58check, directPaymentStep, tronAddressBytes, validDepositAddress } from "../src/card/pay-direct.js";
import { STUB_TARGETS } from "../src/card/relay-client.js";
import { cardApp, ISSUE, pgAvailable, schemaDb, WEBHOOK_SECRET } from "./card-helpers.js";

const up = await pgAvailable();
const TRON_SENDER = "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ";
const tronHash = (n: number) => n.toString(16).padStart(64, "0");
const json = { "content-type": "application/json" };
type App = Awaited<ReturnType<typeof cardApp>>;

/** A recorded fake network: answers with the given status, body and headers, and keeps every request. */
function fakeNet(answer: (url: string, n: number) => { status: number; body: string; headers?: Record<string, string> }) {
  const seen: { url: string; method: string; headers: Record<string, string>; body: string | undefined }[] = [];
  const fetch: HttpFetch = (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body });
    const a = answer(url, seen.length);
    const h = new Map(Object.entries(a.headers ?? {}));
    const res: HttpResponse = { status: a.status, headers: { get: (n) => h.get(n.toLowerCase()) ?? null }, text: () => Promise.resolve(a.body) };
    return Promise.resolve(res);
  };
  return { fetch, seen };
}
const fail = (status: number, code: string) => ({ status, body: JSON.stringify({ success: false, error: { code, message: code } }) });

describe("izipay client (SPEC_NOTES N-065)", () => {
  const sim = (o: Partial<ConstructorParameters<typeof MockIzipay>[0]> = {}) => {
    let t = Date.parse("2026-12-18T12:00:00Z");
    const m = new MockIzipay({ webhookSecret: WEBHOOK_SECRET, deliver: () => Promise.resolve(), now: () => t, ...o });
    const c = new IzipayClient({ mode: "mock", baseUrl: IZIPAY_BASE_URL, apiKey: MOCK_API_KEY, apiSecret: MOCK_API_SECRET, fetch: m.fetch, now: () => t, cardType: "mastercard_applepay" });
    return { m, c, advance: (ms: number) => (t += ms) };
  };
  const input = { holderRef: "ref-1", product: "mastercard", email: "ada@example.com", cardholderName: "Ada Lovelace", finish: "titanium" };

  it("sends Bearer auth, the idempotency key on writes, and a signature over ts, method, path with /api/v1, body", async () => {
    const net = fakeNet(() => fail(400, "BAD_REQUEST"));
    const c = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_test_abc", apiSecret: "izps_secret", fetch: net.fetch, now: () => 1_766_059_200_000 });
    await expect(c.reloadCard("card_1", 2500, "op-1", "bsc")).rejects.toBeInstanceOf(ProviderRefused);
    const r = net.seen[0];
    expect(r?.url).toBe(`${IZIPAY_BASE_URL}/cards/card_1/topup`);
    expect(r?.headers.authorization).toBe("Bearer izpk_test_abc");
    expect(r?.headers["x-idempotency-key"]).toBe("op-1");
    // the amount is an exact JSON number, never a float rendering
    expect(r?.body).toBe(`{"amount":25.00,"pay_currency":"usdtbsc"}`);
    const ts = Number(r?.headers["x-timestamp"]);
    expect(ts).toBe(1_766_059_200);
    const expected = createHmac("sha256", "izps_secret").update(`${String(ts)}\nPOST\n/api/v1/cards/card_1/topup\n${r?.body ?? ""}`).digest("hex");
    expect(r?.headers["x-signature"]).toBe(expected);
    // a GET signs an empty body; no key header on reads
    await expect(c.topupStatus("tp_1")).rejects.toBeInstanceOf(ProviderRefused);
    const g = net.seen[1];
    expect(g?.headers["x-idempotency-key"]).toBeUndefined();
    expect(g?.headers["x-signature"]).toBe(signRequest("izps_secret", Number(g?.headers["x-timestamp"]), "GET", "/api/v1/topups/tp_1", ""));
    // without a secret nothing is signed
    const plain = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_test_abc", fetch: net.fetch, now: Date.now });
    await expect(plain.topupStatus("tp_1")).rejects.toBeInstanceOf(ProviderRefused);
    expect(net.seen[2]?.headers["x-signature"]).toBeUndefined();
  });

  it("never reuses a signature: the same request twice in one second moves the timestamp ahead (izipay accepts each once)", async () => {
    const net = fakeNet(() => fail(404, "NOT_FOUND"));
    const c = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_test_abc", apiSecret: "izps_s", fetch: net.fetch, now: () => 1_766_059_200_000 });
    for (let i = 0; i < 3; i++) await c.topupStatus("tp_1").catch(() => undefined);
    const sigs = net.seen.map((s) => s.headers["x-signature"]);
    expect(new Set(sigs).size).toBe(3);
    expect(net.seen.map((s) => Number(s.headers["x-timestamp"]))).toEqual([1_766_059_200, 1_766_059_201, 1_766_059_202]);
    // and the simulator, which refuses a reused signature, accepts every call
    const { c: sc } = sim();
    for (let i = 0; i < 5; i++) await expect(sc.getPricing()).resolves.toBeTruthy();
  });

  it("429 RATE_LIMITED: honours Retry-After; until then calls fail at once without touching the network", async () => {
    let t = 0;
    const net = fakeNet((_u, n) => (n === 1 ? { ...fail(429, "RATE_LIMITED"), headers: { "retry-after": "7" } } : { status: 200, body: `{"success":true,"data":{"topup_id":"tp","status":"credited"}}` }));
    const c = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_test_abc", fetch: net.fetch, now: () => t });
    const e = await c.topupStatus("tp").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderBusy);
    expect((e as ProviderBusy).retryAfterMs).toBe(7000);
    t += 6000;
    await expect(c.topupStatus("tp")).rejects.toBeInstanceOf(ProviderBusy);
    expect(net.seen).toHaveLength(1);
    t += 1000;
    await expect(c.topupStatus("tp")).resolves.toBe("credited");
    expect(net.seen).toHaveLength(2);
  });

  it("maps izipay's errors: down or 5xx or IN_PROGRESS retry later; limits, bad input and ISSUER_ERROR are refusals", async () => {
    const cases: [ReturnType<typeof fail> | "throw", unknown][] = [
      ["throw", ProviderUnavailable],
      [fail(500, "INTERNAL"), ProviderUnavailable],
      [fail(503, "SERVICE_UNAVAILABLE"), ProviderUnavailable],
      [fail(409, "IN_PROGRESS"), ProviderUnavailable],
      [fail(409, "CARD_BUSY"), ProviderUnavailable],
      [fail(502, "ISSUER_ERROR"), ProviderRefused],
      [fail(429, "SANDBOX_LIMIT_REACHED"), ProviderRefused],
      [fail(429, "DAILY_LIMIT_REACHED"), ProviderRefused],
      [fail(402, "INSUFFICIENT_BALANCE"), ProviderRefused],
      [fail(409, "TOPUP_PENDING_REVIEW"), ProviderRefused],
      [{ status: 200, body: "<html>" }, ProviderUnavailable],
    ];
    for (const [answer, kind] of cases) {
      const f: HttpFetch = () => (answer === "throw" ? Promise.reject(new Error("socket")) : fakeNet(() => answer).fetch("", { method: "GET", headers: {} }));
      const c = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_test_abc", fetch: f, now: Date.now });
      const e = await c.createCard(input, "op").catch((x: unknown) => x);
      expect(e, JSON.stringify(answer)).toBeInstanceOf(kind);
    }
    const review = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_test_abc", fetch: fakeNet(() => fail(409, "TOPUP_PENDING_REVIEW")).fetch, now: Date.now });
    expect(((await review.reloadCard("c", 500, "k").catch((x: unknown) => x)) as ProviderRefused).code).toBe("TOPUP_PENDING_REVIEW");
    const nokey = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "", fetch: fakeNet(() => fail(500, "x")).fetch, now: Date.now });
    await expect(nokey.getPricing()).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it("issue always pays by USDT rail (never the account balance); replay with the same key is the same card", async () => {
    const { m, c } = sim();
    const a = await c.createCard(input, "op-1");
    expect(a.invoice).toMatchObject({ network: "trc20", payCurrency: "usdttrc20", depositChainId: NETWORKS.trc20.chainId, payAmount: "10.000001" });
    expect(validDepositAddress("trc20", a.invoice.depositAddress ?? "")).toBe(true);
    expect((await c.createCard(input, "op-1")).providerCardId).toBe(a.providerCardId);
    const bsc = await c.createCard({ ...input, payNetwork: "bsc" }, "op-2");
    expect(bsc.invoice).toMatchObject({ network: "bsc", payCurrency: "usdtbsc", depositChainId: 56 });
    expect(validDepositAddress("bsc", bsc.invoice.depositAddress ?? "")).toBe(true);
    expect(m.calls.createCard).toBe(3);
    await expect(c.createCard({ ...input, product: "visa" }, "op-3")).rejects.toBeInstanceOf(ProviderRefused);
  });

  it("card reads keep balance, last4 and status only: the card number and CVV never leave getCardSecrets", async () => {
    const { m, c } = sim();
    const card = await c.createCard(input, "op-1");
    m.payInvoice(card.invoice.paymentId);
    const st = await c.cardStatus(card.providerCardId);
    expect(st).toEqual({ issueStatus: "issued", last4: expect.stringMatching(/^\d{4}$/) as unknown, balanceUsdCents: 0, frozen: false });
    const bal = await c.getCardBalance(card.providerCardId);
    expect(JSON.stringify([st, bal])).not.toMatch(/\d{12}|cvv|number/);
    const s = await c.getCardSecrets(card.providerCardId);
    expect(s.number).toMatch(/^222300\d{10}$/);
    expect(s.number.endsWith(st.last4 ?? "x")).toBe(true);
  });

  it("top-up fees, top-up status, freeze, transactions, return balance then freeze", async () => {
    const { m, c } = sim();
    const card = await c.createCard(input, "op-1");
    m.payInvoice(card.invoice.paymentId);
    const pricing = await c.getPricing();
    expect(pricing.products[0]?.issueFeeUsdCents).toBe(1000);
    expect(pricing.topupFee).toEqual({ commissionPct: "3", networkFeeUsdCents: { trc20: 300, bsc: 50, eth: 300, polygon: 50 } });
    const top = await c.reloadCard(card.providerCardId, 2500, "op-2", "polygon");
    if (!top.invoice) throw new Error("the simulator always gives an invoice");
    expect(top.invoice).toMatchObject({ network: "polygon", amountOnCardUsdCents: 2375, depositChainId: 137 });
    expect(await c.topupStatus(top.providerRef)).toBe("pending_payment");
    expect(m.receiveFunds(top.invoice.depositAddress ?? "", 2500)).toBe(true);
    expect(await c.topupStatus(top.providerRef)).toBe("credited");
    expect((await c.getCardBalance(card.providerCardId)).balanceUsdCents).toBe(2375);
    await expect(c.reloadCard(card.providerCardId, 499, "op-3")).rejects.toBeInstanceOf(ProviderRefused);
    await c.freezeCard(card.providerCardId);
    m.spend(card.providerCardId, 100, "Shop");
    expect((await c.cardStatus(card.providerCardId)).frozen).toBe(true);
    await c.unfreezeCard(card.providerCardId);
    m.spend(card.providerCardId, 100, "Shop 2");
    const txns = await c.listTransactions(card.providerCardId, null);
    expect(txns.map((x) => [x.direction, x.amountCents, x.status])).toEqual([
      ["debit", 100, "success"],
      ["debit", 100, "failed"],
      ["credit", 2375, "success"],
    ]);
    const back = await c.refundUnused(card.providerCardId, "refund-1");
    expect(back).toMatchObject({ amountReturnedCents: 2275, pendingReview: false });
    expect(await c.cardStatus(card.providerCardId)).toMatchObject({ balanceUsdCents: 0, frozen: true });
    expect(m.sent.some((x) => x.includes('"type":"card.returned"'))).toBe(true);
    // a return held for review still freezes the card
    const held = fakeNet((url) => (url.endsWith("/return") ? { status: 202, body: `{"success":false,"error":{"code":"RETURN_PENDING_REVIEW","message":"held"}}` } : { status: 200, body: `{"success":true,"data":{"is_frozen":true}}` }));
    const hc = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_test_abc", fetch: held.fetch, now: Date.now });
    await expect(hc.refundUnused("c1", "k1")).resolves.toMatchObject({ pendingReview: true });
    // the balance is read first (Build 7: izipay answers an empty card's return with 400 BAD_REQUEST, N-081)
    expect(held.seen.map((x) => x.url.split("/").pop())).toEqual(["c1?live=1", "return", "freeze"]);
    // an empty card is just frozen
    await expect(c.refundUnused(card.providerCardId, "refund-2")).resolves.toMatchObject({ amountReturnedCents: 0 });
  });

  it("phone wallet: after arming, adding the card to a wallet sends a wallet_provision code by card.otp; sandbox-only confirm is refused in live", async () => {
    const { m, c } = sim();
    const card = await c.createCard(input, "op-1");
    m.payInvoice(card.invoice.paymentId);
    expect(m.addToWallet(card.providerCardId)).toBe(false); // not armed yet: no code
    await c.provisionAppleGoogleWallet(card.providerCardId);
    expect(m.sent.some((x) => x.includes('"type":"card.otp"'))).toBe(false); // arming alone sends nothing
    expect(m.addToWallet(card.providerCardId)).toBe(true);
    const otp = m.sent.find((x) => x.includes('"type":"card.otp"')) ?? "";
    expect(otp).toMatch(/"kind":"wallet_provision"/);
    expect(otp).toMatch(/"sandbox":true/);
    const live = new IzipayClient({ mode: "live", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_live_x", fetch: fakeNet(() => fail(500, "x")).fetch, now: Date.now });
    await expect(live.sandboxConfirm("p")).rejects.toBeInstanceOf(ProviderRefused);
  });

  it("the simulator keeps izipay's sandbox limits: 10 test cards, 60 requests a minute with Retry-After", async () => {
    const { c, advance } = sim();
    for (let i = 0; i < 10; i++) await c.createCard(input, `card-${String(i)}`);
    const e = await c.createCard(input, "card-11").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderRefused);
    expect((e as ProviderRefused).code).toBe("SANDBOX_LIMIT_REACHED");
    advance(60_000);
    const s2 = sim();
    for (let i = 0; i < 60; i++) await s2.c.getPricing();
    const busy = await s2.c.getPricing().catch((x: unknown) => x);
    expect(busy).toBeInstanceOf(ProviderBusy);
    expect((busy as ProviderBusy).retryAfterMs).toBeGreaterThan(0);
    s2.advance(60_000);
    await expect(s2.c.getPricing()).resolves.toBeTruthy();
  });

  it("the simulator refuses a wrong key, an unsigned call and a replayed signature", async () => {
    const { m } = sim();
    const call = (headers: Record<string, string>) => m.fetch(`${IZIPAY_BASE_URL}/balance`, { method: "GET", headers });
    expect((await call({ authorization: "Bearer izpk_test_other" })).status).toBe(401);
    expect((await call({ authorization: `Bearer ${MOCK_API_KEY}` })).status).toBe(401);
    const ts = Math.floor(Date.parse("2026-12-18T12:00:00Z") / 1000);
    const h = { authorization: `Bearer ${MOCK_API_KEY}`, "x-timestamp": String(ts), "x-signature": signRequest(MOCK_API_SECRET, ts, "GET", "/api/v1/balance", "") };
    expect((await call(h)).status).toBe(200);
    expect((await call(h)).status).toBe(401);
    await expect(m.fetch("https://example.com/api/v1/balance", { method: "GET", headers: h })).rejects.toThrow(/only answers/);
  });
});

describe("money and addresses", () => {
  it("dollar text to cents and back is exact; base units never pass through a float", () => {
    expect(usdToCents("25")).toBe(2500);
    expect(usdToCents("0.1")).toBe(10);
    expect(usdToCents("-3.21")).toBe(-321);
    expect(usdToCents("1.239")).toBe(123);
    expect(usdToCents("abc")).toBeNull();
    expect(centsToUsd(5)).toBe("0.05");
    expect(centsToUsd(123456)).toBe("1234.56");
    expect(toBaseUnits("10.000001", 6)).toBe(10_000_001n);
    expect(toBaseUnits("10.000001", 18)).toBe(10_000_001_000_000_000_000n);
    expect(toBaseUnits("10.0000001", 6)).toBeNull();
  });

  it("TRON addresses are checked by base58check; the direct step is transfer(deposit, amount) on the given token", () => {
    expect(tronAddressBytes(NETWORKS.trc20.usdt)).toHaveLength(20);
    expect(tronAddressBytes(`${NETWORKS.trc20.usdt.slice(0, -1)}u`)).toBeNull();
    expect(validDepositAddress("trc20", "0x" + "1".repeat(40))).toBe(false);
    expect(validDepositAddress("bsc", TRON_SENDER)).toBe(false);
    const body = Buffer.alloc(20, 7);
    const addr = base58check(Buffer.concat([Buffer.from([0x41]), body]));
    const step = directPaymentStep("trc20", addr, "10.000001", STUB_TARGETS.tronToken);
    expect(step).toMatchObject({ id: "deposit", chainId: NETWORKS.trc20.chainId, to: STUB_TARGETS.tronToken, value: "0" });
    expect(step?.data).toBe(`0xa9059cbb${"0".repeat(24)}${body.toString("hex")}${(10_000_001).toString(16).padStart(64, "0")}`);
    const evm = directPaymentStep("bsc", `0x${"ab".repeat(20)}`, "1.5", STUB_TARGETS.evmToken);
    expect(evm?.data.endsWith((15n * 10n ** 17n).toString(16).padStart(64, "0"))).toBe(true);
    expect(directPaymentStep("eth", "0x1234", "1", STUB_TARGETS.evmToken)).toBeNull();
  });
});

let db: Awaited<ReturnType<typeof schemaDb>>;
beforeAll(async () => {
  if (up) db = await schemaDb();
});
afterAll(async () => {
  if (up) await db.drop();
});

/** An issued card through the routes. */
async function issued(t: App) {
  const plane = t.cards;
  if (!plane?.mock) throw new Error("no plane");
  const u = await t.user();
  const r = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
  expect(r.statusCode, r.body).toBe(201);
  const b = r.json<{ card: { id: string }; operation: { id: string } }>();
  const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, b.operation.id));
  plane.mock.payInvoice(op?.providerPaymentId ?? "");
  await plane.tickNow();
  const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, b.card.id));
  return { u, plane, mock: plane.mock, cardId: b.card.id, providerCardId: card?.providerCardId ?? "" };
}

const post = (t: App, raw: string, sig: string) => t.app.inject({ method: "POST", url: "/v1/webhooks/izipay", payload: raw, headers: { ...json, "x-izipay-signature": sig } });
const sign = (raw: string) => createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");

describe.skipIf(!up)("settlement: USDT straight to izipay (SPEC_NOTES N-066)", () => {
  it("USDT on the invoice's network is one direct transfer to izipay's deposit address, on a stub token in test mode", async () => {
    const t = await cardApp({ db });
    const { u, cardId } = await issued(t);
    const top = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 2500 } });
    expect(top.statusCode).toBe(201);
    const op = top.json<{ operation: { id: string; invoice: { depositAddress: string; payAmount: string; network: string; amountOnCardUsdCents: number } } }>().operation;
    expect(op.invoice).toMatchObject({ network: "trc20", amountOnCardUsdCents: 2125 });
    const q = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${op.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } });
    expect(q.statusCode).toBe(201);
    const order = q.json<{ relayOrder: { id: string; route: string; recipient: string; steps: { id: string; to: string; data: string }[] } }>().relayOrder;
    expect(order.route).toBe("direct");
    expect(order.recipient).toBe(op.invoice.depositAddress);
    expect(order.steps).toHaveLength(1);
    expect(order.steps[0]?.to).toBe(STUB_TARGETS.tronToken);
    expect(order.steps[0]?.to).not.toBe(NETWORKS.trc20.usdt);
    expect(order.steps[0]?.data.slice(-64)).toBe((toBaseUnits(op.invoice.payAmount, 6) ?? 0n).toString(16).padStart(64, "0"));
    // a direct payment has one step
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step: "approve", txHash: tronHash(1) } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: tronHash(2) } })).statusCode).toBe(200);
    await t.cards?.tickNow();
    await t.cards?.tickNow();
    const done = (await t.app.inject({ method: "GET", url: `/v1/app/card-operations/${op.id}`, headers: u.auth })).json<{ operation: { status: string }; relayOrder: { status: string } }>();
    expect(done).toMatchObject({ operation: { status: "completed" }, relayOrder: { status: "delivered" } });
    const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    expect(card?.balanceUsdCents).toBe(2125);
    await t.app.close();
  });

  it("other tokens or chains go through Relay into the invoice's USDT, recipient fixed to the deposit address", async () => {
    const t = await cardApp({ db });
    const { u, cardId } = await issued(t);
    const evm = "0x" + "4".repeat(40);
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000, payNetwork: "bsc" } })).json<{ operation: { id: string; invoice: { depositAddress: string } } }>().operation;
    // USDT on BSC itself is direct; USDC on BSC or anything from Arbitrum is converted
    const direct = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender: evm, originChainId: 56, currency: "USDT" } })).json<{ relayOrder: { route: string; steps: { to: string }[] } }>().relayOrder;
    expect(direct.route).toBe("direct");
    expect(direct.steps[0]?.to).toBe(STUB_TARGETS.evmToken);
    const conv = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender: evm, originChainId: 42161, currency: "USDC" } })).json<{ relayOrder: { route: string; recipient: string; steps: { id: string }[] } }>().relayOrder;
    expect(conv).toMatchObject({ route: "relay", recipient: top.invoice.depositAddress });
    expect(conv.steps.map((s) => s.id)).toEqual(["approve", "deposit"]);
    // the older quote was replaced
    const orders = await db.db.select().from(relayOrders).where(eq(relayOrders.operationId, top.id));
    expect(orders.filter((o) => o.status === "quoted")).toHaveLength(1);
    await t.app.close();
  });

  it("payNetwork is checked; issuance can also be paid through the payment routes", async () => {
    const t = await cardApp({ db });
    const u = await t.user();
    expect((await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: { ...ISSUE, payNetwork: "solana" } })).statusCode).toBe(400);
    const r = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: { ...ISSUE, payNetwork: "polygon" } })).json<{ operation: { id: string; invoice: { network: string; depositChainId: number } } }>();
    expect(r.operation.invoice).toMatchObject({ network: "polygon", depositChainId: 137 });
    const q = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${r.operation.id}/relay-quote`, headers: u.auth, payload: { sender: "0x" + "5".repeat(40), originChainId: 137, currency: "USDT" } });
    expect(q.json<{ relayOrder: { route: string } }>().relayOrder.route).toBe("direct");
    const id = q.json<{ relayOrder: { id: string } }>().relayOrder.id;
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: `0x${tronHash(9)}` } })).statusCode).toBe(200);
    await t.cards?.tickNow();
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    expect(op?.status).toBe("completed");
    const pricing = (await t.app.inject({ method: "GET", url: "/v1/app/cards/pricing", headers: u.auth })).json<{ topupFee: { commissionPct: string }; payNetworks: string[]; defaultPayNetwork: string }>();
    expect(pricing).toMatchObject({ topupFee: { commissionPct: "3" }, payNetworks: ["trc20", "bsc", "eth", "polygon"], defaultPayNetwork: "trc20" });
    await t.app.close();
  });

  it("a direct payment reported from a listed address: blocked, operation in review, card frozen, no Relay refund", async () => {
    const t = await cardApp({ db });
    const { u, cardId, providerCardId, mock } = await issued(t);
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } })).json<{ operation: { id: string } }>().operation;
    const order = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } })).json<{ relayOrder: { id: string } }>().relayOrder;
    t.screen.add(TRON_SENDER);
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: tronHash(3) } })).statusCode).toBe(403);
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, top.id));
    const [ro] = await db.db.select().from(relayOrders).where(eq(relayOrders.id, order.id));
    expect(op?.status).toBe("review");
    expect(ro?.status).toBe("blocked");
    mock.spend(providerCardId, 1, "after hit");
    expect(mock.sent.some((x) => x.includes("card_frozen"))).toBe(true);
    expect(t.alerts.names()).toContain("event:screening-hit");
    await t.app.close();
  });

  it("a direct payment izipay never confirms goes to review after the invoice deadline plus the grace", async () => {
    const t = await cardApp({ db, timers: { processingGraceMs: 5000 } });
    const { u, cardId, mock } = await issued(t);
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } })).json<{ operation: { id: string } }>().operation;
    const order = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } })).json<{ relayOrder: { id: string } }>().relayOrder;
    mock.receiveFunds = () => false; // the reported transfer never reaches izipay
    await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: tronHash(4) } });
    const status = async () => (await db.db.select().from(cardOperations).where(eq(cardOperations.id, top.id)))[0]?.status;
    t.clock.advance(30 * 60_000 + 1000);
    await t.cards?.tickNow();
    expect(await status()).toBe("awaiting_payment");
    t.clock.advance(5000);
    await t.cards?.tickNow();
    expect(await status()).toBe("review");
    await t.app.close();
  });
});

describe.skipIf(!up)("izipay events the card flows need (SPEC_NOTES N-067), redaction and polling", () => {
  it("topup.failed ends the operation failed; card.returned is recorded; payment.* and payout.* are ignored", async () => {
    const t = await cardApp({ db });
    const { u, cardId, providerCardId } = await issued(t);
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } })).json<{ operation: { id: string } }>().operation;
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, top.id));
    const created = Math.floor(t.clock.now() / 1000);
    const failed = `{"id":"evt_tf","type":"topup.failed","created":${String(created)},"sandbox":true,"data":{"topup_id":"${op?.providerTopupId ?? ""}","card_id":"${providerCardId}","status":"failed"}}`;
    expect((await post(t, failed, sign(failed))).statusCode).toBe(200);
    const returned = `{"id":"evt_ret","type":"card.returned","created":${String(created)},"sandbox":true,"data":{"card_id":"${providerCardId}","amount_returned":12.34,"balance_usd":12.34}}`;
    expect((await post(t, returned, sign(returned))).statusCode).toBe(200);
    for (const type of ["payment.confirmed", "payout.completed", "balance.credited"]) {
      const raw = `{"id":"evt_${type}","type":"${type}","created":${String(created)},"data":{}}`;
      const r = await post(t, raw, sign(raw));
      expect(r.statusCode).toBe(202);
    }
    await t.cards?.tickNow();
    const [after] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, top.id));
    expect(after?.status).toBe("failed");
    const [tx] = await db.db.select().from(cardTransactions).where(eq(cardTransactions.id, "return:evt_ret"));
    expect(tx).toMatchObject({ cardId, amountCents: 1234, direction: "debit", merchant: "Balance returned" });
    expect(tx?.occurredAt.getTime()).toBe(created * 1000);
    await t.app.close();
  });

  it("stores no email, display name or card number from an event; keeps the last four digits", async () => {
    const t = await cardApp({ db });
    const raw = `{"id":"evt_red","type":"card.issued","created":1766059200,"sandbox":true,"data":{"card_id":"nobody","cardholder_email":"ada@example.com","cardholder_alias":"Ada Lovelace","card_number_masked":"5240XXXXXXXX4242","client_card_ref":"none"}}`;
    expect((await post(t, raw, sign(raw))).statusCode).toBe(200);
    const [row] = await db.db.select().from(cardWebhookEvents).where(eq(cardWebhookEvents.providerEventId, "evt_red"));
    const stored = JSON.stringify(row?.payload);
    expect(stored).not.toMatch(/ada@example|Lovelace|5240X/);
    expect(stored).toContain('"last4":"4242"');
    expect(row?.eventAt?.toISOString()).toBe("2025-12-18T12:00:00.000Z");
    await t.app.close();
  });

  it("only a wallet_provision code reaches Apple Pay; a 3-D Secure code is never stored", async () => {
    const t = await cardApp({ db });
    const { cardId, providerCardId } = await issued(t);
    const key = `cards:applepay:code:${t.cards?.scope ?? ""}:${cardId}`;
    const otp3ds = `{"id":"evt_3ds","type":"card.otp","created":1766059200,"data":{"card_id":"${providerCardId}","last4":"0000","code":"QZ7XWK","kind":"payment_3ds"}}`;
    expect((await post(t, otp3ds, sign(otp3ds))).statusCode).toBe(200);
    expect(await t.store.get(key)).toBeNull();
    // letters outside 0-9a-f, so a hex hash of another event can never contain it by chance
    const all = await db.pool.query("SELECT * FROM card_webhook_events");
    expect(JSON.stringify(all.rows)).not.toContain("QZ7XWK");
    await t.app.close();
  });

  it("a sandbox inbox ignores events not marked sandbox", async () => {
    const t = await cardApp({ db, env: { IZIPAY_MODE: "sandbox", IZIPAY_API_KEY: "izpk_test_0123456789abcdef" } });
    const live = `{"id":"evt_live1","type":"card.created","created":1766059200,"data":{"card_id":"c"}}`;
    const r = await post(t, live, sign(live));
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ ignored: true });
    const sb = `{"id":"evt_sb1","type":"card.created","created":1766059200,"sandbox":true,"data":{"card_id":"c"}}`;
    expect((await post(t, sb, sign(sb))).statusCode).toBe(200);
    expect(t.cards?.scope).toBe("izipay:sandbox:primary");
    await t.app.close();
  });

  it("a missed webhook after a reported payment: reconcile asks izipay after 5 minutes and completes the top-up", async () => {
    const t = await cardApp({ db });
    const { u, cardId, mock } = await issued(t);
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } })).json<{ operation: { id: string } }>().operation;
    mock.mute();
    const order = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } })).json<{ relayOrder: { id: string } }>().relayOrder;
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: tronHash(7) } })).statusCode).toBe(200);
    await t.cards?.tickNow();
    const status = async () => (await db.db.select().from(cardOperations).where(eq(cardOperations.id, top.id)))[0]?.status;
    expect(await status()).toBe("awaiting_payment");
    t.clock.advance(5 * 60_000 + 1000);
    await t.cards?.tickNow();
    expect(await status()).toBe("completed");
    await t.cards?.tickNow();
    const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    expect(card?.balanceUsdCents).toBe(670);
    await t.app.close();
  });

  it("polling is bounded: an unreported unpaid invoice is asked about every 30 minutes, at most 2 polls a tick", async () => {
    const t = await cardApp({ db, invoiceTtlMs: 24 * 3_600_000 });
    const { u, cardId, mock } = await issued(t);
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } })).json<{ operation: { id: string; invoice: { depositAddress: string } } }>().operation;
    mock.mute();
    expect(mock.receiveFunds(top.invoice.depositAddress, 1000)).toBe(true); // paid outside our flow, webhook lost
    const status = async () => (await db.db.select().from(cardOperations).where(eq(cardOperations.id, top.id)))[0]?.status;
    const before = mock.calls.topupStatus ?? 0;
    t.clock.advance(6 * 60_000);
    await t.cards?.tickNow();
    expect(await status()).toBe("awaiting_payment");
    expect(mock.calls.topupStatus ?? 0).toBe(before);
    t.clock.advance(25 * 60_000);
    await t.cards?.tickNow();
    expect(await status()).toBe("completed");
    // many open operations: still at most 2 izipay polls per tick
    mock.mute(false);
    for (let i = 0; i < 4; i++) {
      const v = await issued(t);
      await t.app.inject({ method: "POST", url: `/v1/app/cards/${v.cardId}/topups`, headers: v.u.auth, payload: { amountUsdCents: 1000 } });
    }
    t.clock.advance(31 * 60_000);
    const c0 = mock.calls.topupStatus ?? 0;
    await t.cards?.tickNow();
    expect((mock.calls.topupStatus ?? 0) - c0).toBe(2);
    await t.app.close();
  });

  it("live mode refuses a direct USDT quote when no on-chain payer check is wired (N-074); with one it names real USDT", async () => {
    const t = await cardApp({ db });
    const { u, cardId } = await issued(t);
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } })).json<{ operation: { id: string } }>().operation;
    const deps = (t.cards?.service as unknown as { d: { payMode: string; payer?: unknown; allowedTargets: string[] } }).d;
    deps.payMode = "live";
    deps.allowedTargets = [...deps.allowedTargets, NETWORKS.trc20.usdt];
    const payer = deps.payer;
    deps.payer = undefined;
    const q = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } });
    expect(q.statusCode).toBe(503);
    deps.payer = payer;
    const ok = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json<{ relayOrder: { steps: { to: string }[] } }>().relayOrder.steps[0]?.to).toBe(NETWORKS.trc20.usdt);
    // the Relay route stays open
    const evm = "0x" + "6".repeat(40);
    expect((await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender: evm, originChainId: 42161, currency: "USDC" } })).statusCode).toBe(201);
    await t.app.close();
  });

  it("izipay holding a top-up for review puts the operation in review", async () => {
    const t = await cardApp({ db });
    const { u, cardId, mock } = await issued(t);
    mock.holdTopupForReview();
    const r = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } });
    expect(r.statusCode).toBe(201);
    expect(r.json<{ operation: { status: string } }>().operation.status).toBe("review");
    await t.app.close();
  });
});
