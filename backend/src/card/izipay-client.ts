/**
 * izipay HTTP client: the spec §3 `CardProvider` over izipay's Business API (SPEC_NOTES N-065 maps every method).
 * The same code runs in all three modes; only `fetch` and the key differ:
 *   mock    → the in-process simulator's fetch (mock-provider.ts); nothing leaves the server;
 *   sandbox → https://izipay.me/api/v1 with an izpk_test_ key (izipay keeps test data apart);
 *   live    → the same URL with an izpk_live_ key.
 *
 * Rules kept here:
 * - every write carries the operation id as `X-Idempotency-Key` (spec §9);
 * - with IZIPAY_API_SECRET set, every request is signed (X-Timestamp, X-Signature);
 * - 429 RATE_LIMITED pauses every call until its Retry-After has passed (no call is sent in between);
 * - responses are read with the lexeme-preserving parser, so amounts never pass through a float;
 * - card numbers, CVV and expiry are read only by `getCardSecrets`; every other read drops them while parsing, and
 *   no response body is ever logged.
 */
import type { CardStatus, Invoice } from "./db.js";
import { ProviderBusy, ProviderRefused, ProviderUnavailable, type CardProvider, type CardSecrets, type Pricing, type ProviderCardState, type ProviderMode, type ProviderTxn, type TopupState } from "./adapter.js";
import { CARD_TYPE_PRICING, centsToUsd, DEFAULT_CARD_TYPE, DEFAULT_PAY_NETWORK, FINISHES, IDEMPOTENCY_HEADER, IZIPAY_PATH_PREFIX, LIMIT_CODES, NETWORKS, networkOf, PAY_NETWORKS, PRODUCT, RETRYABLE_CODES, signRequest, usdToCents, type IzipayCardType, type PayNetwork } from "./izipay-api.js";
import { field, JsonNumber, parseLossless, strField, type LosslessValue } from "./lossless-json.js";

export type HttpResponse = { status: number; headers: { get(name: string): string | null }; text(): Promise<string> };
export type HttpFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<HttpResponse>;

export type IzipayClientOptions = {
  mode: ProviderMode;
  baseUrl: string;
  apiKey: string;
  /** izps_… secret: when set, every request is signed. */
  apiSecret?: string;
  fetch: HttpFetch;
  now: () => number;
  timeoutMs?: number;
  /** The izipay card type new cards are issued as (IZIPAY_CARD_TYPE; default mastercard_applepay, N-079). */
  cardType?: IzipayCardType;
};

/** Spec §9 caps above izipay's own (izipay states a $5 minimum and no maximum). */
const MIN_TOPUP_CENTS = 500;
const MAX_TOPUP_CENTS = 200_000;
const MAX_BALANCE_CENTS = 1_000_000;
/** izipay: unpaid crypto payments expire 24 hours after creation. */
const PAYMENT_TTL_MS = 24 * 3_600_000;

/** A number or numeric string field as decimal text (sign kept), or null. */
function numText(v: LosslessValue | undefined): string | null {
  const t = v instanceof JsonNumber ? v.text : typeof v === "string" ? v : null;
  return t !== null && /^-?\d{1,30}(\.\d{1,30})?$/.test(t) ? t : null;
}
const cents = (v: LosslessValue | undefined): number | null => usdToCents(numText(v));
const bool = (v: LosslessValue | undefined): boolean => v === true;

const ISSUE_STATUSES: readonly CardStatus[] = ["pending_payment", "paid_pending_issue", "issued", "failed"];
const TOPUP_STATES: readonly TopupState[] = ["pending_payment", "paid_pending_credit", "pending", "credited", "expired", "underpaid", "failed"];

export class IzipayClient implements CardProvider {
  readonly mode: ProviderMode;
  readonly cardType: IzipayCardType;
  private pausedUntil = 0;
  /** Last timestamp signed per identical request: izipay accepts each signature once (SPEC_NOTES N-065). */
  private readonly lastSigned = new Map<string, number>();

  constructor(private readonly o: IzipayClientOptions) {
    this.mode = o.mode;
    this.cardType = o.cardType ?? DEFAULT_CARD_TYPE;
  }

