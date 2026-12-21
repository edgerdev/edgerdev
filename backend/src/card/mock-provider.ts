/**
 * Mock izipay: an in-process simulator of izipay's Business API (SPEC_NOTES N-065), used in mock mode. The real
 * client (izipay-client.ts) talks to it through `fetch`, so mock mode runs the same request, signing, idempotency,
 * error and parsing code as the sandbox. Spec §8: mock mode can never issue a real card; this file has no network
 * code at all.
 *
 * It keeps the sandbox's documented limits so nothing surprises us later: 60 requests a minute (429 RATE_LIMITED
 * with Retry-After), 3,000 a day, at most 10 test cards (429 SANDBOX_LIMIT_REACHED), the $5 minimum top-up, USDT-only
 * top-ups, the fee formula (amount × (100 − rate) / 100 − network fee). Signed requests are required, and each
 * signature is accepted once. Webhooks use izipay's envelope and X-Izipay-Signature (hex HMAC of the raw body).
 *
 * Two deliberate differences from izipay's sandbox, so our own flows can be tested end to end: freeze really blocks
 * purchases here (the sandbox leaves the card unchanged), and phone-wallet arming works here, with the code sent when a test adds the card to a wallet (the sandbox answers 403
 * SANDBOX_NOT_AVAILABLE). Tests drive the outside world with the controls at the bottom.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { HttpFetch, HttpResponse } from "./izipay-client.js";
import { centsToUsd, IDEMPOTENCY_HEADER, IZIPAY_BASE_URL, IZIPAY_PATH_PREFIX, networkOf, NETWORKS, signRequest, signWebhook, usdToCents, type PayNetwork } from "./izipay-api.js";
import { base58check } from "./pay-direct.js";
import { JsonNumber, parseLossless, field, strField, type LosslessValue } from "./lossless-json.js";

// nosemgrep: ajinabraham.njsscan.generic.hardcoded_secrets.node_api_key -- fixed value of the in-process simulator, never a real izipay key
export const MOCK_API_KEY = "izpk_test_mock_in_process_only";
// nosemgrep: ajinabraham.njsscan.generic.hardcoded_secrets.node_secret -- fixed value of the in-process simulator, never a real izipay secret
export const MOCK_API_SECRET = "izps_mock_in_process_only";

export type MockOptions = {
  webhookSecret: string;
  /** Sends one signed webhook to our inbox; throws when the inbox does not accept it. */
  deliver: (rawBody: string, signature: string) => Promise<void>;
  now: () => number;
  invoiceTtlMs?: number;
  /** Card price and top-up fees (defaults follow izipay's public pricing page). */
  issueFeeCents?: number;
  commissionPct?: number;
  networkFeeCents?: Partial<Record<PayNetwork, number>>;
  /** Sandbox limits (defaults from izipay's docs). */
  ratePerMin?: number;
  maxTestCards?: number;
  /** Card types closed for new cards (izipay answers 403 CARD_TYPE_UNAVAILABLE), as izipay did for mastercard_applepay. */
  closedCardTypes?: readonly string[];
  /**
   * What izipay's real sandbox did on 2026-12-19 (SPEC_NOTES N-081): placeholder deposit addresses (32 characters,
   * not a real chain address); every top-up taken from the test balance and credited at once, with no invoice;
   * topup events with no topup_id; card.transaction with no occurred_at.
   */
  sandboxShapes?: boolean;
};

type MockCard = { id: string; status: "pending_payment" | "paid_pending_issue" | "issued" | "failed"; balance: number; last4: string; frozen: boolean; email: string; alias: string; ref: string; cardType: string; paymentId: string; pan: string; exp: string; cvv: string; createdAt: number; armedUntil: number; otp: { code: string; at: number } | null };
type MockPayment = { id: string; kind: "issuance" | "topup"; cardId: string; topupId: string | null; amount: number; payAmount: string; network: PayNetwork; status: "waiting" | "paid" | "failed" | "expired"; expiresAt: number; depositAddress: string };
type MockTopup = { id: string; cardId: string; amount: number; onCard: number; status: "pending_payment" | "paid_pending_credit" | "credited" | "expired" | "underpaid"; paymentId: string; createdAt: number; creditedAt: number | null };
type MockTxn = { id: string; amount: number; type: string; status: string; merchant: string; at: number };

const DEFAULT_FEES: Record<PayNetwork, number> = { trc20: 300, bsc: 50, eth: 300, polygon: 50 };
const CARD_TYPES = new Set(["mastercard_online", "visa_online", "mastercard_5556", "mastercard_applepay"]);
const CARD_PAY = new Set(["balance", "usdttrc20", "usdctrc20", "trx", "usdtbsc", "usdcbsc", "bnb", "usdterc20", "usdcerc20", "eth", "usdtpoly", "usdcpoly", "pol", "usdtsol", "usdcsol", "sol", "btc"]);
const TOPUP_PAY = new Set(["usdttrc20", "usdtbep20", "usdtbsc", "usdterc20", "usdtpoly"]);

