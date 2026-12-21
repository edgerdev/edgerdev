/**
 * Card supplier adapter (spec §3, §4.2 card-adapter, §8 live/mock isolation, §9 idempotency). The izipay HTTP client
 * is in izipay-client.ts; the in-process simulator used in mock mode is in mock-provider.ts.
 *
 * `CardProvider` is the §3 interface. `ProviderClient` wraps one provider for the rest of the code: every write
 * carries `card_operations.id` as its idempotency key, transient failures are retried with backoff, every call
 * spends from the IZIPAY_RATE_BUDGET_PER_MIN budget, and live writes need IZIPAY_LIVE_WRITES=true.
 * `assertCardIsolation` runs at boot: a live key (izpk_live_*) only runs in live mode, a test key (izpk_test_*) only
 * outside it, and mock mode can never reach a real provider (its client talks to the in-process simulator only).
 */
import type { Config } from "../config.js";
import type { CardStatus, Invoice } from "./db.js";
import { IZIPAY_BASE_URL, type PayNetwork } from "./izipay-api.js";

/** mock: in-process izipay simulator, no network. sandbox: izipay with an izpk_test_ key. live: izpk_live_ key. */
export type ProviderMode = "mock" | "sandbox" | "live";

export type Pricing = {
  products: { product: string; issueFeeUsdCents: number; finishes: string[] }[];
  minTopupUsdCents: number;
  maxTopupUsdCents: number;
  maxCardBalanceUsdCents: number;
  /** Top-up fee: a percent of the amount plus a flat network fee (izipay GET /balance pricing). */
  topupFee?: { commissionPct: string; networkFeeUsdCents: Partial<Record<PayNetwork, number>> };
};

export type CardSecrets = { number: string; exp: string; cvv: string; holder: string };

export type ProviderTxn = { id: string; amountCents: number; direction: "credit" | "debit"; currency: string; merchant: string | null; status: string; occurredAt: string };

/** A card's state at the provider, without its secrets (they are dropped while parsing). */
export type ProviderCardState = { issueStatus: CardStatus; last4: string | null; balanceUsdCents: number | null; frozen: boolean };

/** izipay top-up statuses (GET /topups/{id}) plus `pending_payment` (unpaid crypto) and `paid_pending_credit`. */
export type TopupState = "pending_payment" | "paid_pending_credit" | "pending" | "credited" | "expired" | "underpaid" | "failed" | "unknown";

/**
 * The spec §3 interface, mapped to izipay's API in SPEC_NOTES N-065 (method by method). Methods marked required in
 * the spec are required here; the "preferred" ones exist too; the last three serve reconcile and the sandbox.
 */
export interface CardProvider {
  readonly mode: ProviderMode;
  /** Fees, per-card limits (spec §3 last row): GET /balance. */
  getPricing(): Promise<Pricing>;
  /** One reloadable virtual card per user: POST /cards/issue, paid in USDT on `payNetwork` (default TRC-20). */
  createCard(input: { holderRef: string; product: string; email: string; cardholderName: string; finish: string; payNetwork?: PayNetwork }, idempotencyKey: string): Promise<{ providerCardId: string; invoice: Invoice; blob: Record<string, unknown> }>;
  /** Top-up paid in USDT straight to izipay (SPEC_NOTES N-066): POST /cards/{id}/topup. */
  /**
   * `invoice` is null only when izipay took the money from our own account balance instead of giving a USDT
   * invoice (`fundedFromBalance`): what izipay's sandbox does with every top-up (SPEC_NOTES N-081).
   */
  reloadCard(providerCardId: string, amountUsdCents: number, idempotencyKey: string, payNetwork?: PayNetwork): Promise<{ providerRef: string; invoice: Invoice | null; fundedFromBalance?: boolean }>;
  getCardBalance(providerCardId: string): Promise<{ balanceUsdCents: number; last4: string | null }>;
  freezeCard(providerCardId: string): Promise<void>;
  unfreezeCard(providerCardId: string): Promise<void>;
  /** PAN, expiry, CVV, fetched live and never stored (spec §3 "Card secrets", §8): GET /cards/{id}. */
  getCardSecrets(providerCardId: string): Promise<CardSecrets>;
  listTransactions(providerCardId: string, since: string | null): Promise<ProviderTxn[]>;
  /** Arms phone-wallet provisioning (POST /cards/{id}/apple-pay-code); the code arrives as a `card.otp` webhook. */
  provisionAppleGoogleWallet(providerCardId: string): Promise<void>;
  /** Moves the whole card balance back to the account balance (POST /cards/{id}/return), then freezes the card. */
  refundUnused(providerCardId: string, idempotencyKey: string): Promise<{ providerRef: string; amountReturnedCents: number | null; pendingReview: boolean }>;
  /** Issue status of a card, for reconcile when webhooks were missed. */
  cardStatus(providerCardId: string): Promise<ProviderCardState>;
  /** A top-up's status (GET /topups/{id}), for reconcile when webhooks were missed. */
  topupStatus(providerRef: string): Promise<TopupState>;
  /** Sandbox and mock only: marks a crypto payment as paid (POST /sandbox/confirm). Live refuses. */
  sandboxConfirm(paymentId: string): Promise<void>;
}

