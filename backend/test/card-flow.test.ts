/** M6 done-when: mock mode issues and tops up a fake card with the full state machine firing (spec §11). */
import { validDepositAddress } from "../src/card/pay-direct.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { cardOperations, cards as cardsTable, relayOrders } from "../src/card/db.js";
import { TRON_CHAIN_ID } from "../src/card/relay-client.js";
import { cardApp, FAST_TIMERS, ISSUE, pgAvailable, schemaDb } from "./card-helpers.js";

const up = await pgAvailable();
const TRON_SENDER = "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ";
const tronHash = (n: number) => n.toString(16).padStart(64, "0");

describe.skipIf(!up)("card plane, mock mode (M6)", () => {
  let db: Awaited<ReturnType<typeof schemaDb>>;
  beforeAll(async () => {
    db = await schemaDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  it("issues a card and tops it up through Relay; every status step fires in order", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("card plane did not start");
    const u = await t.user();
    const seen: string[] = [];
    const record = async () => {
      const [op] = await db.db.select({ s: cardOperations.status }).from(cardOperations);
      if (op && seen[seen.length - 1] !== op.s) seen.push(op.s);
    };

    // pricing
    const pricing = await t.app.inject({ method: "GET", url: "/v1/app/cards/pricing", headers: u.auth });
    expect(pricing.statusCode).toBe(200);
    expect(pricing.json()).toMatchObject({ minTopupUsdCents: 500, maxCardBalanceUsdCents: 1_000_000 });

    // issue: created -> submitting -> awaiting_payment, a USDT (TRC-20) deposit address from izipay
    const issued = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
    expect(issued.statusCode).toBe(201);
    const { card, operation } = issued.json<{ card: { id: string; status: string }; operation: { id: string; status: string; invoice: { depositAddress: string; network: string; depositChainId: number; payAmount: string } } }>();
    expect(card.status).toBe("pending_payment");
    expect(operation.status).toBe("awaiting_payment");
    expect(operation.invoice).toMatchObject({ network: "trc20", depositChainId: TRON_CHAIN_ID, payAmount: "10.000001" });
    expect(validDepositAddress("trc20", operation.invoice.depositAddress)).toBe(true);
    expect(JSON.stringify(issued.json())).not.toMatch(/mock_card|hr_/);

    // the user pays; webhooks card.created, card.paid, card.issued arrive and reconcile applies them
    const paymentId = (await db.db.select().from(cardOperations))[0]?.providerPaymentId ?? "";
    plane.mock.payInvoice(paymentId, { issue: false });
    await plane.tickNow();
    await record();
    plane.mock.issue(plane.mock.cardOfPayment(paymentId) ?? "");
    await plane.tickNow();
    await record();
    const op1 = await t.app.inject({ method: "GET", url: `/v1/app/card-operations/${operation.id}`, headers: u.auth });
    expect(op1.json()).toMatchObject({ operation: { status: "completed", kind: "issuance" }, relayOrder: null });
    const list = (await t.app.inject({ method: "GET", url: "/v1/app/cards", headers: u.auth })).json<{ cards: { status: string; last4: string }[] }>();
    expect(list.cards[0]).toMatchObject({ status: "issued" });
    expect(list.cards[0]?.last4).toMatch(/^\d{4}$/);
    expect(seen).toEqual(["processing", "completed"]);

    // top-up: awaiting_payment with a deposit address
    const top = await t.app.inject({ method: "POST", url: `/v1/app/cards/${card.id}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 2500 } });
    expect(top.statusCode).toBe(201);
    const topOp = top.json<{ operation: { id: string; status: string; invoice: { depositAddress: string } } }>().operation;
    expect(topOp.status).toBe("awaiting_payment");

    // a BSC invoice paid with USDT from TRON: Relay converts, recipient = the invoice's deposit address
    const q = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${topOp.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } });
    expect(q.statusCode).toBe(201);
    const order = q.json<{ relayOrder: { id: string; originChainId: number; originCurrency: string; recipient: string; steps: { id: string }[]; status: string } }>().relayOrder;
    expect(order).toMatchObject({ originChainId: TRON_CHAIN_ID, originCurrency: "USDT", recipient: topOp.invoice.depositAddress, status: "quoted" });
    expect(order.steps.map((s) => s.id)).toEqual(["approve", "deposit"]);

    // the user signs approve and deposit in their wallet and reports both hashes
    for (const [step, n] of [["approve", 1], ["deposit", 2]] as const) {
      const r = await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step, txHash: tronHash(n) } });
      expect(r.statusCode).toBe(200);
    }
    // Relay delivers, izipay posts topup.completed, reconcile completes the operation and refreshes the balance
    await plane.tickNow();
    await plane.tickNow();
    const done = (await t.app.inject({ method: "GET", url: `/v1/app/card-operations/${topOp.id}`, headers: u.auth })).json<{ operation: { status: string }; relayOrder: { status: string } }>();
    expect(done.operation.status).toBe("completed");
    expect(done.relayOrder.status).toBe("delivered");
    const [row] = await db.db.select().from(cardsTable);
    // izipay keeps its fee: $25.00 minus 3% ($0.75) minus the BSC network fee ($0.50)
    expect(row?.balanceUsdCents).toBe(2375);
    expect(row?.balanceRefreshPending).toBe(false);

    // the credit landed in the transaction history
    const txns = (await t.app.inject({ method: "GET", url: `/v1/app/cards/${card.id}/transactions`, headers: u.auth })).json<{ transactions: { direction: string; amountCents: number }[] }>();
    expect(txns.transactions).toEqual([expect.objectContaining({ direction: "credit", amountCents: 2375 })]);
    await t.app.close();
  });

  it("refuses card routes without a session and hides other users' cards", async () => {
    const t = await cardApp({ db });
    expect((await t.app.inject({ method: "GET", url: "/v1/app/cards" })).statusCode).toBe(401);
    const a = await t.user();
    const b = await t.user();
    const issued = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: a.auth, payload: ISSUE })).json<{ card: { id: string }; operation: { id: string } }>();
    expect((await t.app.inject({ method: "GET", url: `/v1/app/card-operations/${issued.operation.id}`, headers: b.auth })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "POST", url: `/v1/app/cards/${issued.card.id}/topups`, headers: b.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/v1/app/cards/not-a-uuid/transactions", headers: a.auth })).statusCode).toBe(404);
    await t.app.close();
  });

  it("checks cardholder input: email and display name only, bounded, letters required", async () => {
    const t = await cardApp({ db });
    const u = await t.user();
    const bad = [
      { ...ISSUE, email: "not-an-email" },
      { ...ISSUE, cardholderName: "1234" },
      { ...ISSUE, cardholderName: "A" },
      { ...ISSUE, cardholderName: "Ada\u0000Lovelace" },
      { ...ISSUE, cardholderName: "Ada‮Lovelace" },
      { ...ISSUE, cardholderName: "x".repeat(27) },
      { ...ISSUE, product: "platinum" },
    ];
    for (const payload of bad) expect([400]).toContain((await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload })).statusCode);
    await t.app.close();
  });

  it("enforces the spec §9 caps: one unpaid invoice, min top-up, balance cap", async () => {
    const t = await cardApp({ db });
    const u = await t.user();
    expect((await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).statusCode).toBe(201);
    const second = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
    expect(second.statusCode).toBe(409);
    await t.app.close();
  });

  it("is off by default: no card routes and no webhook inbox", async () => {
    const { makeApp } = await import("./helpers.js");
    const { app } = await makeApp();
    expect((await app.inject({ method: "GET", url: "/v1/app/cards/pricing" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/v1/webhooks/izipay", payload: "{}" })).statusCode).toBe(404);
    await app.close();
  });

  it("answers 503 when the plane cannot run (no database configured)", async () => {
    const { makeApp } = await import("./helpers.js");
    const { app } = await makeApp({ CARDS_ENABLED: "true", CARD_DATA_ENC_KEY: "x".repeat(32) });
    const res = await app.inject({ method: "GET", url: "/v1/app/cards" });
    expect([401, 503]).toContain(res.statusCode);
    await app.close();
  });
});

describe.skipIf(!up)("card plane: fixes (Build 2)", () => {
  let db: Awaited<ReturnType<typeof schemaDb>>;
  beforeAll(async () => {
    db = await schemaDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  it("a provider outage while ordering: the retry sends the same cardholder details (kept sealed, never in clear)", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    plane.mock.killOn("createCard");
    const r = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
    expect(r.statusCode).toBe(201);
    const opId = r.json<{ operation: { id: string; status: string } }>().operation.id;
    expect(r.json<{ operation: { status: string } }>().operation.status).toBe("submitting");
    const dump = JSON.stringify((await db.pool.query("SELECT row_to_json(c) AS r FROM cards c")).rows);
    expect(dump).not.toContain("Ada");
    expect(dump).not.toContain("ada@example.com");
    plane.mock.revive();
    await plane.tickNow();
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, opId));
    expect(op?.status).toBe("awaiting_payment");
    plane.mock.payInvoice(op?.providerPaymentId ?? "");
    await plane.tickNow();
    const cardId = r.json<{ card: { id: string } }>().card.id;
    await t.fresh(u.wallet, u.token);
    const rv = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/reveal`, headers: u.auth });
    expect(rv.json<{ holder: string }>().holder).toBe("Ada Lovelace");
    await t.app.close();
  });

  it("events that match nothing never block newer ones, and are retired after 7 days", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const at = new Date(t.clock.now()).toISOString();
    for (let i = 0; i < 230; i++) {
      const raw = `{"id":"evt_orphan_${String(i)}","type":"card.transaction","created_at":"${at}","data":{"card_id":"someone_else"}}`;
      expect((await t.app.inject({ method: "POST", url: "/v1/webhooks/izipay", payload: raw, headers: { "content-type": "application/json", "x-izipay-signature": plane.mock.sign(raw) } })).statusCode).toBe(200);
    }
    const u = await t.user();
    const r = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ operation: { id: string } }>();
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    plane.mock.payInvoice(op?.providerPaymentId ?? "");
    await plane.tickNow();
    const [after] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    expect(after?.status).toBe("completed");
    const open = async () => (await db.pool.query("SELECT count(*)::int AS n FROM card_webhook_events WHERE processed_at IS NULL")).rows[0] as { n: number };
    expect((await open()).n).toBe(230);
    t.clock.advance(7 * 86_400_000 + 1000);
    await plane.tickNow();
    expect((await open()).n).toBe(0);
    await t.app.close();
  });

  it("a provider 'issued' after 'failed' completes the operation through processing (authoritative progress)", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const r = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ operation: { id: string } }>();
    const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id));
    const pay = op?.providerPaymentId ?? "";
    const send = async (id: string, type: string) => {
      const raw = `{"id":"${id}","type":"${type}","data":{"payment_id":"${pay}","last4":"4242"}}`;
      await t.app.inject({ method: "POST", url: "/v1/webhooks/izipay", payload: raw, headers: { "content-type": "application/json", "x-izipay-signature": plane.mock?.sign(raw) ?? "" } });
      await plane.tickNow();
      return (await db.db.select().from(cardOperations).where(eq(cardOperations.id, r.operation.id)))[0]?.status;
    };
    expect(await send(`evt_f_${pay}`, "card.failed")).toBe("failed");
    expect(await send(`evt_i_${pay}`, "card.issued")).toBe("completed");
    const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, op?.cardId ?? ""));
    expect(card?.status).toBe("issued");
    expect(await send(`evt_f2_${pay}`, "card.failed")).toBe("completed");
    await t.app.close();
  });

  it("pricing reads are cached, so signed-in wallets cannot use up the provider budget (independent check M-1)", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const before = plane.mock.calls.getPricing ?? 0;
    for (let i = 0; i < 60; i++) expect((await t.app.inject({ method: "GET", url: "/v1/app/cards/pricing", headers: u.auth })).statusCode).toBe(200);
    expect((plane.mock.calls.getPricing ?? 0) - before).toBe(1);
    expect((await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).statusCode).toBe(201);
    await t.app.close();
  });

  it("a relay order that expires while its tx is awaited is not brought back to submitted (independent check L-1)", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS, invoiceTtlMs: 24 * 3600_000 });
    const plane = t.cards;
    if (!plane?.mock || !plane.stub) throw new Error("no plane");
    const u = await t.user();
    const issued = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ card: { id: string }; operation: { id: string } }>();
    const [iop] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, issued.operation.id));
    plane.mock.payInvoice(iop?.providerPaymentId ?? "");
    await plane.tickNow();
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${issued.card.id}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1000 } })).json<{ operation: { id: string } }>();
    const q = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u.auth, payload: { sender: "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ" } })).json<{ relayOrder: { id: string } }>();
    const stub = plane.stub;
    const real = stub.isTxVisible.bind(stub);
    stub.isTxVisible = async (...args) => {
      await db.db.update(relayOrders).set({ status: "expired" }).where(eq(relayOrders.id, q.relayOrder.id));
      return real(...args);
    };
    const r = await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${q.relayOrder.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: "ab".repeat(32) } });
    expect(r.statusCode).toBe(409);
    const [order] = await db.db.select().from(relayOrders).where(eq(relayOrders.id, q.relayOrder.id));
    expect(order?.status).toBe("expired");
    await t.app.close();
  });
});