const rid = (prefix: string) => `${prefix}_${randomBytes(8).toString("hex")}`;

/** A Luhn-valid number on a test range (izipay sandbox cards start 400000 or 222300; never a real card). */
function testPan(): string {
  let digits = `222300${String(randomInt(0, 1e9)).padStart(9, "0")}`;
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    let d = Number(digits[14 - i]);
    if (i % 2 === 0) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  digits += String((10 - (sum % 10)) % 10);
  return digits;
}

/** A fresh deposit address in the network's format (TRON base58check, or EVM hex). */
/** A placeholder like izipay's sandbox hands out: 32 characters, not a real chain address. */
function placeholderAddress(network: PayNetwork): string {
  return network === "trc20" ? `TE${randomBytes(15).toString("hex")}` : `0x${randomBytes(15).toString("hex")}`;
}

function depositAddress(network: PayNetwork): string {
  const body = randomBytes(20);
  return network === "trc20" ? base58check(Buffer.concat([Buffer.from([0x41]), body])) : `0x${body.toString("hex")}`;
}

/**
 * USDT to pay for `cents`, as text with six decimals and a last digit set, so any float rounding downstream shows up
 * in tests (10.00 → "10.000001"). Mock-only: izipay's real amounts come from izipay.
 */
const payText = (cents: number) => `${centsToUsd(cents)}0001`;
const usd = (cents: number) => new JsonNumber(centsToUsd(Math.max(0, cents)));
const iso = (ms: number) => new Date(ms).toISOString();

/** Route name per endpoint: the §3 method each one serves (tests count calls and crash methods by these names). */
function routeName(method: string, path: string, query: URLSearchParams): string {
  if (method === "GET" && path === "/balance") return "getPricing";
  if (method === "POST" && path === "/cards/issue") return "createCard";
  if (/^\/cards\/[^/]+\/topup$/.test(path)) return "reloadCard";
  if (method === "GET" && /^\/cards\/[^/]+$/.test(path)) return query.get("live") === "1" ? "getCardBalance" : "getCardSecrets";
  if (/^\/cards\/[^/]+\/freeze$/.test(path)) return "freezeCard";
  if (/^\/cards\/[^/]+\/unfreeze$/.test(path)) return "unfreezeCard";
  if (/^\/cards\/[^/]+\/transactions$/.test(path)) return "listTransactions";
  if (/^\/cards\/[^/]+\/apple-pay-code$/.test(path)) return method === "POST" ? "provisionAppleGoogleWallet" : "applePayCode";
  if (/^\/cards\/[^/]+\/return$/.test(path)) return "refundUnused";
  if (/^\/topups\/[^/]+$/.test(path)) return "topupStatus";
  if (path.startsWith("/sandbox/")) return path === "/sandbox/confirm" ? "sandboxConfirm" : "sandbox";
  return path;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(code);
  }
}

type JsonOut = Record<string, unknown>;

export class MockIzipay {
  readonly mode = "mock" as const;
  private readonly cards = new Map<string, MockCard>();
  private readonly payments = new Map<string, MockPayment>();
  private readonly topups = new Map<string, MockTopup>();
  /** The sandbox account's free test balance in cents (POST /sandbox/fund adds to it, SPEC_NOTES N-081). */
  private testBalanceCents = 0;
  private readonly txns = new Map<string, MockTxn[]>();
  private readonly idem = new Map<string, { body: string; at: number; status: number; data: JsonOut }>();
  private readonly seenSignatures = new Map<string, number>();
  private readonly outbox: { raw: string; sig: string }[] = [];
  private window = { start: 0, used: 0, day: "", dayUsed: 0 };
  private down = false;
  private muted = false;
  private holdNextTopup = false;
  private killOnMethod: string | null = null;
  /** Every webhook body ever produced (tests read it). */
  readonly sent: string[] = [];
  /** Counts calls per §3 method name (tests read it). */
  readonly calls: Record<string, number> = {};

  constructor(private readonly o: MockOptions) {}