/** The provider could not be reached or answered 5xx: worth retrying (writes carry an idempotency key). */
export class ProviderUnavailable extends Error {}
/** The provider refused the request (4xx): retrying will not help. `code` is izipay's error code. */
export class ProviderRefused extends Error {
  constructor(
    message: string,
    readonly code = "",
  ) {
    super(message);
  }
}
/** The call budget for this minute is spent, or izipay said 429 (then `retryAfterMs` is its Retry-After). */
export class ProviderBusy extends Error {
  constructor(
    message: string,
    readonly retryAfterMs = 0,
  ) {
    super(message);
  }
}
/** Live mode without IZIPAY_LIVE_WRITES=true: writes are blocked. */
export class LiveWritesOff extends Error {}

/** True for the documented izipay base URL (https, izipay.me, /api/v1): keys are never sent anywhere else. */
export function isIzipayBaseUrl(url: string): boolean {
  return url === IZIPAY_BASE_URL;
}

/** Boot-time live/mock isolation (spec §8). Throws, which stops the server, on a dangerous mix. */
export function assertCardIsolation(config: Config): void {
  const key = config.izipayApiKey;
  const liveKey = key.startsWith("izpk_live_");
  const testKey = key.startsWith("izpk_test_");
  if (key !== "" && !liveKey && !testKey) throw new Error("IZIPAY_API_KEY must start with izpk_test_ or izpk_live_: refusing to start (spec §8)");
  if (liveKey && config.izipayMode !== "live") throw new Error("IZIPAY_API_KEY is a live key but IZIPAY_MODE is not live: refusing to start (spec §8)");
  if (config.izipayMode === "live" && key !== "" && !liveKey) throw new Error("IZIPAY_MODE is live but IZIPAY_API_KEY is not a live key: refusing to start (spec §8)");
  if (config.izipayMode !== "live" && config.izipayLiveWrites) throw new Error(`IZIPAY_LIVE_WRITES=true has no meaning with IZIPAY_MODE=${config.izipayMode}: refusing to start (spec §8)`);
  if (config.izipayMode === "sandbox" && config.cardsEnabled && !testKey) throw new Error("IZIPAY_MODE=sandbox needs an izpk_test_ key in IZIPAY_API_KEY: refusing to start (SPEC_NOTES N-065)");
  if (config.izipayMode !== "mock" && !isIzipayBaseUrl(config.izipayBaseUrl)) throw new Error(`IZIPAY_BASE_URL must be ${IZIPAY_BASE_URL}: refusing to start (SPEC_NOTES N-065)`);
  if (config.izipayApiSecret !== "" && !config.izipayApiSecret.startsWith("izps_")) throw new Error("IZIPAY_API_SECRET must start with izps_: refusing to start (SPEC_NOTES N-065)");
  // a production server never runs the in-process izipay copy, and outside the public testnet it never shows test
  // cards or a stand-in Relay (SPEC_NOTES N-046). The one exception is the public testnet (N-147): NETWORK_MODE=test
  // allows izipay's real sandbox (an izpk_test_ key, checked above) and the Relay stand-in, whose test invoices can
  // never be paid with real money. Live mode cannot reach it: it forces IZIPAY_MODE=live and RELAY_MODE=live.
  if (config.cardsEnabled && config.nodeEnv === "production") {
    const publicTestnet = config.networkMode === "test" && config.izipayMode === "sandbox";
    if (config.izipayMode !== "live" && !publicTestnet) throw new Error(`IZIPAY_MODE=${config.izipayMode} with NODE_ENV=production: refusing to start (SPEC_NOTES N-046)`);
    if (config.relayMode === "stub" && !publicTestnet) throw new Error("RELAY_MODE=stub with NODE_ENV=production: refusing to start (SPEC_NOTES N-046)");
  }
}

