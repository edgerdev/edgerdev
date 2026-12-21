/**
 * Full testnet end to end (Build 4). Starts the real backend on port 3011 in test mode (HL testnet, Aster testnet,
 * izipay mock, Relay stub) with the local Postgres and Redis (DB 11), then drives it over HTTP and WebSocket the way
 * the frontend would. The mock card provider and the Relay stub play the outside parties (paying an invoice, sending
 * the Apple Pay code). Nothing touches mainnet; no money moves; wallets are made in memory and thrown away.
 *
 *   npx tsx scripts/e2e-testnet.ts [--out file.json]
 *
 * Alerts are recorded, not posted (the Telegram path was proven with the one test alert in Build 3).
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Wallet } from "ethers";
import { Redis } from "ioredis";
import { formatAlert, type AlertInfo, type AlertSink, type Level } from "../src/alerts/alerts.js";
import { cardOperations, cardProgramState, cards as cardsTable, openDb } from "../src/card/db.js";
import { HL_BASE } from "../src/routes/hl.js";
import { loadConfig, REDIS_KEY_PREFIX } from "../src/config.js";
import { start } from "../src/index.js";
import { client, recorder } from "./lib/client.js";
import { signL1 } from "./lib/hl-sign.js";
import { eq } from "drizzle-orm";

const out = process.argv.includes("--out") ? (process.argv[process.argv.indexOf("--out") + 1] ?? "") : "";
const BASE = "http://127.0.0.1:3011";
const PE_IP = "200.48.225.130"; // Peru (on the card country list here)
const US_IP = "8.8.8.8"; // United States (not on the list)
const TRON_SENDER = "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ";
const tronHash = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");

// ---- alerts: recorded with the exact text that would be posted ----
const alerts: { name: string; level: Level; text: string }[] = [];
const sink: AlertSink = {
  event: (name: string, info: AlertInfo, level: Level = "yellow") => alerts.push({ name, level, text: formatAlert("alert", name, info, level) }),
  open: (name: string, info: AlertInfo, level: Level = "red") => alerts.push({ name, level, text: formatAlert("alert", name, info, level) }),
  clear: () => undefined,
};

const config = loadConfig({
  ...process.env,
  NODE_ENV: "development",
  NETWORK_MODE: "test",
  CONFIRM_MAINNET: "",
  PORT: "3011",
  CARDS_ENABLED: "true",
  CARD_COUNTRIES: "PE,MX",
  TRUST_PROXY: "127.0.0.1,::1",
  ALLOWED_ORIGINS: "",
  // provider B is a mock until named (SPEC_NOTES N-051): a fresh value for this run only
  PROVIDER_B_WEBHOOK_SECRET: randomBytes(32).toString("hex"),
});
if (!config.databaseUrl || !config.cardDataEncKey || !config.sessionJwtSecret) throw new Error("backend/.env needs DATABASE_URL, CARD_DATA_ENC_KEY and SESSION_JWT_SECRET for the card plane");

const running = await start(config, { alerts: sink, logger: false });
const r = recorder();
const c = client(BASE);
const pe = client(BASE, { "x-forwarded-for": PE_IP });
const us = client(BASE, { "x-forwarded-for": US_IP });
const db = openDb(config.databaseUrl);
const redis = new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
const cardsPlane = running.cards;

try {
  await r.check("health", async () => {
    const h = await c.get("/health");
    return { ok: h.status === 200, detail: h.text };
  });

  // ---- sign-in and fresh-auth ----
  const wallet = Wallet.createRandom();
  const token = await pe.signIn(wallet, 421614);
  await r.check("sign-in (SIWE, throwaway wallet, Arbitrum Sepolia chain id)", async () => {
    const s = await c.get("/api/auth/session", token);
    return { ok: s.status === 200, detail: `session ${String(s.status)} for ${wallet.address.slice(0, 10)}...` };
  });
  await r.check("fresh-auth (EIP-712 challenge) opens the guarded canary", async () => {
    const before = await c.call("POST", "/api/auth/canary/reveal", { token });
    const fresh = await c.freshAuth(wallet, token);
    const after = await c.call("POST", "/api/auth/canary/reveal", { token });
    return { ok: before.status === 401 && fresh === 200 && after.status === 200, detail: `before ${String(before.status)}, fresh ${String(fresh)}, after ${String(after.status)}` };
  });

  // ---- Hyperliquid testnet ----
  let btcIndex = -1;
  await r.check("HL testnet info through /api/hl (test mode points it at the testnet)", async () => {
    const m = await c.call("POST", "/api/hl/info", { body: { type: "meta" } });
    const universe = m.json<{ universe: { name: string }[] }>().universe;
    btcIndex = universe.findIndex((u) => u.name === "BTC");
    const mids = await c.call("POST", "/api/hl-testnet/info", { body: { type: "allMids" } });
    return { ok: m.status === 200 && btcIndex >= 0 && mids.status === 200, detail: `${String(universe.length)} assets, BTC index ${String(btcIndex)}, ${String(Object.keys(mids.json()).length)} mids (${HL_BASE.testnet})` };
  });
  await r.check("HL testnet order signed by a throwaway wallet reaches HL and is checked there", async () => {
    // a far-below-market limit buy; the wallet has no testnet balance (the faucet only serves wallets that already put money in on mainnet), so HL
    // refuses it by the address it recovered from the signature: that proves the signing and the passthrough
    const order = { type: "order", orders: [{ a: btcIndex, b: true, p: "1000", s: "0.001", r: false, t: { limit: { tif: "Gtc" } } }], grouping: "na" };
    const body = await signL1(wallet, order, Date.now(), false);
    const x = await c.call("POST", "/api/hl/exchange", { body });
    const j = x.json<{ status?: string; response?: unknown }>();
    const said = typeof j.response === "string" ? j.response : JSON.stringify(j.response);
    const recovered = /0x[0-9a-fA-F]{40}/.exec(said)?.[0]?.toLowerCase();
    return { ok: x.status === 200 && j.status === "err" && recovered === wallet.address.toLowerCase(), detail: `HL said: ${said.replace(/0x[0-9a-fA-F]{40}/, "<our wallet>")} (recovered signer matches: ${String(recovered === wallet.address.toLowerCase())})` };
  });

  // ---- Aster testnet, news, live streams ----
  await r.check("Aster testnet market data", async () => {
    const t = await c.get("/api/aster-fapi/fapi/v3/ticker/price?symbol=BTCUSDT");
    const ex = await c.get("/api/aster-fapi/fapi/v3/exchangeInfo");
    return { ok: t.status === 200 && ex.status === 200, detail: `ticker ${t.text.slice(0, 70)}, exchangeInfo ${String(ex.status)}` };
  });
  await r.check("news (8 feeds aggregated)", async () => {
    const n = await c.get("/api/news");
    const b = n.json<{ items: unknown[]; failed: string[] }>();
    return { ok: n.status === 200 && b.items.length > 0, detail: `${String(b.items.length)} items, failed feeds: [${b.failed.join(",")}]` };
  });
  await r.check("live stream /ws (HL testnet allMids)", () => c.ws("/ws", [{ method: "subscribe", subscription: { type: "allMids" } }], (m) => m.channel === "allMids"));
  await r.check("live stream /aster-stream (Aster testnet mark price)", () => c.ws("/aster-stream?streams=btcusdt@markPrice", [], (m) => typeof m.stream === "string"));

  // ---- card plane, test mode ----
  if (!cardsPlane?.mock) throw new Error("card plane did not start");
  const mock = cardsPlane.mock;
  await db.db.update(cardProgramState).set({ activeProvider: "a", reason: "e2e start" }).where(eq(cardProgramState.id, 1));
  const ISSUE = { product: "mastercard", finish: "black", email: "e2e@edger-test.invalid", cardholderName: "Test Holder" };

  await r.check("geofence: card order from a US address is refused", async () => {
    const x = await us.call("POST", "/v1/app/cards", { token, body: ISSUE });
    return { ok: x.status === 403, detail: `${String(x.status)} ${x.text.slice(0, 80)}` };
  });

  let cardId = "";
  await r.check("issue a card (from Peru): invoice, payment, provider webhooks, reconcile, issued", async () => {
    const x = await pe.call("POST", "/v1/app/cards", { token, body: ISSUE });
    if (x.status !== 201) return { ok: false, detail: `${String(x.status)} ${x.text.slice(0, 120)}` };
    const b = x.json<{ card: { id: string }; operation: { id: string } }>();
    cardId = b.card.id;
    const [row] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    const pay = (await c.get(`/v1/app/card-operations/${b.operation.id}`, token)).json<{ operation: { status: string } }>();
    // the provider's side: the user pays the invoice; card.paid and card.issued webhooks go through our inbox
    const [opRow] = await db.db.select({ p: cardOperations.providerPaymentId }).from(cardOperations).where(eq(cardOperations.id, b.operation.id));
    const payment = opRow?.p ?? "";
    mock.payInvoice(payment);
    await cardsPlane.tickNow();
    const op = (await c.get(`/v1/app/card-operations/${b.operation.id}`, token)).json<{ operation: { status: string } }>();
    const list = (await c.get("/v1/app/cards", token)).json<{ cards: { status: string; last4: string }[] }>();
    return { ok: op.operation.status === "completed" && list.cards[0]?.status === "issued" && row?.providerScope === "izipay:mock:primary", detail: `operation ${pay.operation.status} -> ${op.operation.status}, card ${list.cards[0]?.status ?? "?"} ending ${list.cards[0]?.last4 ?? "?"}` };
  });

  await r.check("top-up $25 paid straight to izipay (USDT on TRON, no Relay): one transfer, credited net of izipay's fee", async () => {
    const t = await c.call("POST", `/v1/app/cards/${cardId}/topups`, { token, body: { amountUsdCents: 2500 } });
    if (t.status !== 201) return { ok: false, detail: `${String(t.status)} ${t.text.slice(0, 120)}` };
    const opId = t.json<{ operation: { id: string } }>().operation.id;
    const q = await c.call("POST", `/v1/app/card-operations/${opId}/relay-quote`, { token, body: { sender: TRON_SENDER } });
    if (q.status !== 201) return { ok: false, detail: `quote ${String(q.status)} ${q.text.slice(0, 120)}` };
    const order = q.json<{ relayOrder: { id: string; route: string; steps: { id: string }[] } }>().relayOrder;
    const s = await c.call("POST", `/v1/app/relay-orders/${order.id}/submitted`, { token, body: { step: "deposit", txHash: tronHash() } });
    if (s.status !== 200) return { ok: false, detail: `deposit ${String(s.status)} ${s.text.slice(0, 120)}` };
    for (let i = 0; i < 3; i++) await cardsPlane.tickNow();
    const done = (await c.get(`/v1/app/card-operations/${opId}`, token)).json<{ operation: { status: string }; relayOrder: { status: string } }>();
    const [row] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    // $25.00 minus 3% ($0.75) minus the TRC-20 network fee ($3.00) = $21.25 on the card (mock fees)
    return { ok: order.route === "direct" && order.steps.length === 1 && done.operation.status === "completed" && done.relayOrder.status === "delivered" && row?.balanceUsdCents === 2125, detail: `route ${order.route}, ${String(order.steps.length)} step, operation ${done.operation.status}, balance ${String(row?.balanceUsdCents ?? 0)} cents` };
  });

  await r.check("top-up $10 on BSC paid with USDC from Arbitrum: the stand-in Relay converts into USDT at izipay's address", async () => {
    const t = await c.call("POST", `/v1/app/cards/${cardId}/topups`, { token, body: { amountUsdCents: 1000, payNetwork: "bsc" } });
    if (t.status !== 201) return { ok: false, detail: `${String(t.status)} ${t.text.slice(0, 120)}` };
    const opId = t.json<{ operation: { id: string } }>().operation.id;
    const sender = wallet.address;
    const q = await c.call("POST", `/v1/app/card-operations/${opId}/relay-quote`, { token, body: { sender, originChainId: 42161, currency: "USDC" } });
    if (q.status !== 201) return { ok: false, detail: `quote ${String(q.status)} ${q.text.slice(0, 120)}` };
    const order = q.json<{ relayOrder: { id: string; route: string } }>().relayOrder;
    for (const step of ["approve", "deposit"]) {
      const s = await c.call("POST", `/v1/app/relay-orders/${order.id}/submitted`, { token, body: { step, txHash: `0x${tronHash()}` } });
      if (s.status !== 200) return { ok: false, detail: `${step} ${String(s.status)} ${s.text.slice(0, 120)}` };
    }
    for (let i = 0; i < 3; i++) await cardsPlane.tickNow();
    const done = (await c.get(`/v1/app/card-operations/${opId}`, token)).json<{ operation: { status: string }; relayOrder: { status: string } }>();
    const txns = (await c.get(`/v1/app/cards/${cardId}/transactions`, token)).json<{ transactions: { direction: string; amountCents: number }[] }>();
    const [row] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    // + $10.00 minus 3% ($0.30) minus the BSC network fee ($0.50) = $9.20
    return { ok: order.route === "relay" && done.operation.status === "completed" && done.relayOrder.status === "delivered" && row?.balanceUsdCents === 3045 && txns.transactions.filter((x) => x.direction === "credit").length === 2, detail: `route ${order.route}, operation ${done.operation.status}, relay ${done.relayOrder.status}, balance ${String(row?.balanceUsdCents ?? 0)} cents, 2 credits in history` };
  });

  await r.check("webhook inbox over HTTP: a bad signature is refused, a valid one accepted, a replay is a no-op", async () => {
    const raw = JSON.stringify({ id: `e2e_evt_${tronHash().slice(0, 12)}`, type: "card.transaction", created_at: new Date().toISOString(), data: { card_id: "unknown_card", transaction_id: `e2e_txn_${tronHash().slice(0, 8)}`, amount: 1, is_credit: false, currency: "USD", merchant: "E2E", status: "success", occurred_at: new Date().toISOString() } });
    const bad = await c.call("POST", "/v1/webhooks/izipay", { raw, headers: { "content-type": "application/json", "x-izipay-signature": "0".repeat(64) } });
    const sig = mock.sign(raw);
    const good = await c.call("POST", "/v1/webhooks/izipay", { raw, headers: { "content-type": "application/json", "x-izipay-signature": sig } });
    const again = await c.call("POST", "/v1/webhooks/izipay", { raw, headers: { "content-type": "application/json", "x-izipay-signature": sig } });
    return { ok: bad.status === 401 && good.status === 200 && again.status === 200, detail: `bad ${String(bad.status)}, valid ${String(good.status)}, replay ${String(again.status)}` };
  });

  await r.check("reveal: refused without fresh-auth, then live from the provider with no-store", async () => {
    const t2 = await pe.signIn(wallet, 421614); // a new session has no fresh-auth yet
    const before = await c.call("POST", `/v1/app/cards/${cardId}/reveal`, { token: t2 });
    await c.freshAuth(wallet, t2);
    const x = await c.call("POST", `/v1/app/cards/${cardId}/reveal`, { token: t2 });
    const b = x.status === 200 ? x.json<{ number: string; cvv: string }>() : null;
    return { ok: before.status === 401 && x.status === 200 && /^\d{16}$/.test(b?.number ?? "") && x.headers.get("cache-control") === "no-store" && x.headers.get("pragma") === "no-cache", detail: `without fresh-auth ${String(before.status)}, with ${String(x.status)}, cache-control ${x.headers.get("cache-control") ?? "-"} (numbers not printed)` };
  });

  await r.check("Apple Pay: 10-minute window, code arrives by webhook, read from Redis", async () => {
    const arm = await c.call("POST", `/v1/app/cards/${cardId}/apple-pay`, { token });
    const waiting = (await c.get(`/v1/app/cards/${cardId}/apple-pay`, token)).json<{ status: string; expiresInSec?: number }>();
    // the user adds the card to the phone wallet: izipay sends the code by webhook, delivered on the next tick
    const [row] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    mock.addToWallet(row?.providerCardId ?? "");
    await cardsPlane.tickNow();
    const got = (await c.get(`/v1/app/cards/${cardId}/apple-pay`, token)).json<{ status: string; code?: string }>();
    return { ok: arm.status === 200 && waiting.status === "waiting" && got.status === "delivered" && /^\d{6}$/.test(got.code ?? ""), detail: `arm ${String(arm.status)}, ${waiting.status} (${String(waiting.expiresInSec ?? 0)} s), then ${got.status} (code not printed)` };
  });

  await r.check("freeze (one tap) and unfreeze (fresh-auth): purchases are declined while frozen", async () => {
    const [row] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    const pid = row?.providerCardId ?? "";
    const f = await c.call("POST", `/v1/app/cards/${cardId}/freeze`, { token });
    mock.spend(pid, 100, "E2E frozen shop");
    await cardsPlane.tickNow();
    const t3 = await pe.signIn(wallet, 421614); // new session: no fresh-auth yet
    const refused = await c.call("POST", `/v1/app/cards/${cardId}/unfreeze`, { token: t3 });
    await c.freshAuth(wallet, t3);
    const u = await c.call("POST", `/v1/app/cards/${cardId}/unfreeze`, { token: t3 });
    mock.spend(pid, 100, "E2E open shop");
    await cardsPlane.tickNow();
    const txns = (await c.get(`/v1/app/cards/${cardId}/transactions`, token)).json<{ transactions: { merchant: string | null; status: string }[] }>();
    const frozen = txns.transactions.find((x) => x.merchant === "E2E frozen shop")?.status;
    const open = txns.transactions.find((x) => x.merchant === "E2E open shop")?.status;
    return { ok: f.status === 200 && refused.status === 401 && u.status === 200 && frozen === "failed" && open === "success", detail: `freeze ${String(f.status)}; purchase while frozen ${frozen ?? "none"}; unfreeze without fresh-auth ${String(refused.status)}, with ${String(u.status)}; purchase after ${open ?? "none"}` };
  });

  await r.check("screening: a reload from an OFAC-listed address is blocked and raises a risk alarm", async () => {
    await redis.connect().catch(() => undefined);
    const stored = await redis.get(`${REDIS_KEY_PREFIX}screening:list:ofac-sdn`);
    const listed = (JSON.parse(stored ?? '{"addresses":[]}') as { addresses: string[] }).addresses.find((a) => /^0x[0-9a-f]{40}$/.test(a));
    if (!listed) return { ok: false, detail: "OFAC list not loaded in Redis yet" };
    // a second throwaway wallet (the first one has used its 3 operations for today): its card order is paid from
    // a listed address, which the quote refuses
    const w2 = Wallet.createRandom();
    const tk2 = await pe.signIn(w2, 421614);
    const t = await pe.call("POST", "/v1/app/cards", { token: tk2, body: ISSUE });
    if (t.status !== 201) return { ok: false, detail: `card order ${String(t.status)} ${t.text.slice(0, 120)}` };
    const opId = t.json<{ operation: { id: string } }>().operation.id;
    const q = await c.call("POST", `/v1/app/card-operations/${opId}/relay-quote`, { token: tk2, body: { sender: listed, originChainId: 42161, currency: "USDT" } });
    const alarm = alerts.find((a) => a.name.startsWith("screening"));
    return { ok: q.status === 403 && alarm !== undefined, detail: `quote ${String(q.status)} ${q.text.slice(0, 60)}; alarm "${alarm?.name ?? "none"}"` };
  });

  await r.check("BIN switch: new cards go to provider B, the status page shows it, a red alarm fires, then back", async () => {
    await db.db.update(cardProgramState).set({ activeProvider: "b", reason: "e2e: BIN switch drill", changedAt: new Date() }).where(eq(cardProgramState.id, 1));
    await cardsPlane.tickNow();
    await new Promise((res) => setTimeout(res, 31_000)); // the status page caches for 30 s
    const st = (await c.get("/status.json")).json<{ card: { binStatus: string } }>();
    const w2 = Wallet.createRandom();
    const t2 = await pe.signIn(w2, 421614);
    const x = await pe.call("POST", "/v1/app/cards", { token: t2, body: ISSUE });
    const newId = x.status === 201 ? x.json<{ card: { id: string } }>().card.id : "";
    const [row] = newId ? await db.db.select().from(cardsTable).where(eq(cardsTable.id, newId)) : [];
    await db.db.update(cardProgramState).set({ activeProvider: "a", reason: "e2e: drill over", changedAt: new Date() }).where(eq(cardProgramState.id, 1));
    await cardsPlane.tickNow();
    const alarm = alerts.find((a) => a.name === "bin-switch" && a.level === "red");
    return { ok: st.card.binStatus.startsWith("switched") && (row?.providerScope ?? "").endsWith(":mock:b") && alarm !== undefined, detail: `status page: "${st.card.binStatus}"; new card scope ${row?.providerScope ?? "none"}; alarm ${alarm ? "red bin-switch" : "none"}; switched back to A` };
  });

  await r.check("status page: uptime, venues, network mode, card program", async () => {
    const page = await c.get("/status");
    const j = (await c.get("/status.json")).json<{ network: string; card: { enabled: boolean; mode: string }; tradingPlane: { venuesNow: Record<string, boolean> } }>();
    return { ok: page.status === 200 && j.network.startsWith("test mode") && j.card.enabled, detail: `network "${j.network}", card "${j.card.mode}", venues ${JSON.stringify(j.tradingPlane.venuesNow)}` };
  });

  await r.check("alert posts: project name, what happened, where, what to do; no secrets", () => {
    const texts = alerts.map((a) => a.text);
    const shaped = texts.every((t) => t.includes("Project: EDGER ONE") && t.includes("What happened:") && t.includes("Where:") && t.includes("What to do:"));
    const leaks = [config.sessionJwtSecret, config.cardDataEncKey, config.izipayWebhookSecret, config.telegramBotToken].filter(Boolean).some((s) => texts.some((t) => t.includes(s)));
    return Promise.resolve({ ok: texts.length > 0 && shaped && !leaks, detail: `${String(texts.length)} alarm(s): ${alerts.map((a) => a.name).join(", ")}` });
  });
} finally {
  await running.stop().catch(() => undefined);
  await db.close().catch(() => undefined);
  redis.disconnect();
}

const failed = r.failed();
process.stdout.write(`\n${String(r.passed())} of ${String(r.checks.length)} checks passed${failed.length ? `. FAILED: ${failed.map((f) => f.name).join(" | ")}` : ""}\n`);
if (out) writeFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), base: BASE, mode: "test (HL testnet, Aster testnet, izipay mock, Relay stub)", passed: r.passed(), total: r.checks.length, checks: r.checks, alerts }, null, 2)}\n`);
process.exit(failed.length ? 1 : 0);