  // ---- transport ---------------------------------------------------------------------------------------------
  /** One request. Gives `data` of a success envelope; throws the matching provider error otherwise. */
  private async request(method: "GET" | "POST" | "DELETE", path: string, body?: string, idempotencyKey?: string): Promise<LosslessValue> {
    if (!this.o.apiKey) throw new ProviderUnavailable("izipay API key is not set");
    const now = this.o.now();
    if (now < this.pausedUntil) throw new ProviderBusy("izipay asked us to wait (Retry-After)", this.pausedUntil - now);
    const raw = body ?? "";
    const headers: Record<string, string> = { authorization: `Bearer ${this.o.apiKey}`, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (idempotencyKey) headers[IDEMPOTENCY_HEADER] = idempotencyKey;
    if (this.o.apiSecret) {
      const ts = this.uniqueTimestamp(`${method} ${path}\n${raw}`, Math.floor(now / 1000));
      headers["x-timestamp"] = String(ts);
      headers["x-signature"] = signRequest(this.o.apiSecret, ts, method, `${IZIPAY_PATH_PREFIX}${path}`, raw);
    }
    let res: HttpResponse;
    let text: string;
    try {
      res = await this.o.fetch(`${this.o.baseUrl}${path}`, { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(this.o.timeoutMs ?? 15_000) });
      text = await res.text();
    } catch {
      throw new ProviderUnavailable("izipay did not answer");
    }
    let env: LosslessValue;
    try {
      env = parseLossless(text);
    } catch {
      throw new ProviderUnavailable(`izipay answered ${String(res.status)} without JSON`);
    }
    if (res.status >= 200 && res.status < 300 && field(env, "success") === true) return field(env, "data") ?? null;
    const code = strField(field(env, "error"), "code") ?? "";
    const message = `izipay ${String(res.status)} ${code || "error"}`;
    if (res.status === 202 && code === "RETURN_PENDING_REVIEW") return { status: "return_pending_review" };
    if (res.status === 429 && !LIMIT_CODES.has(code)) {
      const after = Number(res.headers.get("retry-after") ?? "");
      const waitMs = Number.isFinite(after) && after > 0 ? Math.min(after, 3600) * 1000 : 60_000;
      this.pausedUntil = this.o.now() + waitMs;
      throw new ProviderBusy(message, waitMs);
    }
    if (res.status >= 500 || RETRYABLE_CODES.has(code)) {
      // ISSUER_ERROR on an issue: izipay returned the charge and will not retry; trying again would be a new card
      if (code === "ISSUER_ERROR") throw new ProviderRefused(message, code);
      throw new ProviderUnavailable(message);
    }
    throw new ProviderRefused(message, code);
  }

  /**
   * The signed text is timestamp, method, path and body, so the same request twice in one second would sign the
   * same and izipay would refuse the second. A repeat moves the timestamp one second ahead instead (izipay accepts
   * up to five minutes of skew); never more than 60 seconds ahead.
   */
  private uniqueTimestamp(request: string, nowSec: number): number {
    const last = this.lastSigned.get(request);
    const ts = last !== undefined && last >= nowSec ? last + 1 : nowSec;
    if (ts - nowSec > 60) throw new ProviderBusy("too many identical izipay requests this minute", 1000);
    this.lastSigned.set(request, ts);
    if (this.lastSigned.size > 5000) for (const [k, t] of this.lastSigned) if (t < nowSec - 600) this.lastSigned.delete(k);
    return ts;
  }

  private get(path: string) {
    return this.request("GET", path);
  }
  private post(path: string, body: string, key?: string) {
    return this.request("POST", path, body, key);
  }

  // ---- the §3 interface ---------------------------------------------------------------------------------------
  async getPricing(): Promise<Pricing> {
    const data = await this.get("/balance");
    const p = field(data, "pricing");
    const fields = CARD_TYPE_PRICING[this.cardType];
    const issue = fields.issue.map((f) => cents(field(p, f))).find((c) => c !== null) ?? null;
    if (issue === null) throw new ProviderUnavailable(`izipay pricing has no price for ${this.cardType}`);
    const byNet = field(p, "topup_network_fee_by_network");
    const flat = cents(field(p, "topup_network_fee_usd"));
    const networkFeeUsdCents: Partial<Record<PayNetwork, number>> = {};
    for (const n of PAY_NETWORKS) {
      const fee = cents(field(byNet, n)) ?? flat;
      if (fee !== null) networkFeeUsdCents[n] = fee;
    }
    return {
      products: [{ product: "mastercard", issueFeeUsdCents: issue, finishes: [...FINISHES] }],
      minTopupUsdCents: MIN_TOPUP_CENTS,
      maxTopupUsdCents: MAX_TOPUP_CENTS,
      maxCardBalanceUsdCents: MAX_BALANCE_CENTS,
      topupFee: { commissionPct: numText(field(p, fields.commission)) ?? numText(field(p, "topup_commission_pct")) ?? "0", networkFeeUsdCents },
    };
  }

  async createCard(input: { holderRef: string; product: string; email: string; cardholderName: string; finish: string; payNetwork?: PayNetwork }, key: string) {
    const cardType = this.cardType;
    if (input.product !== PRODUCT || !FINISHES.includes(input.finish)) throw new ProviderRefused("unknown product or finish");
    if (!key) throw new ProviderRefused("idempotency key required");
    const network = input.payNetwork ?? DEFAULT_PAY_NETWORK;
    // pay_currency is always a USDT rail: without it izipay would charge our own account balance instead
    const body = JSON.stringify({ cardholder_email: input.email, card_type: cardType, cardholder_alias: input.cardholderName.slice(0, 50), client_card_ref: input.holderRef, pay_currency: NETWORKS[network].payCurrency });
    const data = await this.post("/cards/issue", body, key);
    const providerCardId = strField(data, "card_id");
    if (!providerCardId) throw new ProviderUnavailable("izipay issue answer has no card_id");
    const invoice = this.invoice(field(data, "payment"), network, null);
    if (!invoice) throw new ProviderUnavailable("izipay issue answer has no payment details");
    return { providerCardId, invoice, blob: { provider: `izipay-${this.mode}`, product: input.product, cardType, finish: input.finish, createdAt: new Date(this.o.now()).toISOString() } };
  }

  async reloadCard(providerCardId: string, amountUsdCents: number, key: string, payNetwork?: PayNetwork) {
    if (!key) throw new ProviderRefused("idempotency key required");
    const network = payNetwork ?? DEFAULT_PAY_NETWORK;
    // the amount goes in as an exact decimal number (no float formatting)
    const body = `{"amount":${centsToUsd(amountUsdCents)},"pay_currency":${JSON.stringify(NETWORKS[network].payCurrency)}}`;
    const data = await this.post(`/cards/${encodeURIComponent(providerCardId)}/topup`, body, key);
    const providerRef = strField(data, "topup_id");
    if (!providerRef) throw new ProviderUnavailable("izipay top-up answer has no topup_id");
    const onCard = cents(field(data, "amount_on_card")) ?? cents(field(field(data, "fees"), "amount_on_card"));
    // izipay's sandbox charges every top-up to the account's test balance, even with a USDT pay_currency: no
    // invoice, already credited. The service decides what that means per mode (SPEC_NOTES N-081).
    if (field(data, "payment") === undefined && strField(data, "funded_from") === "balance") return { providerRef, invoice: null, fundedFromBalance: true };
    const invoice = this.invoice(field(data, "payment"), network, providerRef, onCard);
    if (!invoice) throw new ProviderUnavailable("izipay top-up answer has no payment details");
    return { providerRef, invoice };
  }

  /** The stored invoice from izipay's `payment` object. Null when the deposit details are missing. */
  private invoice(payment: LosslessValue | undefined, asked: PayNetwork, fallbackId: string | null, onCard: number | null = null): Invoice | null {
    const depositAddress = strField(payment, "deposit_address") ?? strField(payment, "pay_address");
    const payAmount = numText(field(payment, "pay_amount"));
    const paymentId = strField(payment, "payment_id") ?? fallbackId;
    if (!depositAddress || payAmount === null || payAmount.startsWith("-") || !paymentId) return null;
    const network = networkOf(strField(payment, "network") ?? strField(payment, "pay_currency")) ?? asked;
    const expires = Date.parse(strField(payment, "expires_at") ?? "");
    return {
      paymentId,
      payAmount,
      payCurrency: strField(payment, "pay_currency") ?? NETWORKS[network].payCurrency,
      depositAddress,
      depositChainId: NETWORKS[network].chainId,
      network,
      ...(onCard !== null ? { amountOnCardUsdCents: onCard } : {}),
      expiresAt: new Date(Number.isNaN(expires) ? this.o.now() + PAYMENT_TTL_MS : expires).toISOString(),
    };
  }

  /** GET /cards/{id}: the card object carries number and CVV; only the fields named here are kept. */
  async cardStatus(providerCardId: string): Promise<ProviderCardState> {
    const data = await this.get(`/cards/${encodeURIComponent(providerCardId)}?live=1`);
    const card = field(data, "card");
    const raw = strField(data, "issue_status") ?? "";
    const last4 = strField(card, "last4") ?? null;
    return {
      issueStatus: (ISSUE_STATUSES as readonly string[]).includes(raw) ? (raw as CardStatus) : "unknown",
      last4: last4 && /^\d{4}$/.test(last4) ? last4 : null,
      balanceUsdCents: cents(field(card, "balance")),
      frozen: bool(field(card, "is_frozen")),
    };
  }

  async getCardBalance(providerCardId: string) {
    const s = await this.cardStatus(providerCardId);
    if (s.balanceUsdCents === null) throw new ProviderRefused("card has no balance yet (not issued)", "CARD_NOT_READY");
    return { balanceUsdCents: s.balanceUsdCents, last4: s.last4 };
  }

  async freezeCard(providerCardId: string): Promise<void> {
    await this.post(`/cards/${encodeURIComponent(providerCardId)}/freeze`, "{}");
  }

  async unfreezeCard(providerCardId: string): Promise<void> {
    await this.post(`/cards/${encodeURIComponent(providerCardId)}/unfreeze`, "{}");
  }

  /** Live read for reveal (spec §7): the caller sends it with no-store and never keeps it. */
  async getCardSecrets(providerCardId: string): Promise<CardSecrets> {
    const data = await this.get(`/cards/${encodeURIComponent(providerCardId)}`);
    const card = field(data, "card");
    const number = strField(card, "number");
    const cvv = strField(card, "cvv");
    const exp = strField(card, "exp");
    if (!card || !number || cvv === undefined || !exp) throw new ProviderRefused("card details are not available (not issued)", "CARD_NOT_READY");
    return { number, exp, cvv, holder: strField(data, "cardholder_alias") ?? "" };
  }

  async listTransactions(providerCardId: string, since: string | null): Promise<ProviderTxn[]> {
    const data = await this.get(`/cards/${encodeURIComponent(providerCardId)}/transactions?limit=200&offset=0`);
    const list = field(data, "transactions");
    const out: ProviderTxn[] = [];
    const after = since ? Date.parse(since) : Number.NEGATIVE_INFINITY;
    for (const t of Array.isArray(list) ? list : []) {
      const amount = cents(field(t, "amount"));
      const id = strField(t, "id");
      // izipay gives "Y-m-d H:i:s" in UTC
      const date = Date.parse(`${(strField(t, "date") ?? "").replace(" ", "T")}Z`);
      if (amount === null || !id || Number.isNaN(date) || date <= after) continue;
      out.push({ id, amountCents: Math.abs(amount), direction: amount < 0 ? "debit" : "credit", currency: (strField(t, "currency") ?? "USD").slice(0, 3).toUpperCase(), merchant: strField(t, "merchant") ?? null, status: (strField(t, "status") ?? "unknown").toLowerCase(), occurredAt: new Date(date).toISOString() });
    }
    return out;
  }

  async provisionAppleGoogleWallet(providerCardId: string): Promise<void> {
    await this.post(`/cards/${encodeURIComponent(providerCardId)}/apple-pay-code`, "{}");
  }

  async refundUnused(providerCardId: string, key: string) {
    if (!key) throw new ProviderRefused("idempotency key required");
    const id = encodeURIComponent(providerCardId);
    let data: LosslessValue;
    try {
      // izipay answers an empty card with 400 BAD_REQUEST ("Card has no balance to return"): read the balance first
      if ((await this.cardStatus(providerCardId)).balanceUsdCents === 0) throw new ProviderRefused("card has no balance", "CARD_EMPTY");
      data = await this.post(`/cards/${id}/return`, `{"amount":"all"}`, key);
    } catch (e) {
      // an empty card has nothing to return: it is still frozen below
      if (!(e instanceof ProviderRefused && e.code === "CARD_EMPTY")) throw e;
      data = { amount_returned: new JsonNumber("0") };
    }
    const pendingReview = strField(data, "status") === "return_pending_review";
    // frozen either way: a return held for izipay's review must not leave the card spendable meanwhile
    await this.freezeCard(providerCardId);
    return { providerRef: `return:${key}`, amountReturnedCents: cents(field(data, "amount_returned")), pendingReview };
  }

  async topupStatus(providerRef: string): Promise<TopupState> {
    const data = await this.get(`/topups/${encodeURIComponent(providerRef)}`);
    const s = strField(data, "status") ?? "";
    return (TOPUP_STATES as readonly string[]).includes(s) ? (s as TopupState) : "unknown";
  }

  /**
   * izipay's sandbox helpers (POST /sandbox/otp, /sandbox/transaction, /sandbox/fund), used by the sandbox check
   * script only. Refused in live. Gives the answer's `data` with any code removed.
   */
  async sandboxPost(path: "/sandbox/otp" | "/sandbox/transaction" | "/sandbox/fund", body: Record<string, string | number>): Promise<Record<string, string>> {
    if (this.mode === "live") throw new ProviderRefused("sandbox only", "SANDBOX_ONLY");
    const data = await this.post(path, JSON.stringify(body));
    const out: Record<string, string> = {};
    for (const k of ["status", "kind", "transaction_id", "decline_reason", "credited_usd", "balance_usd"]) {
      const v = strField(data, k) ?? numText(field(data, k));
      if (v) out[k] = v;
    }
    return out;
  }

  // ---- webhooks (izipay docs: POST/GET /webhooks, DELETE /webhooks/{id} disables) ----------------------------
  /**
   * Registers a webhook. Gives izipay's id and the signing secret, which izipay shows only in this answer: the
   * caller saves it without printing it (scripts/izipay-webhook.ts).
   */
  async registerWebhook(url: string, events: readonly string[]): Promise<{ id: string; signingSecret: string }> {
    const data = await this.post("/webhooks", JSON.stringify({ url, events }));
    const id = strField(data, "webhook_id") ?? numText(field(data, "webhook_id"));
    const signingSecret = strField(data, "signing_secret");
    if (!id || !signingSecret) throw new ProviderUnavailable("izipay webhook answer has no id or signing secret");
    return { id, signingSecret };
  }

  async listWebhooks(): Promise<{ id: string; url: string; events: string[]; active: boolean }[]> {
    const list = field(await this.get("/webhooks"), "webhooks");
    const out: { id: string; url: string; events: string[]; active: boolean }[] = [];
    for (const w of Array.isArray(list) ? list : []) {
      const id = strField(w, "id") ?? numText(field(w, "id"));
      const ev = field(w, "events");
      if (id) out.push({ id, url: strField(w, "url") ?? "", events: Array.isArray(ev) ? ev.filter((e): e is string => typeof e === "string") : [], active: field(w, "is_active") === true || numText(field(w, "is_active")) === "1" });
    }
    return out;
  }

  async disableWebhook(id: string): Promise<void> {
    await this.request("DELETE", `/webhooks/${encodeURIComponent(id)}`);
  }

  async health(): Promise<boolean> {
    return strField(await this.get("/health"), "status") === "ok";
  }

  async sandboxConfirm(paymentId: string): Promise<void> {
    if (this.mode === "live") throw new ProviderRefused("sandbox only", "SANDBOX_ONLY");
    await this.post("/sandbox/confirm", JSON.stringify({ payment_id: paymentId }));
  }
}
