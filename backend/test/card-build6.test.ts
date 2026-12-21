/**
 * Build 6: the on-chain payer check of direct USDT payments (spec §9; SPEC_NOTES N-075) and the lasting flag on an
 * operation the provider credited anyway (N-076).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { cardOperations, cards as cardsTable, relayOrders } from "../src/card/db.js";
import { NETWORKS } from "../src/card/izipay-api.js";
import { base58check } from "../src/card/pay-direct.js";
import { ChainPayerCheck, matchTransfer, SimulatedChain, TRANSFER_TOPIC, tronBase58 } from "../src/card/payer-check.js";
import type { FetchLike } from "../src/lib/fetcher.js";
import { loadConfig } from "../src/config.js";
import { cardApp, ISSUE, pgAvailable, schemaDb } from "./card-helpers.js";

const up = await pgAvailable();
const tron = (byte: string) => base58check(Buffer.from(`41${byte.repeat(20)}`, "hex"));
const body20 = (byte: string) => byte.repeat(20);
const pad = (h: string) => h.padStart(64, "0");
const TRON_USDT20 = "a614f803b6fd780986a42c78ec9c7f77e6ded13c"; // TR7NHqje... without the 41 prefix
const NAMED = tron("11");
const BAD = tron("22");
const DEPOSIT = tron("33");
const tronHash = (n: number) => n.toString(16).padStart(64, "0");

/** A fake chain endpoint: answers by path (TRON) or JSON-RPC method (EVM), and counts requests. */
function fakeChain(answer: (key: string, params: unknown) => unknown) {
  const calls: string[] = [];
  const fetch: FetchLike = (input, init) => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { method?: string; params?: unknown; value?: string };
    const key = body.method ?? new URL(input).pathname;
    calls.push(key);
    const out = answer(key, body.method ? body.params : body.value);
    if (out instanceof Error) return Promise.resolve(new Response("down", { status: 502 }));
    return Promise.resolve(new Response(JSON.stringify(body.method ? { jsonrpc: "2.0", id: 1, result: out } : out), { status: 200 }));
  };
  return { fetch, calls };
}

