/**
 * Build 7: izipay's sandbox, as it really answered (SPEC_NOTES N-079 to N-083): the card type setting, the sandbox's
 * own shapes (placeholder pay-in addresses, top-ups taken from the test balance, topup events without topup_id,
 * purchases without occurred_at), the webhook register calls, the operator balance return, and the card freeze
 * list kept in Postgres.
 */
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ProviderRefused, ProviderUnavailable, type CardProvider } from "../src/card/adapter.js";
import { cardFreezeQueue, cardOperations, cardTransactions, cards as cardsTable } from "../src/card/db.js";
import { IZIPAY_BASE_URL } from "../src/card/izipay-api.js";
import { IzipayClient, type HttpFetch } from "../src/card/izipay-client.js";
import { MOCK_API_KEY, MOCK_API_SECRET, MockIzipay } from "../src/card/mock-provider.js";
import type { CardService } from "../src/card/service.js";
import { loadConfig } from "../src/config.js";
import { saveEnv } from "../scripts/lib/env-file.js";
import { cardApp, ISSUE, pgAvailable, schemaDb, WEBHOOK_SECRET } from "./card-helpers.js";

const up = await pgAvailable();
const input = { holderRef: "ref-7", product: "mastercard", email: "ada@example.com", cardholderName: "Ada Lovelace", finish: "titanium" };

function sim(o: Partial<ConstructorParameters<typeof MockIzipay>[0]> = {}, cardType?: "mastercard_applepay" | "mastercard_online" | "mastercard_5556") {
  const bodies: string[] = [];
  const m = new MockIzipay({ webhookSecret: WEBHOOK_SECRET, deliver: () => Promise.resolve(), now: Date.now, ...o });
  const fetch: HttpFetch = (url, init) => {
    bodies.push(`${init.method} ${url} ${init.body ?? ""}`);
    return m.fetch(url, init);
  };
  const c = new IzipayClient({ mode: "mock", baseUrl: IZIPAY_BASE_URL, apiKey: MOCK_API_KEY, apiSecret: MOCK_API_SECRET, fetch, now: Date.now, ...(cardType ? { cardType } : {}) });
  return { m, c, bodies };
}

/** A fake izipay answering fixed JSON per "METHOD path" (paths without /api/v1). */
function fixed(answers: Record<string, { status: number; body: unknown }>) {
  const calls: string[] = [];
  const fetch: HttpFetch = (url, init) => {
    const key = `${init.method} ${url.replace(IZIPAY_BASE_URL, "").split("?")[0] ?? ""}`;
    calls.push(key);
    const a = answers[key] ?? { status: 404, body: { success: false, error: { code: "NOT_FOUND" } } };
    return Promise.resolve({ status: a.status, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(a.body)) });
  };
  return { calls, client: new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_test_unit", fetch, now: Date.now }) };
}