const WRITES = new Set(["createCard", "reloadCard", "freezeCard", "unfreezeCard", "provisionAppleGoogleWallet", "refundUnused", "sandboxConfirm"]);

export type ClientOptions = { mode: ProviderMode; liveWrites: boolean; budgetPerMin: number; now: () => number; sleep: (ms: number) => Promise<void>; retries?: number; backoffMs?: number; onBudgetHit?: (system: boolean) => void };

/** Share of the per-minute budget that user-triggered calls can never take: kept for reconcile and retries. */
export const SYSTEM_RESERVE = 0.3;

/**
 * Wraps a provider with the budget, retries and live-write guard. Same method names as CardProvider. The plain
 * methods are for user-triggered calls and stop at the system reserve; `system` (reconcile, retries, balance
 * refresh) may use the whole budget, so no number of signed-in wallets can starve the background work.
 */
export function providerClient(p: CardProvider, o: ClientOptions): CardProvider & { budgetLeft(): number; system: CardProvider } {
  if (p.mode !== o.mode) throw new Error(`provider mode ${p.mode} does not match IZIPAY_MODE ${o.mode} (spec §8)`);
  let windowStart = o.now();
  let used = 0;
  const retries = o.retries ?? 3;
  const backoff = o.backoffMs ?? 250;
  const userCap = Math.max(1, Math.floor(o.budgetPerMin * (1 - SYSTEM_RESERVE)));
  const spend = (system: boolean) => {
    if (o.now() - windowStart >= 60_000) {
      windowStart = o.now();
      used = 0;
    }
    if (used >= (system ? o.budgetPerMin : userCap)) {
      o.onBudgetHit?.(system);
      throw new ProviderBusy("card provider budget for this minute is spent");
    }
    used++;
  };
  const call = async <T>(name: string, fn: () => Promise<T>, system = false): Promise<T> => {
    if (WRITES.has(name) && o.mode === "live" && !o.liveWrites) throw new LiveWritesOff("live writes are off (IZIPAY_LIVE_WRITES)");
    for (let attempt = 0; ; attempt++) {
      spend(system);
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof ProviderUnavailable) || attempt >= retries) throw e;
        await o.sleep(backoff * 2 ** attempt);
      }
    }
  };
  const view = (system: boolean): CardProvider => ({
    mode: p.mode,
    getPricing: () => call("getPricing", () => p.getPricing(), system),
    createCard: (input, key) => call("createCard", () => p.createCard(input, key), system),
    reloadCard: (id, cents, key, net) => call("reloadCard", () => p.reloadCard(id, cents, key, net), system),
    getCardBalance: (id) => call("getCardBalance", () => p.getCardBalance(id), system),
    freezeCard: (id) => call("freezeCard", () => p.freezeCard(id), system),
    unfreezeCard: (id) => call("unfreezeCard", () => p.unfreezeCard(id), system),
    getCardSecrets: (id) => call("getCardSecrets", () => p.getCardSecrets(id), system),
    listTransactions: (id, since) => call("listTransactions", () => p.listTransactions(id, since), system),
    provisionAppleGoogleWallet: (id) => call("provisionAppleGoogleWallet", () => p.provisionAppleGoogleWallet(id), system),
    refundUnused: (id, key) => call("refundUnused", () => p.refundUnused(id, key), system),
    cardStatus: (id) => call("cardStatus", () => p.cardStatus(id), system),
    topupStatus: (id) => call("topupStatus", () => p.topupStatus(id), system),
    sandboxConfirm: (id) => call("sandboxConfirm", () => p.sandboxConfirm(id), system),
  });
  return { ...view(false), system: view(true), budgetLeft: () => Math.max(0, o.budgetPerMin - used) };
}