describe("on-chain payer reader (SPEC_NOTES N-075)", () => {
  const amount = 10_000_001n;
  const tronLog = (to20: string, value: bigint, token20 = TRON_USDT20, from20 = body20("22")) => ({ address: token20, topics: [TRANSFER_TOPIC, pad(from20), pad(to20)], data: pad(value.toString(16)) });
  const expectTron = { token: NETWORKS.trc20.usdt, to: DEPOSIT, amount };

  it("TRON: a solidified transfer gives the real sender and signer in base58; not solid yet = pending; unknown = not found", async () => {
    let solid = true;
    let newer: unknown = { id: "x", receipt: { result: "SUCCESS" }, log: [tronLog(body20("33"), amount)] };
    const c = fakeChain((path) => {
      if (path === "/walletsolidity/gettransactioninfobyid") return solid ? { id: "x", receipt: { result: "SUCCESS" }, log: [tronLog(body20("33"), amount), tronLog(body20("33"), 5n, TRON_USDT20, body20("66"))] } : {};
      if (path === "/wallet/gettransactioninfobyid") return newer;
      if (path === "/walletsolidity/gettransactionbyid") return { raw_data: { contract: [{ parameter: { value: { owner_address: `41${body20("44")}` } } }] } };
      return {};
    });
    const r = new ChainPayerCheck({ fetch: c.fetch, net: "live" });
    // a second holder that also sent USDT to the deposit address is given too, so it is screened
    expect(await r.check("trc20", tronHash(1), expectTron)).toEqual({ status: "confirmed", sender: tron("22"), signer: tron("44"), others: [tron("66")] });
    solid = false;
    expect(await r.check("trc20", tronHash(1), expectTron)).toEqual({ status: "pending" });
    // audit fix: a not-final transaction that pays someone else's invoice is refused, never "pending", so nobody can
    // claim another payment's transaction before it is final
    newer = { id: "x", receipt: { result: "SUCCESS" }, log: [tronLog(body20("55"), amount)] };
    expect((await r.check("trc20", tronHash(1), expectTron)).status).toBe("mismatch");
    const none = new ChainPayerCheck({ fetch: fakeChain(() => ({})).fetch, net: "live" });
    expect(await none.check("trc20", tronHash(1), expectTron)).toEqual({ status: "not_found" });
  });

  it("TRON: failed, other token, other destination and other amount are refused; a down endpoint is unavailable", async () => {
    const with_ = (info: unknown) => new ChainPayerCheck({ fetch: fakeChain((p) => (p === "/walletsolidity/gettransactioninfobyid" ? info : {})).fetch, net: "live" });
    expect((await with_({ id: "x", receipt: { result: "REVERT" }, log: [tronLog(body20("33"), amount)] }).check("trc20", tronHash(1), expectTron)).status).toBe("mismatch");
    expect(await with_({ id: "x", receipt: { result: "SUCCESS" }, log: [tronLog(body20("33"), amount, body20("99"))] }).check("trc20", tronHash(1), expectTron)).toEqual({ status: "mismatch", reason: "no USDT transfer to the invoice's deposit address" });
    expect(await with_({ id: "x", receipt: { result: "SUCCESS" }, log: [tronLog(body20("55"), amount)] }).check("trc20", tronHash(1), expectTron)).toEqual({ status: "mismatch", reason: "no USDT transfer to the invoice's deposit address" });
    expect(await with_({ id: "x", receipt: { result: "SUCCESS" }, log: [tronLog(body20("33"), amount - 1n)] }).check("trc20", tronHash(1), expectTron)).toEqual({ status: "mismatch", reason: "the amount is not the invoice amount" });
    const down = new ChainPayerCheck({ fetch: fakeChain(() => new Error("down")).fetch, net: "live" });
    expect(await down.check("trc20", tronHash(1), expectTron)).toEqual({ status: "unavailable" });
  });

  it("TRON: an optional TronGrid key is sent as its header, only to TronGrid", async () => {
    const seen: Record<string, string>[] = [];
    const fetch: FetchLike = (_u, init) => {
      seen.push(init?.headers as Record<string, string>);
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    await new ChainPayerCheck({ fetch, net: "live", tronApiKey: "k-123" }).check("trc20", tronHash(1), expectTron);
    expect(seen.every((h) => h["TRON-PRO-API-KEY"] === "k-123")).toBe(true);
    seen.length = 0;
    await new ChainPayerCheck({ fetch, net: "live", tronApiKey: "k-123" }).check("bsc", `0x${"ab".repeat(32)}`, { token: NETWORKS.bsc.usdt, to: `0x${"33".repeat(20)}`, amount });
    expect(seen.some((h) => "TRON-PRO-API-KEY" in h)).toBe(false);
  });

  const evmLog = (to20: string, value: bigint, removed = false) => ({ address: NETWORKS.eth.usdt, topics: [`0x${TRANSFER_TOPIC}`, `0x${pad(body20("22"))}`, `0x${pad(to20)}`], data: `0x${pad(value.toString(16))}`, removed });
  const expectEvm = { token: NETWORKS.eth.usdt, to: `0x${body20("33")}`, amount };
  const evm = (o: { chainId?: string; receipt?: unknown; tx?: unknown; head?: string }) =>
    fakeChain((m) => {
      if (m === "eth_chainId") return o.chainId ?? "0x1";
      if (m === "eth_getTransactionReceipt") return o.receipt ?? null;
      if (m === "eth_getTransactionByHash") return o.tx ?? null;
      if (m === "eth_blockNumber") return o.head ?? "0x100";
      return null;
    });
  const receipt = (logs: unknown[], status = "0x1") => ({ status, from: `0x${body20("44")}`, blockNumber: "0xf0", logs });

  it("EVM: final after enough confirmations; fewer = pending; mempool = not visible yet; unknown = not found", async () => {
    expect(await new ChainPayerCheck({ fetch: evm({ receipt: receipt([evmLog(body20("33"), amount)]) }).fetch, net: "live" }).check("eth", `0x${"ab".repeat(32)}`, expectEvm)).toEqual({ status: "confirmed", sender: `0x${body20("22")}`, signer: `0x${body20("44")}`, others: [] });
    expect((await new ChainPayerCheck({ fetch: evm({ receipt: receipt([evmLog(body20("33"), amount)]), head: "0xf5" }).fetch, net: "live" }).check("eth", `0x${"ab".repeat(32)}`, expectEvm)).status).toBe("pending");
    // a mempool-only transaction (no receipt) is not visible yet: its contents are unknown (audit fix)
    expect((await new ChainPayerCheck({ fetch: evm({ tx: { hash: "x" } }).fetch, net: "live" }).check("eth", `0x${"ab".repeat(32)}`, expectEvm)).status).toBe("not_found");
    expect((await new ChainPayerCheck({ fetch: evm({}).fetch, net: "live" }).check("eth", `0x${"ab".repeat(32)}`, expectEvm)).status).toBe("not_found");
  });

  it("EVM: a wrong chain id is unavailable (never confirms); reverted, removed logs and other amounts are refused", async () => {
    expect((await new ChainPayerCheck({ fetch: evm({ chainId: "0x38", receipt: receipt([evmLog(body20("33"), amount)]) }).fetch, net: "live" }).check("eth", `0x${"ab".repeat(32)}`, expectEvm)).status).toBe("unavailable");
    expect((await new ChainPayerCheck({ fetch: evm({ receipt: receipt([evmLog(body20("33"), amount)], "0x0") }).fetch, net: "live" }).check("eth", `0x${"ab".repeat(32)}`, expectEvm)).status).toBe("mismatch");
    expect((await new ChainPayerCheck({ fetch: evm({ receipt: receipt([evmLog(body20("33"), amount, true)]) }).fetch, net: "live" }).check("eth", `0x${"ab".repeat(32)}`, expectEvm)).status).toBe("mismatch");
    expect((await new ChainPayerCheck({ fetch: evm({ receipt: receipt([evmLog(body20("33"), amount + 1n)]) }).fetch, net: "live" }).check("eth", `0x${"ab".repeat(32)}`, expectEvm)).status).toBe("mismatch");
    // the test network answers a test chain id
    expect((await new ChainPayerCheck({ fetch: evm({ chainId: "0xaa36a7", receipt: receipt([evmLog(body20("33"), amount)]) }).fetch, net: "test" }).check("eth", `0x${"ab".repeat(32)}`, expectEvm)).status).toBe("confirmed");
  });

  it("payer endpoints must be https (a chain answer decides whether a payment counts); empty keeps the free default", () => {
    expect(() => loadConfig({ NODE_ENV: "test", PAYER_RPC_BSC: "http://bsc.example" })).toThrow(/PAYER_RPC_BSC must be an https URL/);
    expect(() => loadConfig({ NODE_ENV: "test", PAYER_TRON_URL: "not a url" })).toThrow(/PAYER_TRON_URL/);
    expect(loadConfig({ NODE_ENV: "test", PAYER_RPC_ETH: "https://eth.example/" }).payerUrls).toEqual({ trc20: "", bsc: "", eth: "https://eth.example", polygon: "" });
  });

  it("matchTransfer picks the transfer to the deposit address with the exact amount, and helpers round-trip", () => {
    const logs = [
      { address: TRON_USDT20, topics: [TRANSFER_TOPIC, pad(body20("66")), pad(body20("77"))], data: pad("5") },
      { address: TRON_USDT20, topics: [TRANSFER_TOPIC, pad(body20("22")), pad(body20("33"))], data: pad("a") },
    ];
    expect(matchTransfer(logs, TRON_USDT20, body20("33"), 10n)).toEqual({ from20: body20("22"), others20: [] });
    expect(tronBase58(`41${TRON_USDT20}`)).toBe(NETWORKS.trc20.usdt);
  });
});

const db = up ? await schemaDb() : null;
beforeAll(() => undefined);
afterAll(async () => {
  await db?.drop();
});

type App = Awaited<ReturnType<typeof cardApp>>;
async function topupReady(t: App) {
  const plane = t.cards;
  if (!plane?.mock || !plane.chain || !db) throw new Error("no plane");
  const u = await t.user();
  const r = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
  const b = r.json<{ card: { id: string }; operation: { id: string } }>();
  const [op] = await db.db.select().from(cardOperations).where(eq(cardOperations.id, b.operation.id));
  plane.mock.payInvoice(op?.providerPaymentId ?? "");
  await plane.tickNow();
  const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${b.card.id}/topups`, headers: u.auth, payload: { amountUsdCents: 1000 } })).json<{ operation: { id: string; invoice: { depositAddress: string } } }>().operation;
  const order = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender: NAMED } })).json<{ relayOrder: { id: string } }>().relayOrder;
  return { u, plane, chain: plane.chain, mock: plane.mock, cardId: b.card.id, top, order };
}
const report = (t: App, auth: Record<string, string>, id: string, txHash: string) => t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${id}/submitted`, headers: auth, payload: { step: "deposit", txHash } });
async function opRow(id: string) {
  const [op] = await (db as NonNullable<typeof db>).db.select().from(cardOperations).where(eq(cardOperations.id, id));
  return op;
}
async function orderRow(id: string) {
  const [o] = await (db as NonNullable<typeof db>).db.select().from(relayOrders).where(eq(relayOrders.id, id));
  return o;
}

