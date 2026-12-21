/**
 * Full izipay sandbox flow through our own API (Build 7, SPEC_NOTES N-081). Starts the real backend on port 3011
 * with izipay in sandbox mode (izipay's sandbox, the izpk_test_ key in backend/.env), Relay stub, local Postgres
 * and Redis DB 11, then drives it over HTTP like the frontend: sign in, pricing, issue, pay, top up, read, freeze,
 * unfreeze, a sandbox purchase, transactions, phone wallet, reveal, balance return. izipay's real signed webhooks
 * come in through the quick tunnel and move each operation along the state machine; nothing is pushed by hand.
 *
 *   npm run izipay:sandbox-flow -- https://<name>.trycloudflare.com [--out file.json]
 *
 * Needs: the tunnel running to port 3011 (docs/TESTNET.md), and a webhook registered for that address
 * (`npm run izipay:webhook -- register <address>`, which saves izipay's signing secret in backend/.env).
 * The card type is the backend's default, mastercard_online (izipay closed mastercard_applepay for new cards: 403
 * CARD_TYPE_UNAVAILABLE, SPEC_NOTES N-079); IZIPAY_CARD_TYPE changes it.
 *
 * Each step ends PASS, BLOCKED (izipay: the account or the sandbox does not offer it; izipay's code is shown) or
 * FAIL (our side). Never prints a key, a secret, a card number, a CVV, a code or a response body. Sandbox only:
 * test money, no real card.
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { and, eq, gte } from "drizzle-orm";
import { Wallet } from "ethers";
import { formatAlert, type AlertInfo, type AlertSink, type Level } from "../src/alerts/alerts.js";
import { cardOperations, cards as cardsTable, cardWebhookEvents, openDb } from "../src/card/db.js";
import { DEFAULT_CARD_TYPE, IZIPAY_BASE_URL, MASTERCARD_TYPES, PHONE_WALLET_CARD_TYPE, type IzipayCardType } from "../src/card/izipay-api.js";
import { IzipayClient } from "../src/card/izipay-client.js";
import { IZIPAY_WEBHOOK_PATH } from "../src/card/plane.js";
import { loadConfig } from "../src/config.js";
import { start } from "../src/index.js";
import { client } from "./lib/client.js";

const argv = process.argv.slice(2);
const out = argv.includes("--out") ? (argv[argv.indexOf("--out") + 1] ?? "") : "";
const tunnel = (argv.find((a) => a.startsWith("https://")) ?? "").replace(/\/+$/, "");
const BASE = "http://127.0.0.1:3011";
const PE_IP = "200.48.225.130"; // Peru (on this run's card country list)
const TRON_SENDER = "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ";
const tronHash = () => randomBytes(32).toString("hex");

function stop(msg: string): never {
  process.stderr.write(`STOP: ${msg}\n`);
  process.exit(2);
}
const key = (process.env.IZIPAY_API_KEY ?? "").trim();
if (!key.startsWith("izpk_test_")) stop("IZIPAY_API_KEY in backend/.env is not a sandbox key (izpk_test_).");
if (!/^https:\/\/[a-z0-9.-]+$/.test(tunnel)) stop("give the tunnel address, e.g. https://example-name.trycloudflare.com");
const typeEnv = (process.env.IZIPAY_CARD_TYPE ?? "").trim();
if (typeEnv && !(MASTERCARD_TYPES as readonly string[]).includes(typeEnv)) stop(`IZIPAY_CARD_TYPE must be one of ${MASTERCARD_TYPES.join(", ")}`);
const cardType: IzipayCardType = (typeEnv || DEFAULT_CARD_TYPE) as IzipayCardType;

// izipay itself, for the outside party's moves only (a purchase at a shop) and the webhook list
const apiSecret = (process.env.IZIPAY_API_SECRET ?? "").trim();
const izipay = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: key, ...(apiSecret ? { apiSecret } : {}), fetch: (u, i) => fetch(u, i), now: Date.now, timeoutMs: 20_000 });
const hooks = await izipay.listWebhooks();
if (!hooks.some((w) => w.active && w.url === `${tunnel}${IZIPAY_WEBHOOK_PATH}`)) stop(`no active izipay webhook for ${tunnel}${IZIPAY_WEBHOOK_PATH}: run npm run izipay:webhook -- register ${tunnel}`);

// ---- alerts: recorded, not posted ----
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
  IZIPAY_MODE: "sandbox",
  RELAY_MODE: "stub",
  IZIPAY_CARD_TYPE: cardType,
  CARD_COUNTRIES: "PE",
  TRUST_PROXY: "127.0.0.1,::1",
  ALLOWED_ORIGINS: "",
  PROVIDER_B_WEBHOOK_SECRET: "",
});
if (!config.databaseUrl || !config.cardDataEncKey || !config.sessionJwtSecret) stop("backend/.env needs DATABASE_URL, CARD_DATA_ENC_KEY and SESSION_JWT_SECRET");
if (!config.izipayWebhookSecret) stop("IZIPAY_WEBHOOK_SECRET is missing or shorter than 32 characters: register the webhook again");

type Outcome = "PASS" | "BLOCKED" | "FAIL";
const steps: { name: string; outcome: Outcome; detail: string; ms: number }[] = [];
class Blocked extends Error {}
async function step(name: string, run: () => Promise<string>): Promise<boolean> {
  const t = Date.now();
  let outcome: Outcome = "PASS";
  let detail: string;
  try {
    detail = await run();
  } catch (e) {
    outcome = e instanceof Blocked ? "BLOCKED" : "FAIL";
    detail = (e as Error).message.replace(/izp[ks]_\w+/g, "[key]");
  }
  steps.push({ name, outcome, detail, ms: Date.now() - t });
  process.stdout.write(`${outcome.padEnd(7)} ${name}: ${detail}\n`);
  return outcome === "PASS";
}
const fail = (msg: string): never => {
  throw new Error(msg);
};
/** Polls until `check` gives a value, up to `ms` (izipay's sandbox webhooks arrive within seconds). */
async function until<T>(check: () => Promise<T | null>, ms = 120_000): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v !== null) return v;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