  /** The fetch the client uses in mock mode. Only izipay's base URL is answered; nothing reaches a network. */
  readonly fetch: HttpFetch = async (url, init) => {
    await Promise.resolve();
    if (!url.startsWith(`${IZIPAY_BASE_URL}/`)) throw new Error("mock izipay only answers its own base URL");
    const u = new URL(url);
    const path = u.pathname.slice(IZIPAY_PATH_PREFIX.length);
    const name = routeName(init.method, path, u.searchParams);
    this.calls[name] = (this.calls[name] ?? 0) + 1;
    if (this.killOnMethod === name) {
      this.down = true;
      this.killOnMethod = null;
    }
    if (this.down) throw new Error("mock izipay is down");
    try {
      const { status, data } = this.route(init.method, path, u.searchParams, init.headers, init.body ?? "", `${u.pathname}${u.search}`);
      return respond(status, { success: true, data });
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return respond(e.status, { success: false, error: { code: e.code, message: e.code.toLowerCase().replace(/_/g, " ") } }, e.headers);
    }
  };

  // ---- the HTTP surface ----------------------------------------------------------------------------------------
  private route(method: string, path: string, q: URLSearchParams, headers: Record<string, string>, body: string, signedPath: string): { status: number; data: JsonOut } {
    if (method === "GET" && path === "/health") return { status: 200, data: { status: "ok", version: "v1", time: iso(this.o.now()) } };
    this.authorize(method, headers, body, signedPath);
    this.limit();
    const input = body ? this.json(body) : null;
    const key = headers[IDEMPOTENCY_HEADER] ?? "";
    let m: RegExpExecArray | null;

    if (method === "GET" && path === "/balance") return { status: 200, data: this.balanceView() };
    if (method === "POST" && path === "/cards/issue") return this.once(`issue:${key}`, body, null, () => this.issueCard(input));
    if ((m = /^\/cards\/([^/]+)\/topup$/.exec(path)) && method === "POST") {
      const cardId = m[1] ?? "";
      return this.once(`topup:${key}`, body, 10 * 60_000, () => this.createTopup(cardId, input));
    }
    if ((m = /^\/cards\/([^/]+)$/.exec(path)) && method === "GET") return { status: 200, data: this.cardView(this.card(m[1] ?? "")) };
    if ((m = /^\/cards\/([^/]+)\/(freeze|unfreeze)$/.exec(path)) && method === "POST") {
      const c = this.issued(m[1] ?? "");
      c.frozen = m[2] === "freeze";
      return { status: 200, data: { card_id: c.id, status: c.frozen ? "frozen" : "active", is_frozen: c.frozen, message: "ok", sandbox: true } };
    }
    if ((m = /^\/cards\/([^/]+)\/transactions$/.exec(path)) && method === "GET") {
      const c = this.issued(m[1] ?? "");
      const list = [...(this.txns.get(c.id) ?? [])].reverse();
      return { status: 200, data: { card_id: c.id, transactions: list.map((t) => ({ id: t.id, amount: new JsonNumber(`${t.amount < 0 ? "-" : ""}${centsToUsd(Math.abs(t.amount))}`), currency: "USD", type: t.type, status: t.status, is_credit: t.amount > 0, merchant: t.merchant, date: iso(t.at).replace("T", " ").slice(0, 19) })), pagination: { limit: Number(q.get("limit") ?? 50), offset: 0, total: list.length } } };
    }
    if ((m = /^\/cards\/([^/]+)\/apple-pay-code$/.exec(path))) return method === "POST" ? this.arm(m[1] ?? "") : { status: 200, data: this.armState(m[1] ?? "") };
    if ((m = /^\/cards\/([^/]+)\/return$/.exec(path)) && method === "POST") {
      const cardId = m[1] ?? "";
      return this.once(`return:${key}`, body, null, () => this.returnBalance(cardId));
    }
    if ((m = /^\/topups\/([^/]+)$/.exec(path)) && method === "GET") {
      const t = this.topups.get(m[1] ?? "");
      if (!t) throw new HttpError(404, "NOT_FOUND");
      this.expire(this.payments.get(t.paymentId));
      return { status: 200, data: { topup_id: t.id, card_id: t.cardId, status: t.status, amount_usd: usd(t.amount), amount_on_card: usd(t.onCard), funded_from: "crypto", created_at: iso(t.createdAt), credited_at: t.creditedAt ? iso(t.creditedAt) : null, sandbox: true } };
    }
    if (method === "POST" && path === "/sandbox/confirm") {
      const id = strField(input, "payment_id") ?? "";
      const p = this.payments.get(id);
      if (!p) throw new HttpError(404, "NOT_FOUND");
      if (p.status === "paid") return { status: 200, data: { message: p.kind === "issuance" ? "Already issued" : "Already credited" } };
      this.pay(p, p.amount);
      return { status: 200, data: { payment_id: id, status: "paid", sandbox: true } };
    }
    if (method === "POST" && path === "/sandbox/otp") {
      const c = this.issued(strField(input, "card_id") ?? "");
      const kind = strField(input, "kind") === "wallet_provision" ? "wallet_provision" : "payment_3ds";
      const code = String(randomInt(0, 1e6)).padStart(6, "0");
      this.emit("card.otp", { card_id: c.id, last4: c.last4, code, kind });
      return { status: 200, data: { card_id: c.id, kind, status: "sent", sandbox: true } };
    }
    if (method === "POST" && path === "/sandbox/fund") {
      const cents = usdToCents(numberText(field(input, "amount_usd")));
      if (cents === null || cents <= 0) throw new HttpError(400, "BAD_REQUEST");
      this.testBalanceCents += cents;
      return { status: 200, data: { credited_usd: usd(cents), balance_usd: usd(this.testBalanceCents), sandbox: true } };
    }
    if (method === "POST" && path === "/sandbox/transaction") {
      const r = this.spend(strField(input, "card_id") ?? "", usdToCents(numberText(field(input, "amount"))) ?? 0, strField(input, "merchant") ?? "Sandbox merchant");
      return { status: 200, data: { ...r, sandbox: true } };
    }
    throw new HttpError(404, "ROUTE_NOT_FOUND");
  }