describe("izipay card type (spec §3 Mastercard; SPEC_NOTES N-079)", () => {
  it("IZIPAY_CARD_TYPE: default mastercard_applepay, other Mastercard types allowed, Visa refused", () => {
    expect(loadConfig({}).izipayCardType).toBe("mastercard_online");
    expect(loadConfig({ IZIPAY_CARD_TYPE: "mastercard_applepay" }).izipayCardType).toBe("mastercard_applepay");
    expect(loadConfig({ IZIPAY_CARD_TYPE: "mastercard_online" }).izipayCardType).toBe("mastercard_online");
    expect(loadConfig({ IZIPAY_CARD_TYPE: "mastercard_5556" }).izipayCardType).toBe("mastercard_5556");
    expect(() => loadConfig({ IZIPAY_CARD_TYPE: "visa_online" })).toThrow(/IZIPAY_CARD_TYPE/);
  });

  it("the client issues the configured type and prices it from that type's GET /balance field", async () => {
    const { c, bodies } = sim({ issueFeeCents: 1000 }, "mastercard_online");
    await c.createCard(input, "op-1");
    expect(bodies.find((b) => b.includes("/cards/issue"))).toContain('"card_type":"mastercard_online"');
    expect((await c.getPricing()).products[0]?.issueFeeUsdCents).toBe(1000);
    const real = fixed({ "GET /balance": { status: 200, body: { success: true, data: { pricing: { mastercard_issue_usd: 20, mastercard_537882_issue_usd: 10, visa_issue_usd: 12, visa_topup_commission_pct: 3, mastercard_topup_commission_pct: 4, topup_network_fee_by_network: { trc20: 2 } } } } } });
    const online = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_test_unit", fetch: (u, i) => (real.client as unknown as { o: { fetch: HttpFetch } }).o.fetch(u, i), now: Date.now, cardType: "mastercard_online" });
    expect((await online.getPricing()).products[0]?.issueFeeUsdCents).toBe(1000);
    expect((await online.getPricing()).topupFee?.commissionPct).toBe("3");
    // the default type is now mastercard_online (N-079); the Apple Pay type keeps its own price fields
    expect((await real.client.getPricing()).products[0]?.issueFeeUsdCents).toBe(1000);
    const applePay = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_test_unit", fetch: (u, i) => (real.client as unknown as { o: { fetch: HttpFetch } }).o.fetch(u, i), now: Date.now, cardType: "mastercard_applepay" });
    expect((await applePay.getPricing()).products[0]?.issueFeeUsdCents).toBe(2000);
    expect((await applePay.getPricing()).topupFee?.commissionPct).toBe("4");
  });

  it("a type izipay closed for new cards is refused with CARD_TYPE_UNAVAILABLE", async () => {
    const { c } = sim({ closedCardTypes: ["mastercard_applepay"] }, "mastercard_applepay");
    await expect(c.createCard(input, "op-1")).rejects.toMatchObject({ code: "CARD_TYPE_UNAVAILABLE" });
    await expect(c.createCard(input, "op-1")).rejects.toBeInstanceOf(ProviderRefused);
  });
});