const startedAt = new Date();
const running = await start(config, { alerts: sink, logger: false });
const db = openDb(config.databaseUrl);
const c = client(BASE);
const pe = client(BASE, { "x-forwarded-for": PE_IP });
const cardsPlane = running.cards;
const scope = cardsPlane?.scope ?? "";
process.stdout.write(`izipay sandbox flow through our API, card type ${cardType}, webhooks via ${tunnel}\n`);

type OpView = { operation: { id: string; status: string; flagged?: boolean }; relayOrder?: { id: string; status: string; route: string } | null };
const opStatus = async (token: string, id: string) => (await c.get(`/v1/app/card-operations/${id}`, token)).json<OpView>().operation.status;
/** Pays an operation the way the app does: direct USDT quote, then the reported transfer (the sandbox confirms it). */
async function pay(token: string, opId: string): Promise<string> {
  const q = await c.call("POST", `/v1/app/card-operations/${opId}/relay-quote`, { token, body: { sender: TRON_SENDER } });
  if (q.status !== 201 && q.status !== 200) fail(`quote ${String(q.status)} ${q.text.slice(0, 100)}`);
  const order = q.json<{ relayOrder: { id: string; route: string } }>().relayOrder;
  const s = await c.call("POST", `/v1/app/relay-orders/${order.id}/submitted`, { token, body: { step: "deposit", txHash: tronHash() } });
  if (s.status !== 200) fail(`payment report ${String(s.status)} ${s.text.slice(0, 100)}`);
  return order.route;
}

