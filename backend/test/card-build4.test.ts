/**
 * Build 4 fix: the spec §9 $10,000 card balance cap also counts top-ups that are paid but not yet credited
 * (SPEC_NOTES N-058).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { cardOperations, cards as cardsTable, relayOrders, type OpStatus } from "../src/card/db.js";
import { cardApp, ISSUE, pgAvailable, schemaDb } from "./card-helpers.js";

const up = await pgAvailable();
const TRON_SENDER = "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ";
type App = Awaited<ReturnType<typeof cardApp>>;
type User = Awaited<ReturnType<App["user"]>>;

let db: Awaited<ReturnType<typeof schemaDb>>;
beforeAll(async () => {
  if (up) db = await schemaDb();
});
afterAll(async () => {
  if (up) await db.drop();
});

/** An issued card whose provider balance is `cents`. */
async function cardWithBalance(t: App, u: User, cents: number) {
  const plane = t.cards;
  if (!plane?.mock) throw new Error("no plane");
  const r = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
  expect(r.statusCode).toBe(201);
  const b = r.json<{ card: { id: string }; operation: { id: string } }>();
  const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, b.operation.id));
  plane.mock.payInvoice(op?.providerPaymentId ?? "");
  await plane.tickNow();
  const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, b.card.id));
  plane.mock.setBalance(card?.providerCardId ?? "", cents);
  return b.card.id;
}