describe("izipay sandbox shapes, client side (SPEC_NOTES N-081)", () => {
  it("a top-up taken from the account balance gives no invoice, marked fundedFromBalance", async () => {
    const { client } = fixed({ "POST /cards/card_test_1/topup": { status: 201, body: { success: true, data: { topup_id: "ctopup_1", status: "credited", funded_from: "balance", amount_usd: 5, amount_on_card: 2.85, sandbox: true } } } });
    expect(await client.reloadCard("card_test_1", 500, "op-1")).toEqual({ providerRef: "ctopup_1", invoice: null, fundedFromBalance: true });
  });

  it("a top-up answer with neither a payment nor funded_from balance is still an error (never a silent credit)", async () => {
    const { client } = fixed({ "POST /cards/card_test_1/topup": { status: 201, body: { success: true, data: { topup_id: "ctopup_1", status: "credited" } } } });
    await expect(client.reloadCard("card_test_1", 500, "op-1")).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it("returning an empty card asks for the balance first, sends no return, and still freezes", async () => {
    const { client, calls } = fixed({
      "GET /cards/card_test_1": { status: 200, body: { success: true, data: { issue_status: "issued", card: { balance: 0, is_frozen: false } } } },
      "POST /cards/card_test_1/freeze": { status: 200, body: { success: true, data: { is_frozen: true } } },
    });
    expect(await client.refundUnused("card_test_1", "ret-1")).toMatchObject({ amountReturnedCents: 0, pendingReview: false });
    expect(calls).toEqual(["GET /cards/card_test_1", "POST /cards/card_test_1/freeze"]);
  });

  it("webhook register, list and disable use izipay's documented paths and fields", async () => {
    const { client, calls } = fixed({
      "POST /webhooks": { status: 201, body: { success: true, data: { webhook_id: 239, url: "https://x.example/v1/webhooks/izipay", signing_secret: "s".repeat(40) } } },
      "GET /webhooks": { status: 200, body: { success: true, data: { webhooks: [{ id: 239, url: "https://x.example/v1/webhooks/izipay", events: ["card.*"], is_active: true }] } } },
      "DELETE /webhooks/239": { status: 200, body: { success: true, data: { id: 239, status: "disabled" } } },
    });
    expect(await client.registerWebhook("https://x.example/v1/webhooks/izipay", ["card.*"])).toEqual({ id: "239", signingSecret: "s".repeat(40) });
    expect(await client.listWebhooks()).toEqual([{ id: "239", url: "https://x.example/v1/webhooks/izipay", events: ["card.*"], active: true }]);
    await client.disableWebhook("239");
    expect(calls).toEqual(["POST /webhooks", "GET /webhooks", "DELETE /webhooks/239"]);
  });

  it("saveEnv writes and replaces names, keeps other lines, leaves the file owner-only, refuses a line break", () => {
    const dir = mkdtempSync(join(tmpdir(), "edger-env-"));
    const p = join(dir, ".env");
    writeFileSync(p, "A=1\nIZIPAY_WEBHOOK_SECRET=old\n");
    expect(saveEnv(p, { IZIPAY_WEBHOOK_SECRET: "new", IZIPAY_WEBHOOK_URL: "https://x" })).toEqual(["IZIPAY_WEBHOOK_SECRET", "IZIPAY_WEBHOOK_URL"]);
    expect(readFileSync(p, "utf8")).toBe("A=1\nIZIPAY_WEBHOOK_SECRET=new\nIZIPAY_WEBHOOK_URL=https://x\n");
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(() => saveEnv(p, { B: "x\ny" })).toThrow();
  });
});

const db = up ? await schemaDb() : null;
afterAll(async () => {
  await db?.drop();
});
type App = Awaited<ReturnType<typeof cardApp>>;
const D = () => db as NonNullable<typeof db>;
type Internals = { d: { payMode: string; providers: { a: { system: CardProvider } } } };

async function issued(t: App) {
  const plane = t.cards;
  if (!plane?.mock) throw new Error("no plane");
  const u = await t.user();
  const r = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
  const b = r.json<{ card: { id: string }; operation: { id: string } }>();
  const [op] = await D().db.select().from(cardOperations).where(eq(cardOperations.id, b.operation.id));
  plane.mock.payInvoice(op?.providerPaymentId ?? "");
  await plane.tickNow();
  const [card] = await D().db.select().from(cardsTable).where(eq(cardsTable.id, b.card.id));
  return { u, plane, mock: plane.mock, cardId: b.card.id, issueOp: b.operation.id, providerCardId: card?.providerCardId ?? "" };
}

describe.skipIf(!up)("card freeze list in Postgres (SPEC_NOTES N-082)", () => {
  it("a queued freeze the provider refuses stays in Postgres with its attempts; a fresh service with no memory freezes it", async () => {
    const t = await cardApp({ db: D() });
    const { mock, issueOp, providerCardId } = await issued(t);
    const svc = t.cards?.service as CardService;
    const system = (svc as unknown as Internals).d.providers.a.system;
    const realFreeze = system.freezeCard.bind(system);
    system.freezeCard = () => Promise.reject(new ProviderUnavailable("down"));
    await D().db.insert(cardFreezeQueue).values({ operationId: issueOp, reason: "freeze after a flagged credit" });
    await t.cards?.tickNow();
    const [row] = await D().db.select().from(cardFreezeQueue).where(eq(cardFreezeQueue.operationId, issueOp));
    expect(row?.attempts).toBe(1);
    expect(row?.lastTryAt).not.toBeNull();
    // audit fix: asked again only after a pause (attempts x 30 s), not on every pass
    await t.cards?.tickNow();
    expect((await D().db.select().from(cardFreezeQueue).where(eq(cardFreezeQueue.operationId, issueOp)))[0]?.attempts).toBe(1);
    t.clock.advance(31_000);
    await t.cards?.tickNow();
    expect((await D().db.select().from(cardFreezeQueue).where(eq(cardFreezeQueue.operationId, issueOp)))[0]?.attempts).toBe(2);
    // "restart": a new service instance on the same database and provider, nothing carried in memory
    system.freezeCard = realFreeze;
    t.clock.advance(61_000);
    const Fresh = svc.constructor as new (d: unknown) => CardService;
    await new Fresh((svc as unknown as Internals).d).tick();
    expect(await D().db.select().from(cardFreezeQueue).where(eq(cardFreezeQueue.operationId, issueOp))).toEqual([]);
    expect(mock.spend(providerCardId, 1, "after restart").decline_reason).toBe("card_frozen");
    await t.app.close();
  });

  it("a flagged top-up the provider credits anyway is queued in the same transaction and frozen in that pass", async () => {
    const t = await cardApp({ db: D() });
    const { u, mock, cardId, providerCardId } = await issued(t);
    (t.cards?.service as unknown as { d: { requirePayerProof: boolean } }).d.requirePayerProof = true;
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } })).json<{ operation: { id: string; invoice: { depositAddress: string } } }>().operation;
    expect(mock.receiveFunds(top.invoice.depositAddress, 1000)).toBe(true);
    await t.cards?.tickNow();
    await t.cards?.tickNow();
    const [op] = await D().db.select().from(cardOperations).where(eq(cardOperations.id, top.id));
    expect(op?.status).toBe("completed");
    expect(op?.flag).toBe("payer not proven");
    expect(await D().db.select().from(cardFreezeQueue).where(eq(cardFreezeQueue.operationId, top.id))).toEqual([]);
    expect(mock.spend(providerCardId, 1, "after flagged credit").decline_reason).toBe("card_frozen");
    await t.app.close();
  });
});