let cardId = "";
let providerCardId = "";
let token = "";
const wallet = Wallet.createRandom();
try {
  if (!cardsPlane || cardsPlane.mock) throw new Error("the card plane did not start in sandbox mode");

  await step("health and webhook through the tunnel", async () => {
    const local = await c.get("/health");
    const remote = await fetch(`${tunnel}/health`, { signal: AbortSignal.timeout(15_000) }).then((r) => r.status).catch(() => 0);
    if (local.status !== 200 || remote !== 200) fail(`health local ${String(local.status)}, through the tunnel ${String(remote)}`);
    return `local 200, tunnel 200, izipay webhook active for ${IZIPAY_WEBHOOK_PATH}`;
  });

  await step("a forged webhook through the tunnel is refused (HMAC)", async () => {
    const raw = JSON.stringify({ id: `evt_forged_${tronHash().slice(0, 10)}`, type: "card.transaction", created: Math.floor(Date.now() / 1000), data: { sandbox: true, card_id: "card_test_none" } });
    const r = await fetch(`${tunnel}${IZIPAY_WEBHOOK_PATH}`, { method: "POST", headers: { "content-type": "application/json", "x-izipay-signature": "0".repeat(64) }, body: raw, signal: AbortSignal.timeout(15_000) });
    if (r.status !== 401) fail(`answered ${String(r.status)}, expected 401`);
    return "401, not stored";
  });

  await step("add $20 of test USD to the sandbox balance (izipay POST /sandbox/fund; sandbox top-ups spend it)", async () => {
    const r = await izipay.sandboxPost("/sandbox/fund", { amount_usd: 20 });
    return `test balance now $${r.balance_usd ?? "?"}`;
  });

  await step("sign in (SIWE, throwaway wallet) and fresh-auth", async () => {
    token = await pe.signIn(wallet, 421614);
    const f = await c.freshAuth(wallet, token);
    if (f !== 200) fail(`fresh-auth ${String(f)}`);
    return "session and fresh-auth ok";
  });

  await step("pricing (GET /v1/app/cards/pricing, from izipay's GET /balance)", async () => {
    const p = await c.get("/v1/app/cards/pricing", token);
    if (p.status !== 200) fail(`${String(p.status)} ${p.text.slice(0, 100)}`);
    const j = p.json<{ products: { issueFeeUsdCents: number }[]; topupFee?: { commissionPct: string; networkFeeUsdCents: Record<string, number> } }>();
    return `card $${((j.products[0]?.issueFeeUsdCents ?? 0) / 100).toFixed(2)}, top-up ${j.topupFee?.commissionPct ?? "?"}% + network fee ${JSON.stringify(j.topupFee?.networkFeeUsdCents ?? {})} (cents)`;
  });

  const issued = await step(`issue a card (${cardType}), paid in USDT TRC-20; card.issued webhook completes it`, async () => {
    const x = await pe.call("POST", "/v1/app/cards", { token, body: { product: "mastercard", finish: "black", email: `flow-${randomBytes(3).toString("hex")}@example.com`, cardholderName: "Sandbox Flow" } });
    if (x.status !== 201) fail(`card order ${String(x.status)} ${x.text.slice(0, 120)}`);
    const b = x.json<{ card: { id: string }; operation: { id: string } }>();
    cardId = b.card.id;
    const first = await until(async () => {
      const s = await opStatus(token, b.operation.id);
      return s === "awaiting_payment" || s === "failed" ? s : null;
    }, 60_000);
    if (first !== "awaiting_payment") {
      const [row] = await db.db.select({ status: cardOperations.status }).from(cardOperations).where(eq(cardOperations.id, b.operation.id));
      // izipay refused the card type: blocked on izipay, not our side
      if (row?.status === "failed" && alerts.some((a) => a.text.includes("CARD_TYPE_UNAVAILABLE"))) throw new Blocked("izipay 403 CARD_TYPE_UNAVAILABLE");
      fail(`operation ${first ?? "stuck"} before payment`);
    }
    const route = await pay(token, b.operation.id);
    const done = await until(async () => ((await opStatus(token, b.operation.id)) === "completed" ? true : null));
    if (!done) fail(`operation ${await opStatus(token, b.operation.id)} after 2 minutes`);
    const [card] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
    providerCardId = card?.providerCardId ?? "";
    const list = (await c.get("/v1/app/cards", token)).json<{ cards: { status: string; last4: string | null }[] }>();
    return `${route} payment confirmed by izipay's sandbox; operation completed; card ${list.cards[0]?.status ?? "?"} ending ${list.cards[0]?.last4 ?? "?"}`;
  });

  if (issued) {
    await step("top up $5 (USDT TRC-20); topup webhooks complete it", async () => {
      const t = await c.call("POST", `/v1/app/cards/${cardId}/topups`, { token, body: { amountUsdCents: 500 } });
      if (t.status !== 201) fail(`top-up ${String(t.status)} ${t.text.slice(0, 120)}`);
      const opId = t.json<{ operation: { id: string } }>().operation.id;
      const first = await until(async () => {
        const st = await opStatus(token, opId);
        return ["awaiting_payment", "processing", "completed"].includes(st) ? st : null;
      }, 60_000);
      if (!first) fail(`top-up ${await opStatus(token, opId)} before payment`);
      // izipay's sandbox takes every top-up from the test balance at once (no USDT invoice, SPEC_NOTES N-081)
      const how = first === "awaiting_payment" ? (await pay(token, opId), "paid through our quote and report") : "izipay's sandbox took it from the test balance (no USDT invoice for top-ups)";
      const done = await until(async () => ((await opStatus(token, opId)) === "completed" ? true : null));
      if (!done) fail(`top-up ${await opStatus(token, opId)} after 2 minutes (${how})`);
      return `${how}; topup.completed webhook completed the operation`;
    });

    await step("read the card (GET /v1/app/cards, balance refreshed from izipay)", async () => {
      await cardsPlane.tickNow(); // the balance refresh runs in the reconcile pass
      const list = (await c.get("/v1/app/cards", token)).json<{ cards: { id: string; status: string; balanceUsdCents: number; frozen: boolean }[] }>();
      const me = list.cards.find((x) => x.id === cardId);
      if (!me) return fail("card not listed");
      return `status ${me.status}, balance $${(me.balanceUsdCents / 100).toFixed(2)}, frozen ${String(me.frozen)}`;
    });

    await step("freeze (one tap) and unfreeze (fresh-auth)", async () => {
      const f = await c.call("POST", `/v1/app/cards/${cardId}/freeze`, { token });
      const u = await c.call("POST", `/v1/app/cards/${cardId}/unfreeze`, { token });
      if (f.status !== 200 || u.status !== 200) fail(`freeze ${String(f.status)}, unfreeze ${String(u.status)}`);
      return "freeze 200, unfreeze 200 (izipay's sandbox accepts both and leaves the card unchanged)";
    });

    await step("a $1 sandbox purchase; card.transaction webhook; GET /v1/app/cards/:id/transactions", async () => {
      const r = await izipay.sandboxPost("/sandbox/transaction", { card_id: providerCardId, amount: 1, merchant: "Sandbox flow" });
      const seen = await until(async () => {
        const list = (await c.get(`/v1/app/cards/${cardId}/transactions`, token)).json<{ transactions: { direction: string; amountCents: number; status: string }[] }>();
        const t = list.transactions.find((x) => x.direction === "debit" && x.amountCents === 100);
        return t ? `${String(list.transactions.length)} transaction(s), the purchase ${t.status}` : null;
      }, 90_000);
      return seen ?? fail(`purchase ${r.status ?? "?"} at izipay, but no card.transaction reached our history`);
    });

    await step("Apple Pay arm (POST /v1/app/cards/:id/apple-pay)", async () => {
      const a = await c.call("POST", `/v1/app/cards/${cardId}/apple-pay`, { token });
      if (cardType !== PHONE_WALLET_CARD_TYPE) {
        if (a.status !== 409 || a.json().code !== "PHONE_WALLET_NOT_AVAILABLE") fail(`answered ${String(a.status)}, expected 409 PHONE_WALLET_NOT_AVAILABLE for a card that is not the Apple Pay type`);
        throw new Blocked(`needs card type mastercard_applepay, which izipay closed (403 CARD_TYPE_UNAVAILABLE); our route answers 409 "not available yet" for this ${cardType} card`);
      }
      if (a.status === 200) return "armed for 10 minutes";
      throw new Blocked(`izipay's sandbox has no Apple Pay (403 SANDBOX_NOT_AVAILABLE); our route answered ${String(a.status)}`);
    });

    await step("reveal (POST /v1/app/cards/:id/reveal): live read, no-store, never stored", async () => {
      const x = await c.call("POST", `/v1/app/cards/${cardId}/reveal`, { token });
      const b = x.status === 200 ? x.json<{ number?: string; cvv?: string }>() : null;
      const ok = x.status === 200 && /^\d{15,19}$/.test(b?.number ?? "") && /^\d{3,4}$/.test(b?.cvv ?? "") && x.headers.get("cache-control") === "no-store";
      const [row] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, cardId));
      const stored = JSON.stringify(row ?? {}).includes(b?.number ?? "\u0000");
      if (!ok || stored) fail(`status ${String(x.status)}, cache-control ${x.headers.get("cache-control") ?? "-"}, in our database ${String(stored)}`);
      return "200, number and CVV came live from izipay (not printed), cache-control no-store, not in our database";
    });

    await step("return balance (operator command), card.returned webhook, card frozen", async () => {
      const r = await cardsPlane.service.returnBalance(cardId, `flow-return-${randomBytes(4).toString("hex")}`);
      const seen = await until(async () => {
        const list = (await c.get(`/v1/app/cards/${cardId}/transactions`, token)).json<{ transactions: { merchant: string | null; amountCents: number }[] }>();
        const t = list.transactions.find((x) => x.merchant === "Balance returned");
        return t ? `$${(t.amountCents / 100).toFixed(2)} back in our izipay balance` : null;
      }, 90_000);
      const [row] = await db.db.select({ frozen: cardsTable.frozen }).from(cardsTable).where(eq(cardsTable.id, cardId));
      if (!seen) fail(`izipay said ${r.amountReturnedCents === null ? "?" : `$${(r.amountReturnedCents / 100).toFixed(2)}`} returned${r.pendingReview ? " (held for review)" : ""}, but no card.returned reached our history`);
      return `${seen}; card frozen ${String(row?.frozen)}`;
    });
  }

  await step("every izipay webhook passed HMAC and was stored once", async () => {
    const rows = await db.db.select({ id: cardWebhookEvents.providerEventId, type: cardWebhookEvents.type, done: cardWebhookEvents.processedAt }).from(cardWebhookEvents).where(and(eq(cardWebhookEvents.providerScope, scope), gte(cardWebhookEvents.receivedAt, startedAt)));
    const ids = new Set(rows.map((r) => r.id));
    const types = [...new Set(rows.map((r) => r.type))].sort();
    if (rows.length === 0) fail("no izipay webhook was stored");
    if (ids.size !== rows.length) fail(`${String(rows.length)} rows for ${String(ids.size)} events`);
    const open = rows.filter((r) => !r.done).length;
    const sigAlarm = alerts.some((a) => a.name.includes("signature"));
    return `${String(rows.length)} signed events from izipay, each stored once (${types.join(", ")}); ${String(open)} not matched yet; signature alarm ${sigAlarm ? "raised" : "none"}`;
  });
} finally {
  await running.stop().catch(() => undefined);
  await db.close().catch(() => undefined);
}

const count = (o: Outcome) => steps.filter((s) => s.outcome === o).length;
process.stdout.write(`\n${String(count("PASS"))} of ${String(steps.length)} steps passed; ${String(count("BLOCKED"))} blocked on izipay; ${String(count("FAIL"))} failed on our side.\n`);
if (out) writeFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), mode: "izipay sandbox (test key), Relay stub, NETWORK_MODE=test", cardType, steps, alerts: alerts.map((a) => ({ name: a.name, level: a.level })) }, null, 2)}\n`);
process.exit(count("FAIL") ? 1 : 0);