describe.skipIf(!up)("payer check in the payment flow (spec §9 before fill; SPEC_NOTES N-075)", () => {
  it("a transaction that does not pay the invoice is refused and nothing is recorded", async () => {
    const t = await cardApp({ db: db as NonNullable<typeof db> });
    const { u, chain, order, top } = await topupReady(t);
    chain.place(tronHash(1), { from: NAMED, amount: 1n });
    const r = await report(t, u.auth, order.id, tronHash(1));
    expect(r.statusCode).toBe(400);
    expect(r.body).toContain("amount");
    expect((await orderRow(order.id))?.status).toBe("quoted");
    expect((await opRow(top.id))?.status).toBe("awaiting_payment");
    await t.app.close();
  });

  it("izipay's paid and credited events wait while the payment is not final; once final and clear the top-up completes unflagged", async () => {
    const t = await cardApp({ db: db as NonNullable<typeof db> });
    const { u, chain, order, top } = await topupReady(t);
    chain.place(tronHash(2), { status: "pending" });
    const r = await report(t, u.auth, order.id, tronHash(2));
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json<{ relayOrder: { payerCheck: string } }>().relayOrder.payerCheck).toBe("pending");
    await t.cards?.tickNow(); // izipay's events arrive and are held
    expect((await opRow(top.id))?.status).toBe("awaiting_payment");
    chain.place(tronHash(2), { from: NAMED });
    t.clock.advance(21_000);
    await t.cards?.tickNow();
    const done = await opRow(top.id);
    expect(done?.status).toBe("completed");
    expect(done?.flag).toBeNull();
    const o = await orderRow(order.id);
    expect(o?.payerStatus).toBe("verified");
    expect(o?.payerAddress).toBe(NAMED);
    await t.app.close();
  });

  it("the real payer read on chain is listed although the named sender is clear: refused, flagged, review, card frozen", async () => {
    const t = await cardApp({ db: db as NonNullable<typeof db> });
    const { u, chain, order, top, mock, cardId } = await topupReady(t);
    t.screen.add(BAD);
    chain.place(tronHash(3), { from: BAD });
    expect((await report(t, u.auth, order.id, tronHash(3))).statusCode).toBe(403);
    const op = await opRow(top.id);
    expect(op?.status).toBe("review");
    expect(op?.flag).toBe("screening: OFAC SDN");
    const o = await orderRow(order.id);
    expect(o?.payerStatus).toBe("flagged");
    expect(o?.payerAddress).toBe(BAD);
    const view = await t.app.inject({ method: "GET", url: `/v1/app/card-operations/${top.id}`, headers: u.auth });
    expect(view.json<{ operation: { flagged: boolean } }>().operation.flagged).toBe(true);
    const [card] = await (db as NonNullable<typeof db>).db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    mock.spend(card?.providerCardId ?? "", 1, "after hit");
    expect(mock.sent.some((x) => x.includes("card_frozen"))).toBe(true);
    expect(t.alerts.names()).toContain("event:screening-hit");
    await t.app.close();
  });

  it("a payer found listed only once final: flagged and in review; izipay credits anyway: completed but still flagged, red alarm (N-076)", async () => {
    const t = await cardApp({ db: db as NonNullable<typeof db> });
    const { u, chain, order, top } = await topupReady(t);
    chain.place(tronHash(4), { status: "pending" });
    expect((await report(t, u.auth, order.id, tronHash(4))).statusCode).toBe(200);
    await t.cards?.tickNow(); // izipay's paid and credited events arrive and are held
    expect((await opRow(top.id))?.status).toBe("awaiting_payment");
    t.screen.add(BAD);
    chain.place(tronHash(4), { from: BAD });
    t.clock.advance(21_000);
    await t.cards?.tickNow();
    expect((await orderRow(order.id))?.payerStatus).toBe("flagged");
    expect(t.alerts.names()).toContain("event:screening-hit");
    // the held events then apply: izipay credited the top-up regardless (the spec status rule allows review -> completed)
    const op = await opRow(top.id);
    expect(op?.status).toBe("completed");
    expect(op?.flag).toBe("screening: OFAC SDN");
    expect(t.alerts.posts.some((p) => p.name === "topup-flagged-credited" && p.text.includes("credited by the card provider anyway"))).toBe(true);
    const view = await t.app.inject({ method: "GET", url: `/v1/app/card-operations/${top.id}`, headers: u.auth });
    expect(view.json<{ operation: { status: string; flagged: boolean } }>().operation).toMatchObject({ status: "completed", flagged: true });
    await t.app.close();
  });

  it("a payment that never becomes final: after the processing grace the held events apply as flagged (not proven in time)", async () => {
    const t = await cardApp({ db: db as NonNullable<typeof db>, timers: { processingGraceMs: 5000 } });
    const { u, chain, order, top } = await topupReady(t);
    chain.place(tronHash(5), { status: "pending" });
    expect((await report(t, u.auth, order.id, tronHash(5))).statusCode).toBe(200);
    await t.cards?.tickNow();
    expect((await opRow(top.id))?.status).toBe("awaiting_payment");
    t.clock.advance(6000);
    await t.cards?.tickNow();
    const op = await opRow(top.id);
    expect(op?.flag).toBe("payer not proven in time");
    expect(op?.status).toBe("completed"); // izipay did credit it; the flag says the payer was never proven
    expect(t.alerts.names()).toContain("event:topup-flagged-credited");
    await t.app.close();
  });

  it("a payment that later fails on chain (reorg or revert): flagged, review, red alert", async () => {
    const t = await cardApp({ db: db as NonNullable<typeof db> });
    const { u, chain, order, top, mock } = await topupReady(t);
    mock.mute();
    chain.place(tronHash(6), { status: "pending" });
    expect((await report(t, u.auth, order.id, tronHash(6))).statusCode).toBe(200);
    chain.place(tronHash(6), { status: "mismatch", reason: "the transaction failed on chain" });
    t.clock.advance(21_000);
    await t.cards?.tickNow();
    const op = await opRow(top.id);
    expect(op?.status).toBe("review");
    expect(op?.flag).toBe("payer check: the transaction failed on chain");
    expect((await orderRow(order.id))?.payerStatus).toBe("failed");
    expect(t.alerts.names()).toContain("event:payer-check-failed");
    await t.app.close();
  });

  it("proof required (live): a payment izipay reports with no proven payer is flagged, and a paid event goes to review", async () => {
    const t = await cardApp({ db: db as NonNullable<typeof db> });
    const { top, mock } = await topupReady(t);
    (t.cards?.service as unknown as { d: { requirePayerProof: boolean } }).d.requirePayerProof = true;
    expect(mock.receiveFunds(top.invoice.depositAddress, 1000)).toBe(true); // paid outside our flow, never reported
    await t.cards?.tickNow();
    await t.cards?.tickNow();
    const op = await opRow(top.id);
    expect(op?.flag).toBe("payer not proven");
    expect(op?.status).toBe("completed");
    expect(t.alerts.names()).toContain("event:topup-review");
    expect(t.alerts.names()).toContain("event:topup-flagged-credited");
    await t.app.close();
  });

  it("the stand-in chain only exists in test modes, and sees the named sender unless a test places another", async () => {
    const s = new SimulatedChain();
    expect(await s.check("trc20", tronHash(9), { token: "T", to: DEPOSIT, amount: 1n, claimedSender: NAMED })).toEqual({ status: "confirmed", sender: NAMED, signer: NAMED });
    s.place(tronHash(9), { from: BAD, to: tron("55") });
    expect((await s.check("trc20", tronHash(9), { token: "T", to: DEPOSIT, amount: 1n })).status).toBe("mismatch");
  });
});