const topup = (t: App, u: User, cardId: string, cents: number) => t.app.inject({ method: "POST", url: `/v1/app/cards/${cardId}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: cents } });

/** Starts a $900 top-up and moves it to `status` (as the provider's events would). */
async function pendingTopup(t: App, u: User, cardId: string, status: OpStatus): Promise<string> {
  const r = await topup(t, u, cardId, 90_000);
  expect(r.statusCode, r.body).toBe(201);
  const id = r.json<{ operation: { id: string } }>().operation.id;
  await db.db.update(cardOperations).set({ status }).where(eq(cardOperations.id, id));
  return id;
}

describe.skipIf(!up)("Build 4: balance cap counts paid, not yet credited top-ups (spec §9, SPEC_NOTES N-058)", () => {
  for (const status of ["processing", "review"] as const) {
    it(`counts a top-up in ${status}`, async () => {
      const t = await cardApp({ db });
      const u = await t.user();
      // provider balance $9,000, plus $900 paid and waiting to be credited
      const cardId = await cardWithBalance(t, u, 900_000);
      await pendingTopup(t, u, cardId, status);
      // $9,000 + $950 would pass without the pending $900; with it, it is $10,850
      const over = await topup(t, u, cardId, 95_000);
      expect(over.statusCode).toBe(400);
      expect(over.json<{ error: string }>().error).toMatch(/card balance limit/);
      // exactly up to the cap is fine: $9,000 + $900 + $100 = $10,000
      expect((await topup(t, u, cardId, 10_000)).statusCode).toBe(201);
      await t.app.close();
    });
  }

  it("counts an unpaid invoice whose Relay payment was already reported", async () => {
    const t = await cardApp({ db });
    const u = await t.user();
    const cardId = await cardWithBalance(t, u, 950_000);
    const r = await topup(t, u, cardId, 40_000);
    const op = r.json<{ operation: { id: string } }>().operation;
    const q = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${op.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } });
    expect(q.statusCode).toBe(201);
    await db.db.update(relayOrders).set({ status: "submitted" }).where(eq(relayOrders.operationId, op.id));
    // $9,500 + $400 in flight + $500 = $10,400: refused for the cap, before the one-unpaid-invoice rule
    const over = await topup(t, u, cardId, 50_000);
    expect(over.statusCode).toBe(400);
    expect(over.json<{ error: string }>().error).toMatch(/card balance limit/);
    // a quote that was never paid does not count
    await db.db.update(relayOrders).set({ status: "quoted" }).where(eq(relayOrders.operationId, op.id));
    expect((await topup(t, u, cardId, 50_000)).statusCode).toBe(409); // now only the unpaid-invoice rule applies
    await t.app.close();
  });

  for (const status of ["completed", "failed", "expired"] as const) {
    it(`does not count a top-up that is ${status} (credited already, or never paid)`, async () => {
      const t = await cardApp({ db });
      const u = await t.user();
      const cardId = await cardWithBalance(t, u, 900_000);
      const id = await pendingTopup(t, u, cardId, status);
      // settled before this top-up reads the balance (a completed one is in that balance already)
      await db.db.update(cardOperations).set({ updatedAt: new Date(0) }).where(eq(cardOperations.id, id));
      expect((await topup(t, u, cardId, 95_000)).statusCode).toBe(201);
      await t.app.close();
    });
  }

  it("also counts pending top-ups when the provider is down and the stored balance is used", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const cardId = await cardWithBalance(t, u, 900_000);
    await pendingTopup(t, u, cardId, "processing"); // this read stores $9,000
    plane.mock.killOn("getCardBalance");
    expect((await topup(t, u, cardId, 95_000)).statusCode).toBe(400);
    await t.app.close();
  });

  it("counts a top-up that completed after the balance was read (the balance may not show it yet)", async () => {
    const t = await cardApp({ db });
    const u = await t.user();
    const cardId = await cardWithBalance(t, u, 900_000);
    const id = await pendingTopup(t, u, cardId, "completed");
    // the completion lands just after this top-up reads the provider balance
    await db.db.update(cardOperations).set({ updatedAt: new Date(Date.now() + 3_600_000 * 24 * 3650) }).where(eq(cardOperations.id, id));
    expect((await topup(t, u, cardId, 95_000)).statusCode).toBe(400);
    await t.app.close();
  });

  it("refuses a top-up when the provider is down and the stored balance is known to be stale", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const cardId = await cardWithBalance(t, u, 100_000);
    await db.db.update(cardsTable).set({ balanceRefreshPending: true }).where(eq(cardsTable.id, cardId));
    plane.mock.killOn("getCardBalance");
    const r = await topup(t, u, cardId, 10_000);
    expect(r.statusCode).toBe(503);
    expect(r.json<{ error: string }>().error).toMatch(/not answering/);
    await t.app.close();
  });
});

describe.skipIf(!up)("Build 4: one-tap freeze (spec §3, Overview §9 item 8; SPEC_NOTES N-063)", () => {
  const post = (t: App, path: string, u?: User) => t.app.inject({ method: "POST", url: path, ...(u ? { headers: u.auth } : {}) });

  it("freeze needs a session only; the provider declines purchases while frozen; unfreeze needs fresh-auth", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const cardId = await cardWithBalance(t, u, 5000);
    const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    const pid = card?.providerCardId ?? "";

    expect((await post(t, `/v1/app/cards/${cardId}/freeze`)).statusCode).toBe(401);
    const f = await post(t, `/v1/app/cards/${cardId}/freeze`, u);
    expect(f.statusCode).toBe(200);
    expect(f.json()).toMatchObject({ card: { id: cardId, frozen: true } });
    expect((await t.app.inject({ method: "GET", url: "/v1/app/cards", headers: u.auth })).json<{ cards: { frozen: boolean }[] }>().cards[0]?.frozen).toBe(true);

    plane.mock.spend(pid, 100, "while frozen");
    await plane.tickNow();
    // a stolen session alone cannot unfreeze
    expect((await post(t, `/v1/app/cards/${cardId}/unfreeze`, u)).statusCode).toBe(401);
    await t.fresh(u.wallet, u.token);
    const un = await post(t, `/v1/app/cards/${cardId}/unfreeze`, u);
    expect(un.statusCode).toBe(200);
    expect(un.json()).toMatchObject({ card: { frozen: false } });
    plane.mock.spend(pid, 100, "after unfreeze");
    await plane.tickNow();
    const txns = (await t.app.inject({ method: "GET", url: `/v1/app/cards/${cardId}/transactions`, headers: u.auth })).json<{ transactions: { merchant: string | null; status: string }[] }>().transactions;
    expect(txns.find((x) => x.merchant === "while frozen")?.status).toBe("failed");
    expect(txns.find((x) => x.merchant === "after unfreeze")?.status).toBe("success");
    await t.app.close();
  });

  it("another user's card is 404; a card not issued yet is 409", async () => {
    const t = await cardApp({ db });
    const a = await t.user();
    const b = await t.user();
    const cardId = await cardWithBalance(t, a, 0);
    expect((await post(t, `/v1/app/cards/${cardId}/freeze`, b)).statusCode).toBe(404);
    const r = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: b.auth, payload: ISSUE });
    const pending = r.json<{ card: { id: string } }>().card.id;
    expect((await post(t, `/v1/app/cards/${pending}/freeze`, b)).statusCode).toBe(409);
    await t.app.close();
  });

  it("when the provider is down the freeze is refused and the stored state does not change", async () => {
    const t = await cardApp({ db });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const cardId = await cardWithBalance(t, u, 0);
    plane.mock.killOn("freezeCard");
    expect((await post(t, `/v1/app/cards/${cardId}/freeze`, u)).statusCode).toBe(503);
    const [row] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    expect(row?.frozen).toBe(false);
    await t.app.close();
  });
});