  /** Bearer key, then the request signature (required here): X-Timestamp within 5 minutes, each signature once. */
  private authorize(method: string, headers: Record<string, string>, body: string, signedPath: string): void {
    if (headers.authorization !== `Bearer ${MOCK_API_KEY}`) throw new HttpError(401, "UNAUTHORIZED");
    const ts = Number(headers["x-timestamp"] ?? "");
    const sig = headers["x-signature"] ?? "";
    if (!Number.isInteger(ts) || Math.abs(this.o.now() / 1000 - ts) > 300 || !/^[0-9a-f]{64}$/.test(sig)) throw new HttpError(401, "UNAUTHORIZED");
    // nosemgrep: ajinabraham.njsscan.generic.hardcoded_secrets.node_secret -- the simulator's fixed in-process value (see MOCK_API_SECRET)
    const expected = Buffer.from(signRequest(MOCK_API_SECRET, ts, method, signedPath, body), "hex");
    if (!timingSafeEqual(expected, Buffer.from(sig, "hex"))) throw new HttpError(401, "UNAUTHORIZED");
    if (this.seenSignatures.has(sig)) throw new HttpError(401, "UNAUTHORIZED");
    this.seenSignatures.set(sig, ts);
    for (const [s, t] of this.seenSignatures) if (this.o.now() / 1000 - t > 600) this.seenSignatures.delete(s);
  }

  /** 60 requests a minute (Retry-After in seconds) and 3,000 a day, like izipay's sandbox. */
  private limit(): void {
    const now = this.o.now();
    const day = iso(now).slice(0, 10);
    if (day !== this.window.day) this.window = { ...this.window, day, dayUsed: 0 };
    if (now - this.window.start >= 60_000) this.window = { ...this.window, start: now, used: 0 };
    if (this.window.dayUsed >= 3000) throw new HttpError(429, "DAILY_LIMIT_REACHED");
    if (this.window.used >= (this.o.ratePerMin ?? 60)) throw new HttpError(429, "RATE_LIMITED", { "retry-after": String(Math.max(1, Math.ceil((this.window.start + 60_000 - now) / 1000))) });
    this.window.used++;
    this.window.dayUsed++;
  }

  /** Idempotency (X-Idempotency-Key): a success is replayed; for top-ups only the same body within `ttl`. */
  private once(key: string, body: string, ttl: number | null, fn: () => { status: number; data: JsonOut }): { status: number; data: JsonOut } {
    const k = key.endsWith(":") ? null : key;
    const prev = k ? this.idem.get(k) : undefined;
    if (prev && (ttl === null || (prev.body === body && this.o.now() - prev.at < ttl))) {
      return { status: 200, data: { ...prev.data, ...(k?.startsWith("issue:") ? { duplicate: true } : { idempotent_replay: true }) } };
    }
    const r = fn();
    if (k) this.idem.set(k, { body, at: this.o.now(), ...r });
    return r;
  }

  private json(body: string): LosslessValue {
    try {
      return parseLossless(body);
    } catch {
      throw new HttpError(400, "BAD_REQUEST");
    }
  }