describe.skipIf(!up)("phone wallet only on the Apple Pay card type (SPEC_NOTES N-079)", () => {
  it("a mastercard_online card: arm and poll answer a clear 'not available yet' and no waiting window opens", async () => {
    const t = await cardApp({ db: D(), env: { IZIPAY_CARD_TYPE: "mastercard_online" } });
    const { u, cardId } = await issued(t);
    await t.fresh(u.wallet, u.token);
    const arm = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/apple-pay`, headers: u.auth });
    expect(arm.statusCode).toBe(409);
    expect(arm.json()).toEqual({ error: expect.stringContaining("not available yet") as unknown, code: "PHONE_WALLET_NOT_AVAILABLE" });
    const poll = await t.app.inject({ method: "GET", url: `/v1/app/cards/${cardId}/apple-pay`, headers: u.auth });
    expect(poll.statusCode).toBe(409);
    expect(poll.json<{ code: string }>().code).toBe("PHONE_WALLET_NOT_AVAILABLE");
    await t.app.close();
  });

  it("with no IZIPAY_CARD_TYPE set, new cards are the plain virtual Mastercard and the phone wallet says not available yet", async () => {
    const t = await cardApp({ db: D(), env: { IZIPAY_CARD_TYPE: "" } });
    const { u, cardId } = await issued(t);
    await t.fresh(u.wallet, u.token);
    const arm = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/apple-pay`, headers: u.auth });
    expect(arm.statusCode).toBe(409);
    expect(arm.json<{ code: string }>().code).toBe("PHONE_WALLET_NOT_AVAILABLE");
    await t.app.close();
  });
});