describe.skipIf(!up)("one transaction, one payment; freeze on a flagged credit (audit fixes)", () => {
  it("a transaction already reported for one direct payment is refused for another", async () => {
    const t = await cardApp({ db: db as NonNullable<typeof db> });
    const first = await topupReady(t);
    expect((await report(t, first.u.auth, first.order.id, tronHash(21))).statusCode).toBe(200);
    const second = await topupReady(t);
    const r = await report(t, second.u.auth, second.order.id, `0x${tronHash(21).toUpperCase()}`);
    expect(r.statusCode).toBe(409);
    expect(r.body).toContain("already reported");
    await t.app.close();
  });

  it("a flagged top-up the provider credits anyway gets its card frozen in the same pass", async () => {
    const t = await cardApp({ db: db as NonNullable<typeof db> });
    const { top, mock, cardId } = await topupReady(t);
    (t.cards?.service as unknown as { d: { requirePayerProof: boolean } }).d.requirePayerProof = true;
    expect(mock.receiveFunds(top.invoice.depositAddress, 1000)).toBe(true);
    await t.cards?.tickNow();
    await t.cards?.tickNow();
    expect((await opRow(top.id))?.flag).toBe("payer not proven");
    const [card] = await (db as NonNullable<typeof db>).db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    mock.spend(card?.providerCardId ?? "", 1, "after flagged credit");
    expect(mock.sent.some((x) => x.includes("card_frozen"))).toBe(true);
    await t.app.close();
  });
});