  private balanceView(): JsonOut {
    const fees = { ...DEFAULT_FEES, ...this.o.networkFeeCents };
    return {
      company_name: "Mock account",
      pricing: {
        visa_issue_usd: usd(this.o.issueFeeCents ?? 1000),
        mastercard_5556_issue_usd: usd(this.o.issueFeeCents ?? 1000),
        mastercard_issue_usd: usd(this.o.issueFeeCents ?? 1000),
        visa_topup_commission_pct: new JsonNumber(String(this.o.commissionPct ?? 3)),
        mastercard_topup_commission_pct: new JsonNumber(String(this.o.commissionPct ?? 3)),
        topup_network_fee_usd: usd(fees.trc20),
        topup_network_fee_by_network: { trc20: usd(fees.trc20), bsc: usd(fees.bsc), polygon: usd(fees.polygon), eth: usd(fees.eth) },
      },
      limits: { rate_limit_per_min: this.o.ratePerMin ?? 60, max_cards_per_day: 100, cards_used_today: this.cards.size, cards_remaining_today: Math.max(0, 100 - this.cards.size) },
      account_balance: { balance_usd: usd(0) },
      sandbox: true,
    };
  }

  private issueCard(input: LosslessValue): { status: number; data: JsonOut } {
    const email = strField(input, "cardholder_email");
    const cardType = strField(input, "card_type") ?? "mastercard_online";
    const pay = strField(input, "pay_currency") ?? "";
    if (!email || !CARD_TYPES.has(cardType) || !CARD_PAY.has(pay)) throw new HttpError(400, "BAD_REQUEST");
    // we only ever pay by USDT rail; a "balance" order on an empty account fails like the real one
    if (pay === "balance") throw new HttpError(402, "INSUFFICIENT_BALANCE");
    if (this.o.closedCardTypes?.includes(cardType)) throw new HttpError(403, "CARD_TYPE_UNAVAILABLE");
    const network = networkOf(pay);
    if (!network) throw new HttpError(400, "BAD_REQUEST");
    if (this.cards.size >= (this.o.maxTestCards ?? 10)) throw new HttpError(429, "SANDBOX_LIMIT_REACHED");
    const id = rid("card");
    const paymentId = rid("gwtest");
    const pan = testPan();
    const alias = (strField(input, "cardholder_alias") ?? email.split("@")[0] ?? "").slice(0, 50);
    const card: MockCard = { id, status: "pending_payment", balance: 0, last4: pan.slice(-4), frozen: false, email, alias, ref: (strField(input, "client_card_ref") ?? "").slice(0, 100), cardType, paymentId, pan, exp: "12/30", cvv: String(randomInt(100, 1000)), createdAt: this.o.now(), armedUntil: 0, otp: null };
    this.cards.set(id, card);
    const price = this.o.issueFeeCents ?? 1000;
    const p: MockPayment = { id: paymentId, kind: "issuance", cardId: id, topupId: null, amount: price, payAmount: payText(price), network, status: "waiting", expiresAt: this.o.now() + (this.o.invoiceTtlMs ?? 24 * 3_600_000), depositAddress: this.o.sandboxShapes ? placeholderAddress(network) : depositAddress(network) };
    this.payments.set(paymentId, p);
    return {
      status: 201,
      data: { card_id: id, issue_status: "pending_payment", card_type: cardType, brand: "mastercard", number_prefix: "2223", provider: "izipay_gateway", cardholder_email: email, cardholder_alias: alias, client_card_ref: card.ref, payment: this.paymentView(p) },
    };
  }

  private paymentView(p: MockPayment): JsonOut {
    return { provider: "izipay_gateway", payment_id: p.id, deposit_address: p.depositAddress, pay_amount: new JsonNumber(p.payAmount), pay_currency: NETWORKS[p.network].payCurrency, network: p.network, amount_usd: usd(p.amount), expires_at: iso(p.expiresAt), qr_data: `${p.depositAddress}?amount=${p.payAmount}` };
  }