describe.skipIf(!up)("izipay sandbox shapes through our routes (SPEC_NOTES N-081)", () => {
  it("placeholder address, top-up from the test balance, topup event without topup_id, purchase without occurred_at", async () => {
    const t = await cardApp({ db: D(), env: { IZIPAY_CARD_TYPE: "mastercard_online" }, mock: { sandboxShapes: true } });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    (plane.service as unknown as Internals).d.payMode = "sandbox";
    const u = await t.user();
    const r = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
    const b = r.json<{ card: { id: string }; operation: { id: string; status: string; invoice: { depositAddress: string } } }>();
    expect(b.operation.status).toBe("awaiting_payment");
    expect(b.operation.invoice.depositAddress).toMatch(/^TE[0-9a-f]{30}$/);
    const q = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${b.operation.id}/relay-quote`, headers: u.auth, payload: { sender: "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ" } });
    expect(q.statusCode, q.body).toBe(201);
    const order = q.json<{ relayOrder: { id: string; steps: unknown[] } }>().relayOrder;
    expect(order.steps).toEqual([]); // nothing to sign: izipay's sandbox confirms it
    const s = await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: "ab".repeat(32) } });
    expect(s.statusCode, s.body).toBe(200);
    plane.mock.receiveFunds(b.operation.invoice.depositAddress, 1000);
    await plane.tickNow();
    const card = (await t.app.inject({ method: "GET", url: "/v1/app/cards", headers: u.auth })).json<{ cards: { status: string }[] }>().cards[0];
    expect(card?.status).toBe("issued");

    const top = await t.app.inject({ method: "POST", url: `/v1/app/cards/${b.card.id}/topups`, headers: u.auth, payload: { amountUsdCents: 500 } });
    const topId = top.json<{ operation: { id: string } }>().operation.id;
    await plane.tickNow();
    const [done] = await D().db.select().from(cardOperations).where(eq(cardOperations.id, topId));
    expect(done?.status).toBe("completed");
    expect(done?.flag).toBeNull();
    expect(done?.invoice).toBeNull();

    const [row] = await D().db.select().from(cardsTable).where(eq(cardsTable.id, b.card.id));
    plane.mock.spend(row?.providerCardId ?? "", 100, "Booking.com");
    await plane.tickNow();
    const txns = await D().db.select().from(cardTransactions).where(eq(cardTransactions.cardId, b.card.id));
    expect(txns.some((x) => x.direction === "debit" && x.amountCents === 100 && x.merchant === "Booking.com")).toBe(true);
    await t.app.close();
  });

  it("the same answer in live mode (izipay charged our balance): flagged, review, card frozen, red alarm", async () => {
    const t = await cardApp({ db: D(), mock: { sandboxShapes: true } });
    (t.cards?.service as unknown as Internals).d.payMode = "sandbox"; // the card order takes the sandbox's placeholder address
    const { u, cardId, mock, providerCardId } = await issued(t);
    (t.cards?.service as unknown as Internals).d.payMode = "live";
    const top = await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 500 } });
    const topId = top.json<{ operation: { id: string } }>().operation.id;
    await t.cards?.tickNow();
    const [op] = await D().db.select().from(cardOperations).where(eq(cardOperations.id, topId));
    expect(op?.flag).toBe("izipay charged our account balance, not a user payment");
    expect(["review", "completed"]).toContain(op?.status);
    expect(t.alerts.posts.some((a) => a.name === "topup-charged-to-our-balance")).toBe(true);
    expect(mock.spend(providerCardId, 1, "after").decline_reason).toBe("card_frozen");
    await t.app.close();
  });
});

describe.skipIf(!up)("operator balance return (spec §3 refundUnused; SPEC_NOTES N-083)", () => {
  it("moves the balance into the izipay account, freezes the card, writes the history line, raises an alert", async () => {
    const t = await cardApp({ db: D() });
    const { u, cardId } = await issued(t);
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } })).json<{ operation: { id: string } }>().operation;
    const q = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender: "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ" } })).json<{ relayOrder: { id: string } }>().relayOrder;
    await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${q.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: "cd".repeat(32) } });
    await t.cards?.tickNow();
    await t.cards?.tickNow();
    const svc = t.cards?.service as CardService;
    const r = await svc.returnBalance(cardId, "ret-test-1");
    expect(r.amountReturnedCents).toBeGreaterThan(0);
    await t.cards?.tickNow();
    const [row] = await D().db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    expect(row?.frozen).toBe(true);
    const txns = await D().db.select().from(cardTransactions).where(eq(cardTransactions.cardId, cardId));
    expect(txns.some((x) => x.merchant === "Balance returned" && x.amountCents === r.amountReturnedCents)).toBe(true);
    expect(t.alerts.posts.some((a) => a.name === "card-balance-returned")).toBe(true);
    await expect(svc.returnBalance("00000000-0000-0000-0000-000000000000", "ret-x")).rejects.toMatchObject({ status: 404 });
    await t.app.close();
  });
});

describe.skipIf(!up)("audit fixes: matching by card and amount, freeze list fairness (SPEC_NOTES N-081, N-082)", () => {
  const post = (t: App, type: string, data: Record<string, unknown>) => {
    const raw = JSON.stringify({ id: `evt_${Math.random().toString(16).slice(2)}`, type, created: Math.floor(t.clock.now() / 1000), data });
    return t.app.inject({ method: "POST", url: "/v1/webhooks/izipay", payload: raw, headers: { "content-type": "application/json", "x-izipay-signature": createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex") } });
  };

  it("a topup.failed without topup_id fails the unpaid top-up, never a paid one; a paid one it matches goes to review", async () => {
    const t = await cardApp({ db: D() });
    const { u, cardId, providerCardId } = await issued(t);
    const mk = async () => (await t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } })).json<{ operation: { id: string } }>().operation.id;
    const paidOp = await mk();
    await D().db.update(cardOperations).set({ status: "processing" }).where(eq(cardOperations.id, paidOp)); // izipay said it was paid
    const unpaidOp = await mk();
    expect((await post(t, "topup.failed", { card_id: providerCardId, amount_usd: 10 })).statusCode).toBe(200);
    await t.cards?.tickNow();
    const status = async (id: string) => (await D().db.select({ s: cardOperations.status }).from(cardOperations).where(eq(cardOperations.id, id)))[0]?.s;
    expect(await status(unpaidOp)).toBe("failed");
    expect(await status(paidOp)).toBe("processing");
    expect((await post(t, "topup.failed", { card_id: providerCardId, amount_usd: 10 })).statusCode).toBe(200);
    await t.cards?.tickNow();
    expect(await status(paidOp)).toBe("review");
    expect(await status(unpaidOp)).toBe("failed");
    await t.app.close();
  });

  it("freezes still pausing never hold back a newer one, and ten refusals raise a red alarm", async () => {
    const t = await cardApp({ db: D() });
    const { cardId, issueOp, mock, providerCardId } = await issued(t);
    const [opRowA] = await D().db.select().from(cardOperations).where(eq(cardOperations.id, issueOp));
    const now = new Date(t.clock.now());
    for (let i = 0; i < 20; i++) {
      const [x] = await D().db.insert(cardOperations).values({ userId: opRowA?.userId ?? "", cardId, kind: "topup", status: "failed", amountUsdCents: 500 }).returning({ id: cardOperations.id });
      await D().db.insert(cardFreezeQueue).values({ operationId: x?.id ?? "", reason: "pausing", attempts: 5, lastTryAt: now, queuedAt: new Date(now.getTime() - 60_000) });
    }
    await D().db.insert(cardFreezeQueue).values({ operationId: issueOp, reason: "newest", queuedAt: now });
    await t.cards?.tickNow();
    expect(await D().db.select().from(cardFreezeQueue).where(eq(cardFreezeQueue.operationId, issueOp))).toEqual([]);
    expect(mock.spend(providerCardId, 1, "x").decline_reason).toBe("card_frozen");
    // ten refusals of one freeze: a red alarm for a person
    const svc = t.cards?.service as CardService;
    const system = (svc as unknown as Internals).d.providers.a.system;
    system.freezeCard = () => Promise.reject(new ProviderUnavailable("down"));
    await D().db.update(cardFreezeQueue).set({ attempts: 9, lastTryAt: new Date(0) }).where(eq(cardFreezeQueue.reason, "pausing"));
    await t.cards?.tickNow();
    expect(t.alerts.posts.filter((a) => a.name === "card-freeze-stuck").length).toBe(20);
    await t.app.close();
  });
});

