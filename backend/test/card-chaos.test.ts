/**
 * Spec §10: relay-flow chaos (kill the provider mid-operation 100 times; every run ends completed, failed, expired
 * or review, never stuck) and the admin-path scan (no endpoint can redirect a pending operation or an existing
 * relay order: a route-table scan, a source scan of every write, and attempts through the real routes).
 */
import { readdirSync, readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { Wallet } from "ethers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cardOperations, cardProgramState, relayOrders } from "../src/card/db.js";
import { cardApp, FAST_TIMERS, ISSUE, pgAvailable, schemaDb } from "./card-helpers.js";

const up = await pgAvailable();
const TRON_SENDER = "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ";
const FINAL = ["completed", "failed", "expired", "review"];

/** Small seeded generator so a failing run can be replayed from its seed. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

describe.skipIf(!up)("chaos: kill the provider mid-operation, 100 runs (spec §10)", () => {
  let db: Awaited<ReturnType<typeof schemaDb>>;
  beforeAll(async () => {
    db = await schemaDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  it("every run ends completed, failed, expired or review", { timeout: 240_000 }, async () => {
    const invoiceTtlMs = 20_000;
    const t = await cardApp({ db, timers: FAST_TIMERS, invoiceTtlMs });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const { service, mock } = plane;
    const { stub } = plane;
    if (!stub) throw new Error("no relay stub");
    const horizon = invoiceTtlMs + (FAST_TIMERS.processingGraceMs ?? 0) + (FAST_TIMERS.submittingTimeoutMs ?? 0) + (FAST_TIMERS.submittedTimeoutMs ?? 0);
    const outcomes: Record<string, number> = {};
    const killPoints = ["before-submit", "after-invoice", "after-payment", "after-deposit", "mid-delivery"] as const;

    for (let run = 0; run < 100; run++) {
      const seed = 1000 + run;
      const r = rng(seed);
      const address = Wallet.createRandom().address;
      const kill = killPoints[run % killPoints.length] ?? "before-submit";
      const topupRun = kill === "after-deposit" || kill === "mid-delivery" || r() < 0.3;
      const revive = r() < 0.5;
      mock.revive();
      stub.revive();
      let opId: string;
      try {
        if (topupRun) {
          // an issued card first, with the provider up
          const issued = await service.issue(address, ISSUE);
          mock.payInvoice(issued.operation.providerPaymentId ?? "");
          await plane.tickNow();
          if (kill === "before-submit") mock.killOn("reloadCard");
          const op = await service.topup(address, issued.card.id, 500 + Math.floor(r() * 5000));
          opId = op.id;
          if (kill === "after-invoice") mock.kill();
          if (op.status === "awaiting_payment") {
            const order = await service.relayQuote(address, op.id, { sender: TRON_SENDER });
            if (kill === "after-payment") mock.kill();
            if (kill === "mid-delivery") stub.kill();
            await service.relaySubmitted(address, order.id, { step: "approve", txHash: (run * 2 + 1).toString(16).padStart(64, "0") }).catch(() => undefined);
            await service.relaySubmitted(address, order.id, { step: "deposit", txHash: (run * 2 + 2).toString(16).padStart(64, "0") }).catch(() => undefined);
            if (kill === "after-deposit") mock.kill();
          }
        } else {
          if (kill === "before-submit") mock.killOn("createCard");
          const issued = await service.issue(address, ISSUE).catch((e: unknown) => {
            throw Object.assign(new Error(`seed ${String(seed)}: issue threw ${(e as Error).message}`), { cause: e });
          });
          opId = issued.operation.id;
          if (kill === "after-invoice") mock.kill();
          if (kill === "after-payment" || r() < 0.5) {
            const was = mock;
            was.revive();
            was.payInvoice(issued.operation.providerPaymentId ?? "", { issue: r() < 0.7 });
            if (r() < 0.2) was.failIssuance(issued.operation.providerPaymentId ?? "");
            if (kill === "after-payment") was.kill();
          }
        }
      } catch (e) {
        throw new Error(`seed ${String(seed)} (${kill}): ${(e as Error).message}`, { cause: e });
      }
      // time passes in uneven steps; the provider may come back part way
      let elapsed = 0;
      let step = 0;
      while (elapsed <= horizon * 1.5) {
        const dt = Math.floor(1000 + r() * 6000);
        t.clock.advance(dt);
        elapsed += dt;
        if (revive && step === 3) {
          mock.revive();
          stub.revive();
        }
        await plane.tickNow();
        step++;
      }
      const [row] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, opId));
      const status = row?.status ?? "missing";
      expect(FINAL, `seed ${String(seed)} kill=${kill} revive=${String(revive)} topup=${String(topupRun)} ended ${status}`).toContain(status);
      outcomes[status] = (outcomes[status] ?? 0) + 1;
    }
    mock.revive();
    stub.revive();
    // the runs reached more than one kind of ending
    expect(Object.keys(outcomes).length).toBeGreaterThanOrEqual(3);
    await t.app.close();
  });
});

describe.skipIf(!up)("chaos over the Build 3 code: provider B after the BIN switch, screening hits, 60 runs", () => {
  let db: Awaited<ReturnType<typeof schemaDb>>;
  beforeAll(async () => {
    db = await schemaDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  it("every run ends completed, failed, expired or review; every screening-blocked reload is refunded", { timeout: 240_000 }, async () => {
    const invoiceTtlMs = 20_000;
    const t = await cardApp({ db, timers: FAST_TIMERS, invoiceTtlMs });
    const plane = t.cards;
    if (!plane?.mock || !plane.mockB || !plane.stub) throw new Error("no plane");
    const { service, stub } = plane;
    const mockB = plane.mockB;
    // the BIN switch: every new card in this test goes to provider B
    await db.db.update(cardProgramState).set({ activeProvider: "b", reason: "chaos" });
    const horizon = invoiceTtlMs + (FAST_TIMERS.processingGraceMs ?? 0) + (FAST_TIMERS.submittingTimeoutMs ?? 0) + (FAST_TIMERS.submittedTimeoutMs ?? 0);
    const outcomes: Record<string, number> = {};
    let blocked = 0;
    for (let run = 0; run < 60; run++) {
      const seed = 5000 + run;
      const r = rng(seed);
      const address = Wallet.createRandom().address;
      const sender = run % 3 === 0 ? TRON_SENDER : Wallet.createRandom().address;
      const chainId = sender === TRON_SENDER ? undefined : 42161;
      mockB.revive();
      stub.revive();
      t.screen.listed.clear();
      const issued = await service.issue(address, ISSUE);
      expect(issued.card.providerScope).toBe(plane.scopeB);
      mockB.payInvoice(issued.operation.providerPaymentId ?? "");
      await plane.tickNow();
      const op = await service.topup(address, issued.card.id, 500 + Math.floor(r() * 5000));
      const hitAt = r() < 0.4 ? (r() < 0.5 ? "quote" : "fill") : null;
      if (r() < 0.3) mockB.kill();
      if (op.status === "awaiting_payment") {
        if (hitAt === "quote") t.screen.add(sender);
        const order = await service.relayQuote(address, op.id, { sender, ...(chainId ? { originChainId: chainId, currency: "USDC" } : {}) }).catch(() => null);
        if (order) {
          const hash = (n: number) => (chainId ? `0x${n.toString(16).padStart(64, "0")}` : n.toString(16).padStart(64, "0"));
          await service.relaySubmitted(address, order.id, { step: "approve", txHash: hash(run * 2 + 1) }).catch(() => undefined);
          if (hitAt === "fill") t.screen.add(sender);
          await service.relaySubmitted(address, order.id, { step: "deposit", txHash: hash(run * 2 + 2) }).catch(() => undefined);
        }
      }
      let elapsed = 0;
      let step = 0;
      while (elapsed <= horizon * 1.5) {
        const dt = Math.floor(1000 + r() * 6000);
        t.clock.advance(dt);
        elapsed += dt;
        if (step === 3) {
          mockB.revive();
          stub.revive();
        }
        await plane.tickNow();
        step++;
      }
      const [row] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, op.id));
      const status = row?.status ?? "missing";
      expect(FINAL, `seed ${String(seed)} hit=${String(hitAt)} ended ${status}`).toContain(status);
      outcomes[status] = (outcomes[status] ?? 0) + 1;
      // a blocked Relay reload never fills and always ends refunded; a blocked direct transfer (already on its way to
      // izipay) leaves the operation in review for a person (SPEC_NOTES N-066)
      for (const o of await db.db.select().from(relayOrders).where(eq(relayOrders.operationId, op.id))) {
        if (o.route === "direct" && o.status === "blocked") {
          expect(status, `seed ${String(seed)}`).toBe("review");
          continue;
        }
        expect(o.status, `seed ${String(seed)}`).not.toBe("blocked");
        if (o.status === "refunded") {
          blocked++;
          expect(status).not.toBe("completed");
        }
      }
    }
    await db.db.update(cardProgramState).set({ activeProvider: "a" });
    expect(blocked).toBeGreaterThan(0);
    expect(Object.keys(outcomes).length).toBeGreaterThanOrEqual(2);
    expect(plane.mock.calls.createCard ?? 0).toBe(0); // nothing went to provider A after the switch
    await t.app.close();
  });
});

describe.skipIf(!up)("admin-path scan (spec §8, §10)", () => {
  let db: Awaited<ReturnType<typeof schemaDb>>;
  beforeAll(async () => {
    db = await schemaDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  it("the route table holds exactly the spec §6 card endpoints: no admin, redirect, update or delete paths", async () => {
    const t = await cardApp({ db });
    const routes = t.app
      .printRoutes({ commonPrefix: false })
      .split("\n")
      .filter((l) => /v1/.test(l))
      .join("\n");
    for (const bad of [/admin/i, /redirect/i, /recipient/i, /withdraw/i, /\bPUT\b/, /\bPATCH\b/, /\bDELETE\b/]) expect(routes).not.toMatch(bad);
    const methods: string[] = [];
    for (const [m, u] of [
      ["GET", "/v1/app/cards/pricing"],
      ["GET", "/v1/app/cards"],
      ["POST", "/v1/app/cards"],
      ["POST", "/v1/app/cards/00000000-0000-0000-0000-000000000000/topups"],
      ["GET", "/v1/app/card-operations/00000000-0000-0000-0000-000000000000"],
      ["POST", "/v1/app/card-operations/00000000-0000-0000-0000-000000000000/relay-quote"],
      ["POST", "/v1/app/relay-orders/00000000-0000-0000-0000-000000000000/submitted"],
      ["GET", "/v1/app/cards/00000000-0000-0000-0000-000000000000/transactions"],
      ["POST", "/v1/app/cards/00000000-0000-0000-0000-000000000000/reveal"],
      ["POST", "/v1/app/cards/00000000-0000-0000-0000-000000000000/apple-pay"],
      ["GET", "/v1/app/cards/00000000-0000-0000-0000-000000000000/apple-pay"],
      // Build 4: one-tap freeze (spec §3, Overview §9 item 8; N-063)
      ["POST", "/v1/app/cards/00000000-0000-0000-0000-000000000000/freeze"],
      ["POST", "/v1/app/cards/00000000-0000-0000-0000-000000000000/unfreeze"],
    ] as const) {
      const res = await t.app.inject({ method: m, url: u });
      methods.push(`${m} ${u} ${String(res.statusCode)}`);
      expect(res.statusCode, `${m} ${u}`).toBe(401); // exists, and is session-gated
    }
    for (const [m, u] of [
      ["PUT", "/v1/app/relay-orders/00000000-0000-0000-0000-000000000000"],
      ["PATCH", "/v1/app/card-operations/00000000-0000-0000-0000-000000000000"],
      ["DELETE", "/v1/app/cards/00000000-0000-0000-0000-000000000000"],
      ["POST", "/v1/app/relay-orders/00000000-0000-0000-0000-000000000000/recipient"],
      ["POST", "/v1/admin/card-operations/00000000-0000-0000-0000-000000000000"],
    ] as const)
      expect((await t.app.inject({ method: m, url: u })).statusCode, `${m} ${u}`).toBe(404);
    expect(methods).toHaveLength(13);
    // Build 3: the only other routes are the two signed inboxes and the read-only status page; the BIN switch and
    // the screening lists have no route at all
    const all = t.app.printRoutes({ commonPrefix: false });
    for (const bad of [/bin/i, /switch/i, /program/i, /screen/i, /geo/i, /countr/i, /refund/i]) expect(all).not.toMatch(bad);
    expect((await t.app.inject({ method: "POST", url: "/v1/webhooks/provider-b", payload: "{}" })).statusCode).toBe(401);
    for (const m of ["POST", "PUT", "PATCH", "DELETE"] as const) for (const u of ["/status", "/status.json"]) expect([404, 405]).toContain((await t.app.inject({ method: m, url: u })).statusCode);
    await t.app.close();
  });

  it("source scan: no write anywhere sets a relay order's recipient, amount or steps, or replaces an operation's invoice", () => {
    const dir = new URL("../src/", import.meta.url);
    const files: string[] = [];
    const walk = (u: URL) => {
      for (const e of readdirSync(u, { withFileTypes: true })) {
        if (e.isDirectory()) walk(new URL(`${e.name}/`, u));
        else if (e.name.endsWith(".ts")) files.push(readFileSync(new URL(e.name, u), "utf8"));
      }
    };
    walk(dir);
    const src = files.join("\n");
    const relayUpdates = [...src.matchAll(/update\(relayOrders\)\s*\.set\(\{([^}]*)\}/g)].map((m) => m[1] ?? "");
    expect(relayUpdates.length).toBeGreaterThan(0);
    for (const set of relayUpdates) expect(set).not.toMatch(/recipient|amountUsdCents|steps|operationId|originChainId|sender/);
    const opUpdates = [...src.matchAll(/update\(cardOperations\)\s*\.set\(\{([^}]*)\}/g)].map((m) => m[1] ?? "");
    for (const set of opUpdates) expect(set).not.toMatch(/amountUsdCents|userId|cardId|kind/);
    // the invoice is written in exactly one place, right after the "already stored" check
    const invoiceWrites = opUpdates.filter((s) => /invoice/.test(s));
    expect(invoiceWrites).toHaveLength(1);
    expect(src).toMatch(/if \(cur\.invoice\) return cur; \/\/ stored by an earlier attempt: never regenerated\s+if \(bad\)/);
    // raw SQL never updates those tables behind the query builder's back
    expect(src).not.toMatch(/UPDATE\s+(relay_orders|card_operations)/i);
    // Build 3: a blocked reload is refunded only by Relay order id (back to its sender), never to an address
    expect([...src.matchAll(/\.refund\(([^)]*)\)/g)].map((m) => m[1])).toEqual(['order.providerOrderId ?? ""']);
    // the BIN switch is never written by the server: only scripts/bin-switch.ts (outside src) changes it
    expect(src).not.toMatch(/update\(cardProgramState\)/);
    // a card's provider scope is set once, when the row is made
    expect(src).not.toMatch(/update\(cards\)\s*\.set\(\{[^}]*providerScope/);
    // Build 4: the freeze write changes the frozen mirror only (never a balance, owner, scope or provider card)
    const freezeWrites = [...src.matchAll(/update\(cards\)\s*\.set\(\{ frozen \}\)/g)];
    expect(freezeWrites).toHaveLength(1);
  });

  it("attempts through the routes cannot send money elsewhere", async () => {
    const t = await cardApp({ db, timers: FAST_TIMERS });
    const plane = t.cards;
    if (!plane?.mock) throw new Error("no plane");
    const u = await t.user();
    const issued = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ card: { id: string }; operation: { id: string } }>();
    const [iop] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, issued.operation.id));
    plane.mock.payInvoice(iop?.providerPaymentId ?? "");
    await plane.tickNow();
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${issued.card.id}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1500 } })).json<{ operation: { id: string; invoice: { depositAddress: string } } }>();
    const attacker = "0x000000000000000000000000000000000000dEaD";
    // extra fields on the quote are ignored: recipient and amount come from the stored invoice
    const q = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER, recipient: attacker, depositAddress: attacker, amountUsdCents: 1, steps: [{ to: attacker }] } });
    expect(q.statusCode).toBe(201);
    const order = q.json<{ relayOrder: { id: string; recipient: string; amountUsdCents: number; steps: { to: string }[] } }>().relayOrder;
    expect(order.recipient).toBe(top.operation.invoice.depositAddress);
    expect(order.amountUsdCents).toBe(1500);
    expect(JSON.stringify(order.steps)).not.toContain(attacker.toLowerCase().slice(2, 10));
    // extra fields on "submitted" are ignored too
    await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: "ef".repeat(32), recipient: attacker } });
    const [stored] = await db.db.select().from(relayOrders).where(eq(relayOrders.id, order.id));
    expect(stored?.recipient).toBe(top.operation.invoice.depositAddress);
    // an order already on its way cannot be replaced by a new quote
    expect((await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } })).statusCode).toBe(409);
    // a second deposit hash cannot be swapped in
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: "aa".repeat(32) } })).statusCode).toBe(409);
    // another user cannot touch the order
    const v = await t.user();
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: v.auth, payload: { step: "approve", txHash: "bb".repeat(32) } })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: v.auth, payload: { sender: TRON_SENDER } })).statusCode).toBe(404);
    // a signed webhook cannot rewrite the invoice: submit again keeps the first one
    const before = (await db.db.select().from(cardOperations).where(eq(cardOperations.id, top.operation.id)))[0]?.invoice;
    await plane.service.submit(top.operation.id);
    const after = (await db.db.select().from(cardOperations).where(eq(cardOperations.id, top.operation.id)))[0]?.invoice;
    expect(after).toEqual(before);
    await t.app.close();
  });

  it("a quote whose route uses a contract outside RELAY_ALLOWED_TARGETS is refused; empty allowlist answers 503", async () => {
    for (const [targets, code] of [["0x1111111111111111111111111111111111111111", 502], ["", 503]] as const) {
      const t = await cardApp({ db, env: { RELAY_ALLOWED_TARGETS: targets } });
      const plane = t.cards;
      if (!plane?.mock) throw new Error("no plane");
      const u = await t.user();
      const issued = (await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE })).json<{ card: { id: string }; operation: { id: string } }>();
      const [iop] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, issued.operation.id));
      plane.mock.payInvoice(iop?.providerPaymentId ?? "");
      await plane.tickNow();
      const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${issued.card.id}/topups`, headers: u.auth, payload: { payNetwork: "bsc", amountUsdCents: 1500 } })).json<{ operation: { id: string } }>();
      const q = await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER } });
      expect(q.statusCode).toBe(code);
      // bad origins
      if (code === 502) {
        expect((await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER, originChainId: 999 } })).statusCode).toBe(400);
        expect((await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u.auth, payload: { sender: TRON_SENDER, currency: "USDC" } })).statusCode).toBe(400);
        expect((await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.operation.id}/relay-quote`, headers: u.auth, payload: { sender: "0x" + "1".repeat(40) } })).statusCode).toBe(400);
      }
      await t.app.close();
    }
  });
});