  private createTopup(cardId: string, input: LosslessValue): { status: number; data: JsonOut } {
    const c = this.card(cardId);
    if (c.status !== "issued") throw new HttpError(409, "CARD_NOT_READY");
    if (this.holdNextTopup) {
      this.holdNextTopup = false;
      throw new HttpError(409, "TOPUP_PENDING_REVIEW");
    }
    const amount = usdToCents(numberText(field(input, "amount") ?? field(input, "amount_usd")));
    const pay = strField(input, "pay_currency") ?? "usdttrc20";
    if (amount === null) throw new HttpError(400, "BAD_REQUEST");
    if (amount < 500) throw new HttpError(400, "BAD_REQUEST");
    if (!TOPUP_PAY.has(pay)) throw new HttpError(400, "BAD_REQUEST");
    const network = networkOf(pay) ?? "trc20";
    const fee = { ...DEFAULT_FEES, ...this.o.networkFeeCents }[network];
    const pct = this.o.commissionPct ?? 3;
    const commission = Math.ceil((amount * pct) / 100);
    const onCard = Math.max(0, amount - commission - fee);
    const id = rid("topup");
    if (this.o.sandboxShapes) {
      // the real sandbox: charged to the test balance, credited at once, no payment object
      this.topups.set(id, { id, cardId, amount, onCard, status: "credited", paymentId: "", createdAt: this.o.now(), creditedAt: this.o.now() });
      c.balance += onCard;
      const transactionId = rid("SBX");
      this.txn(c.id, onCard, "topup", "SUCCESS", `Top-up (${network})`);
      this.emit("topup.completed", { card_id: c.id, network, amount_usd: usd(amount), amount_on_card: usd(onCard), transaction_id: transactionId });
      return { status: 201, data: { topup_id: id, card_id: cardId, status: "credited", transaction_id: transactionId, amount_usd: usd(amount), fee_pct: new JsonNumber(String(pct)), network, amount_on_card: usd(onCard), funded_from: "balance", sandbox: true } };
    }
    const paymentId = rid("gwtest");
    const p: MockPayment = { id: paymentId, kind: "topup", cardId, topupId: id, amount, payAmount: payText(amount), network, status: "waiting", expiresAt: this.o.now() + (this.o.invoiceTtlMs ?? 24 * 3_600_000), depositAddress: depositAddress(network) };
    this.payments.set(paymentId, p);
    this.topups.set(id, { id, cardId, amount, onCard, status: "pending_payment", paymentId, createdAt: this.o.now(), creditedAt: null });
    const fees = { sent_usd: usd(amount), commission_pct: new JsonNumber(String(pct)), commission_usd: usd(commission), network_fee_usd: usd(fee), total_fees_usd: usd(commission + fee), amount_on_card: usd(onCard) };
    return { status: 201, data: { topup_id: id, card_id: cardId, card_type: c.cardType, status: "pending_payment", amount_usd: usd(amount), amount_on_card: usd(onCard), fee_pct: new JsonNumber(String(pct)), fees, payment: this.paymentView(p) } };
  }

  private cardView(c: MockCard): JsonOut {
    const p = this.payments.get(c.paymentId);
    return {
      card_id: c.id,
      client_card_ref: c.ref,
      cardholder_email: c.email,
      cardholder_alias: c.alias,
      payment_status: p?.status === "paid" ? "paid" : "waiting",
      issue_status: c.status,
      payment_id: c.paymentId,
      created_at: iso(c.createdAt),
      ...(c.status === "issued" ? { card: { number: c.pan, last4: c.last4, brand: "mastercard", exp: c.exp, cvv: c.cvv, exp_month: "12", exp_year: "2030", balance: usd(c.balance), pending_topup: usd(0), is_frozen: c.frozen, balance_source: "sandbox", balance_age_seconds: 0 } } : {}),
    };
  }

  private arm(cardId: string): { status: number; data: JsonOut } {
    const c = this.issued(cardId);
    if (c.cardType !== "mastercard_applepay") throw new HttpError(400, "NOT_SUPPORTED");
    c.armedUntil = this.o.now() + 600_000;
    c.otp = null;
    // the code is sent when the user adds the card to the phone wallet (world control addToWallet)
    return { status: 201, data: { card_id: c.id, status: "armed", expires_in: 600, delivery: { webhook: "card.otp", poll: `GET /cards/${c.id}/apple-pay-code` } } };
  }

  private armState(cardId: string): JsonOut {
    const c = this.issued(cardId);
    if (c.otp && this.o.now() < c.armedUntil) return { card_id: c.id, status: "delivered", code: c.otp.code, matched_at: iso(c.otp.at) };
    return { card_id: c.id, status: c.armedUntil === 0 ? "none" : this.o.now() < c.armedUntil ? "waiting" : "expired" };
  }

  private returnBalance(cardId: string): { status: number; data: JsonOut } {
    const c = this.issued(cardId);
    // izipay: 400 BAD_REQUEST "Card has no balance to return"
    if (c.balance <= 0) throw new HttpError(400, "BAD_REQUEST");
    const amount = c.balance;
    c.balance = 0;
    this.txn(c.id, -amount, "withdrawal", "SUCCESS", "Return to balance");
    this.emit("card.returned", { card_id: c.id, amount_returned: usd(amount), balance_usd: usd(amount) });
    return { status: 200, data: { card_id: c.id, status: "returned", amount_returned: usd(amount), card_balance: usd(0), balance_usd: usd(amount), message: "returned" } };
  }

  private card(id: string): MockCard {
    const c = this.cards.get(id);
    if (!c) throw new HttpError(404, "NOT_FOUND");
    return c;
  }

  private issued(id: string): MockCard {
    const c = this.card(id);
    if (c.status !== "issued") throw new HttpError(409, "CARD_NOT_READY");
    return c;
  }