describe.skipIf(!up)("flagged top-up credited anyway, Relay route (SPEC_NOTES N-076)", () => {
  it("a Relay reload whose sender is listed at delivery: flagged and in review; izipay credits it: completed, flagged, red alarm", async () => {
    const t = await cardApp({ db: db as NonNullable<typeof db> });
    const plane = t.cards;
    if (!plane?.mock || !plane.stub) throw new Error("no plane");
    const u = await t.user();
    const r = await t.app.inject({ method: "POST", url: "/v1/app/cards", headers: u.auth, payload: ISSUE });
    const b = r.json<{ card: { id: string }; operation: { id: string } }>();
    const issuance = await opRow(b.operation.id);
    plane.mock.payInvoice(issuance?.providerPaymentId ?? "");
    await plane.tickNow();
    const top = (await t.app.inject({ method: "POST", url: `/v1/app/cards/${b.card.id}/topups`, headers: u.auth, payload: { amountUsdCents: 1000, payNetwork: "bsc" } })).json<{ operation: { id: string } }>().operation;
    const sender = `0x${"7".repeat(40)}`;
    const order = (await t.app.inject({ method: "POST", url: `/v1/app/card-operations/${top.id}/relay-quote`, headers: u.auth, payload: { sender, originChainId: 42161, currency: "USDC" } })).json<{ relayOrder: { id: string } }>().relayOrder;
    await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step: "approve", txHash: `0x${"1".repeat(64)}` } });
    expect((await t.app.inject({ method: "POST", url: `/v1/app/relay-orders/${order.id}/submitted`, headers: u.auth, payload: { step: "deposit", txHash: `0x${"2".repeat(64)}` } })).statusCode).toBe(200);
    t.screen.add(sender); // listed after the payment report, before delivery
    t.clock.advance(60_000);
    await plane.tickNow();
    let op = await opRow(top.id);
    expect(op?.flag).toBe("screening: OFAC SDN");
    expect(t.alerts.names()).toContain("event:screening-hit");
    await plane.tickNow();
    await plane.tickNow();
    op = await opRow(top.id);
    expect(op?.status).toBe("completed");
    expect(op?.flag).toBe("screening: OFAC SDN");
    expect(t.alerts.posts.filter((p) => p.name === "topup-flagged-credited")).toHaveLength(1);
    await t.app.close();
  });
});