  private expire(p: MockPayment | undefined): void {
    if (p?.status !== "waiting" || this.o.now() < p.expiresAt) return;
    p.status = "expired";
    const t = p.topupId ? this.topups.get(p.topupId) : undefined;
    if (t?.status === "pending_payment") t.status = "expired";
  }

  /** A payment of `cents` arrives for `p`: an issuance is paid (then issued), a top-up is paid then credited. */
  private pay(p: MockPayment, cents: number, opts: { issue?: boolean } = {}): boolean {
    this.expire(p);
    if (p.status !== "waiting") return false;
    const t = p.topupId ? this.topups.get(p.topupId) : undefined;
    if (cents < p.amount) {
      if (t) t.status = "underpaid";
      return false;
    }
    p.status = "paid";
    const c = this.card(p.cardId);
    if (p.kind === "issuance") {
      c.status = "paid_pending_issue";
      this.emitRaw("card.paid", `{"card_id":${JSON.stringify(c.id)},"payment_id":${JSON.stringify(p.id)},"pay_amount":${p.payAmount},"pay_currency":${JSON.stringify(NETWORKS[p.network].payCurrency)}}`);
      if (opts.issue !== false) this.issue(c.id);
      return true;
    }
    if (!t) return false;
    t.status = "paid_pending_credit";
    this.emit("topup.paid", { topup_id: t.id, card_id: c.id, status: "paid_pending_credit" });
    t.status = "credited";
    t.creditedAt = this.o.now();
    c.balance += t.onCard;
    this.txn(c.id, t.onCard, "topup", "SUCCESS", `Top-up (${p.network})`);
    this.emit("topup.completed", { topup_id: t.id, card_id: c.id, amount_usd: usd(t.amount), amount_on_card: usd(t.onCard), status: "credited" });
    this.emit("card.transaction", { card_id: c.id, transaction_id: rid("txn"), amount: usd(t.onCard), currency: "USD", status: "success", is_final: true, update: false, type: "topup", group: "topup", is_credit: true, decline_reason: null, merchant: { name: `Top-up (${p.network})`, country: null, mcc: null }, occurred_at: iso(this.o.now()), balance: usd(c.balance) });
    return true;
  }

  private txn(cardId: string, amount: number, type: string, status: string, merchant: string): void {
    const list = this.txns.get(cardId) ?? [];
    list.push({ id: rid("txn"), amount, type, status, merchant, at: this.o.now() });
    this.txns.set(cardId, list);
  }

  // ---- world controls (tests and the mock-mode dev server) -------------------------------------------------
  /** The user pays an issuance in full: card.paid, then card.issued. */
  payInvoice(paymentId: string, opts: { issue?: boolean } = {}): void {
    const p = this.payments.get(paymentId);
    if (p?.kind === "issuance") this.pay(p, p.amount, opts);
  }

  /** The user adds an armed card to Apple or Google Wallet: the issuer sends the wallet code (card.otp). */
  addToWallet(providerCardId: string): boolean {
    const c = this.cards.get(providerCardId);
    if (!c || c.status !== "issued" || this.o.now() >= c.armedUntil) return false;
    const code = String(randomInt(0, 1e6)).padStart(6, "0");
    c.otp = { code, at: this.o.now() };
    this.emit("card.otp", { card_id: c.id, last4: c.last4, code, kind: "wallet_provision" });
    return true;
  }

  /** The provider issues a paid card. */
  issue(providerCardId: string): void {
    const c = this.card(providerCardId);
    if (c.status !== "paid_pending_issue") return;
    c.status = "issued";
    this.emit("card.issued", { card_id: c.id, cardholder_email: c.email, client_card_ref: c.ref, card_number_masked: `${c.pan.slice(0, 4)}XXXXXXXX${c.last4}`, ready_for_topup: true });
  }

  /** The provider fails a paid issuance and refunds the price. */
  failIssuance(paymentId: string): void {
    const p = this.payments.get(paymentId);
    if (p?.kind !== "issuance" || p.status === "failed") return;
    p.status = "failed";
    this.card(p.cardId).status = "failed";
    this.emit("card.failed", { card_id: p.cardId, reason: "issuer declined", refunded_usd: usd(p.amount) });
  }

  /** True when this mock issued that deposit address (the Relay stub routes a delivery to its owner). */
  hasDepositAddress(address: string): boolean {
    return [...this.payments.values()].some((x) => x.depositAddress.toLowerCase() === address.toLowerCase());
  }

  /** USDT arrives at a deposit address (directly or from Relay). Gives true when it paid a waiting payment in full. */
  receiveFunds(address: string, amountUsdCents: number): boolean {
    const p = [...this.payments.values()].find((x) => x.status === "waiting" && x.depositAddress.toLowerCase() === address.toLowerCase());
    return p ? this.pay(p, amountUsdCents) : false;
  }

  /** Sets a card's balance at the provider (tests: the stored copy may be stale). */
  setBalance(providerCardId: string, cents: number): void {
    const c = this.cards.get(providerCardId);
    if (c) c.balance = cents;
  }

  /** A purchase. A frozen card or a short balance declines it (status failed) and keeps the balance. */
  spend(providerCardId: string, cents: number, merchant: string): { status: string; decline_reason: string | null; amount: JsonNumber; merchant: string; balance: JsonNumber; transaction_id: string } {
    const c = this.cards.get(providerCardId);
    if (!c) throw new HttpError(404, "NOT_FOUND");
    const reason = c.frozen ? "card_frozen" : c.balance < cents ? "insufficient_funds" : null;
    if (!reason) c.balance -= cents;
    const id = rid("SBX");
    this.txn(c.id, -cents, "purchase", reason ? "FAILED" : "SUCCESS", merchant);
    this.emit("card.transaction", { card_id: c.id, transaction_id: id, amount: usd(cents), currency: "USD", status: reason ? "failed" : "success", is_final: true, update: false, type: "purchase", group: "purchase", is_credit: false, decline_reason: reason, merchant: { name: merchant, country: "US", mcc: "5734" }, ...(this.o.sandboxShapes ? {} : { occurred_at: iso(this.o.now()), balance: usd(c.balance) }) });
    return { status: reason ? "failed" : "success", decline_reason: reason, amount: usd(cents), merchant, balance: usd(c.balance), transaction_id: id };
  }

  /** Webhooks are produced but never sent (no webhook registered, or every delivery lost): reconcile must poll. */
  mute(on = true): void {
    this.muted = on;
  }
  /** izipay holds the next top-up for review (409 TOPUP_PENDING_REVIEW). */
  holdTopupForReview(): void {
    this.holdNextTopup = true;
  }

  /** Simulates the provider going away (calls fail, webhooks queue) and coming back. */
  kill(): void {
    this.down = true;
  }
  /** Goes down the moment `method` is next called (that call fails): a crash in the middle of an operation. */
  killOn(method: string): void {
    this.killOnMethod = method;
  }
  revive(): void {
    this.down = false;
    this.killOnMethod = null;
  }

  /** Tries to deliver every queued webhook, oldest first; stops at the first refusal. */
  async flush(): Promise<void> {
    while (!this.down && this.outbox.length) {
      const next = this.outbox[0];
      if (!next) return;
      try {
        await this.o.deliver(next.raw, next.sig);
      } catch {
        return;
      }
      this.outbox.shift();
    }
  }

  /** The X-Izipay-Signature value for a body (tests build their own events with it). */
  sign(raw: string): string {
    return signWebhook(this.o.webhookSecret, raw);
  }

  /** The provider card id for a payment id (tests). */
  cardOfPayment(paymentId: string): string | undefined {
    return this.payments.get(paymentId)?.cardId;
  }

  // ---- internals ---------------------------------------------------------------------------------------------
  private emit(type: string, data: Record<string, unknown>): void {
    this.emitRaw(type, stringify(data));
  }

  private emitRaw(type: string, dataJson: string): void {
    // izipay marks sandbox events inside data ("sandbox": true), as its docs show
    const data = dataJson.trim() === "{}" ? `{"sandbox":true}` : `{"sandbox":true,${dataJson.trim().slice(1)}`;
    const raw = `{"id":${JSON.stringify(rid("evt"))},"type":${JSON.stringify(type)},"created":${String(Math.floor(this.o.now() / 1000))},"data":${data}}`;
    this.sent.push(raw);
    if (!this.muted) this.outbox.push({ raw, sig: this.sign(raw) });
  }
}

function numberText(v: LosslessValue | undefined): string | null {
  return v instanceof JsonNumber ? v.text : typeof v === "string" ? v : null;
}

/** JSON text where a JsonNumber is written as its raw number (izipay sends amounts as JSON numbers). */
export function stringify(v: unknown): string {
  if (v instanceof JsonNumber) return v.text;
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return `[${v.map(stringify).join(",")}]`;
  if (typeof v === "object") return `{${Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).map(([k, x]) => `${JSON.stringify(k)}:${stringify(x)}`).join(",")}}`;
  return JSON.stringify(v);
}

function respond(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  const text = stringify(body);
  const h = new Map(Object.entries({ "content-type": "application/json", ...headers }).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (n: string) => h.get(n.toLowerCase()) ?? null }, text: () => Promise.resolve(text) };
}

/** A stable short hash (tests compare deposit addresses without printing them). */
export const addressTag = (a: string) => createHash("sha256").update(a).digest("hex").slice(0, 8);
