/**
 * Card-plane service (spec §4.2, §5, §7): issuance, top-up, Relay reloads, webhook event application and the
 * reconcile tick. Every operation status change goes through `canAdvance` (spec §5) inside a transaction that
 * holds the row lock, so a webhook, the reconcile loop and a user request can never race an operation backwards.
 *
 * Money-path rules kept here:
 * - every provider write uses the operation id as its idempotency key (spec §9);
 * - an operation's invoice is stored once and never regenerated (spec §5);
 * - a relay order's recipient and amount come only from the operation's stored invoice; no input can change them
 *   (spec §8: no admin path can change the destination).
 */
import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { CardTimers } from "../config.js";
import { ProviderBusy, ProviderRefused, ProviderUnavailable, type CardProvider, type Pricing, type ProviderMode } from "./adapter.js";
import type { CardCrypto } from "./crypto.js";
import type { AlertSink } from "../alerts/alerts.js";
import { cardFreezeQueue, cardOperations, cardProfiles, cardProgramState, cards, cardTransactions, cardWebhookEvents, relayOrders, TXN_STATUSES, users, type CardStatus, type Db, type Invoice, type OpStatus } from "./db.js";
import { isAllowedInvoiceUrl } from "./input.js";
import { asDecimalString, field, JsonNumber, parseLossless, strField, type LosslessValue } from "./lossless-json.js";
import { DEFAULT_PAY_NETWORK, NETWORKS, networkOf, PAY_NETWORKS, PHONE_WALLET_CARD_TYPE, toBaseUnits, usdToCents, type PayNetwork } from "./izipay-api.js";
import type { PayerCheck, PayerExpect, PayerResult } from "./payer-check.js";
import { directPaymentStep, validDepositAddress } from "./pay-direct.js";
import { RELAY_ORIGINS, STUB_TARGETS, targetAllowed, TRON_CHAIN_ID, validSender, validTxHash, type RelayClient } from "./relay-client.js";
import type { ScreenEntry, Screener } from "./screening.js";
import { canAdvance, TERMINAL } from "./status.js";

/** Velocity caps (spec §9). Min top-up and max card balance come from the provider's pricing, capped by these. */
export const CARD_LIMITS = Object.freeze({ opsPerDay: 3, usdCentsPerDay: 200_000, unpaidInvoices: 1, minTopupUsdCents: 500, maxCardBalanceUsdCents: 1_000_000 });

/** One card provider (spec §9 program redundancy): A is izipay; B is the backup (a mock until named). */
export type ProviderSlot = {
  key: "a" | "b";
  /** Stored in cards.provider. */
  name: string;
  /** 'name:mode:accountRef': webhooks of this scope only ever match this provider's cards (spec §8). */
  scope: string;
  /** User-triggered calls (stop at the system reserve of the rate budget). */
  client: CardProvider;
  /** Reconcile, retries and balance refresh (may use the whole budget). */
  system: CardProvider;
  /** The card type new cards are ordered as (IZIPAY_CARD_TYPE); used when a card's own type is not known. */
  cardType?: string;
};

export type Op = typeof cardOperations.$inferSelect;
export type Card = typeof cards.$inferSelect;
export type RelayOrder = typeof relayOrders.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A refusal the route turns into an HTTP status. */
export class CardError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** A fixed code the app can switch on (only where the app needs one). */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Answer of the phone-wallet routes while the card type cannot go into Apple Pay or Google Pay (SPEC_NOTES N-079). */
export const PHONE_WALLET_NOT_AVAILABLE = "PHONE_WALLET_NOT_AVAILABLE";

export type ServiceDeps = {
  db: Db;
  providers: { a: ProviderSlot; b?: ProviderSlot };
  relay: RelayClient;
  /** Sanctions and known-exploit screening of reload sources (spec §9). */
  screen?: Screener;
  alert?: AlertSink;
  /** Unmatched events (by provider time, or by arrival when they carry none) are retired after this long. */
  eventRetireMs: number;
  crypto: CardCrypto;
  timers: CardTimers;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  allowedTargets: readonly string[];
  defaultOriginChainId: number;
  /** izipay mode: decides which USDT contract a direct payment step names (live: the real one; test: a stub). */
  payMode?: ProviderMode;
  /**
   * Test modes only: called when the user reports a direct USDT payment, so the mock "sees" it or izipay's sandbox
   * confirms it (POST /sandbox/confirm). Live has none: izipay watches the chain itself.
   */
  simulatePayment?: (recipient: string, amountUsdCents: number, paymentId: string) => Promise<void>;
  /** How long an open operation waits for a webhook before reconcile asks izipay directly (default 5 minutes). */
  pollAfterMs?: number;
  /**
   * On-chain payer check of direct USDT payments (spec §9; SPEC_NOTES N-075): the real sender is read from the chain,
   * screened, and must be proven before izipay's word that the payment arrived moves the operation forward. Live
   * mode refuses direct payments without it.
   */
  payer?: PayerCheck;
  /**
   * Every payment izipay reports must have a proven payer (a verified direct payment, or a screened Relay order);
   * anything else goes to review with a flag. Default: on in live mode.
   */
  requirePayerProof?: boolean;
  log: { warn(msg: string): void };
};

/** Card status rule: `issued` is final; `failed` only moves to `issued` (provider said so). */
function cardCanMove(from: CardStatus, to: CardStatus): boolean {
  if (from === to || from === "issued") return false;
  if (from === "failed") return to === "issued";
  return true;
}

/** Compares two non-negative decimal strings: -1, 0 or 1. */
export function compareDecimal(a: string, b: string): number {
  const [ai = "0", af = ""] = a.split(".");
  const [bi = "0", bf = ""] = b.split(".");
  const ia = ai.replace(/^0+(?=\d)/, "");
  const ib = bi.replace(/^0+(?=\d)/, "");
  if (ia.length !== ib.length) return ia.length < ib.length ? -1 : 1;
  if (ia !== ib) return ia < ib ? -1 : 1;
  const n = Math.max(af.length, bf.length);
  const fa = af.padEnd(n, "0");
  const fb = bf.padEnd(n, "0");
  return fa === fb ? 0 : fa < fb ? -1 : 1;
}

/** Provider pricing is shared by everyone and cached this long, so pricing reads cost one call a minute. */
export const PRICING_CACHE_MS = 60_000;

/** A pending payer check is read again at most this often (chain reads are free but rate-limited). */
export const PAYER_RECHECK_MS = 20_000;
/** Queued card freezes asked again per reconcile pass (oldest first; the rest wait for the next pass). */
export const FREEZE_BATCH = 20;
/** Pause before a refused freeze is asked again: attempts x this, at most FREEZE_RETRY_MAX_MS. */
export const FREEZE_RETRY_STEP_MS = 30_000;
export const FREEZE_RETRY_MAX_MS = 600_000;
/** After this many refused freezes of one card, a red alarm asks a person to freeze it by hand. */
export const FREEZE_ALERT_ATTEMPTS = 10;
/** At most this many pending payer checks are read per reconcile tick. */
export const PAYER_CHECKS_PER_TICK = 5;

export class CardService {
  private readonly pricingCache = new Map<string, { at: number; value: Pricing }>();
  constructor(private readonly d: ServiceDeps) {}

  private get slots(): ProviderSlot[] {
    return this.d.providers.b ? [this.d.providers.a, this.d.providers.b] : [this.d.providers.a];
  }

  /** Every scope this server answers for (reconcile applies each one's events). */
  get scopes(): string[] {
    return this.slots.map((x) => x.scope);
  }

  /** The provider a card belongs to, by its stored scope. */
  private slotFor(card: { providerScope: string }): ProviderSlot {
    const slot = this.slots.find((x) => x.scope === card.providerScope);
    if (!slot) throw new CardError(503, "this card's provider is not available right now");
    return slot;
  }

  /** Postgres answers (monitor). */
  async ping(): Promise<boolean> {
    try {
      await this.d.db.execute(sql`SELECT 1`);
      return true;
    } catch {
      return false;
    }
  }

  /** The BIN switch (spec §9): which provider new cards go to. Changed only by scripts/bin-switch.ts. */
  async programState(): Promise<{ active: "a" | "b"; reason: string; changedAt: Date; providerB: string | null }> {
    const [row] = await this.d.db.select().from(cardProgramState);
    return { active: row?.activeProvider ?? "a", reason: row?.reason ?? "initial", changedAt: row?.changedAt ?? new Date(0), providerB: this.d.providers.b?.name ?? null };
  }

  /** The provider new cards go to now. */
  private async activeSlot(): Promise<ProviderSlot> {
    const { active } = await this.programState();
    const slot = active === "b" ? this.d.providers.b : this.d.providers.a;
    if (!slot) throw new CardError(503, "new cards are paused while the backup card provider is set up");
    return slot;
  }

  /** Provider pricing, cached for PRICING_CACHE_MS per provider. */
  private async providerPricing(slot: ProviderSlot): Promise<Pricing> {
    const c = this.pricingCache.get(slot.key);
    if (c && this.d.now() - c.at < PRICING_CACHE_MS) return c.value;
    const value = await slot.client.getPricing();
    this.pricingCache.set(slot.key, { at: this.d.now(), value });
    return value;
  }

  // ---- users and ownership -----------------------------------------------------------------------------------
  /** The user row for a wallet, created on first use. */
  async userId(address: string): Promise<string> {
    const wallet = address.toLowerCase();
    await this.d.db.insert(users).values({ walletAddress: wallet }).onConflictDoNothing();
    const [row] = await this.d.db.select({ id: users.id }).from(users).where(eq(users.walletAddress, wallet));
    if (!row) throw new Error("user row missing");
    return row.id;
  }

  /** The user row for a wallet, without creating one (read paths write nothing). */
  private async findUserId(address: string): Promise<string | null> {
    const [row] = await this.d.db.select({ id: users.id }).from(users).where(eq(users.walletAddress, address.toLowerCase()));
    return row?.id ?? null;
  }

  /** A card the user owns, or 404. */
  async ownedCard(address: string, cardId: string): Promise<Card> {
    const uid = await this.findUserId(address);
    if (!uid) throw new CardError(404, "card not found");
    const [row] = await this.d.db
      .select({ card: cards })
      .from(cards)
      .innerJoin(cardProfiles, eq(cards.accountId, cardProfiles.id))
      .where(and(eq(cards.id, cardId), eq(cardProfiles.userId, uid)));
    if (!row) throw new CardError(404, "card not found");
    return row.card;
  }

  /** An operation the user owns, or 404. */
  async ownedOp(address: string, opId: string): Promise<Op> {
    const uid = await this.findUserId(address);
    if (!uid) throw new CardError(404, "operation not found");
    const [op] = await this.d.db.select().from(cardOperations).where(and(eq(cardOperations.id, opId), eq(cardOperations.userId, uid)));
    if (!op) throw new CardError(404, "operation not found");
    return op;
  }

  /** Our card id for a provider card id, within one provider scope (webhooks, spec §8). */
  async cardIdForProvider(scope: string, providerCardId: string): Promise<string | null> {
    const [row] = await this.d.db.select({ id: cards.id }).from(cards).where(and(eq(cards.providerScope, scope), eq(cards.providerCardId, providerCardId)));
    return row?.id ?? null;
  }

  async listCards(address: string): Promise<Card[]> {
    const uid = await this.findUserId(address);
    if (!uid) return [];
    const rows = await this.d.db
      .select({ card: cards })
      .from(cards)
      .innerJoin(cardProfiles, eq(cards.accountId, cardProfiles.id))
      .where(eq(cardProfiles.userId, uid))
      .orderBy(desc(cards.createdAt));
    return rows.map((r) => r.card);
  }

  async operationView(address: string, opId: string): Promise<{ operation: Op; relayOrder: RelayOrder | null }> {
    const operation = await this.ownedOp(address, opId);
    const [relayOrder] = await this.d.db.select().from(relayOrders).where(eq(relayOrders.operationId, opId)).orderBy(desc(relayOrders.createdAt)).limit(1);
    return { operation, relayOrder: relayOrder ?? null };
  }

  async transactions(address: string, cardId: string, before: Date | null, limit: number) {
    const card = await this.ownedCard(address, cardId);
    return this.d.db
      .select()
      .from(cardTransactions)
      .where(before ? and(eq(cardTransactions.cardId, card.id), lt(cardTransactions.occurredAt, before)) : eq(cardTransactions.cardId, card.id))
      .orderBy(desc(cardTransactions.occurredAt))
      .limit(limit);
  }

  // ---- issuance and top-up -----------------------------------------------------------------------------------
  /**
   * Creation times from the service clock, the same clock the daily caps read (a database default would mix two
   * clocks: the caps then drift whenever they differ).
   */
  private stamps(): { createdAt: Date; updatedAt: Date } {
    const t = new Date(this.d.now());
    return { createdAt: t, updatedAt: t };
  }

  /** Spec §9 velocity caps, checked under the user's lock: 3 operations and $2,000 a day, 1 unpaid invoice. */
  private async checkVelocity(tx: Tx, uid: string, amountUsdCents: number): Promise<void> {
    const since = new Date(this.d.now() - 86_400_000);
    const [day] = await tx
      .select({ n: sql<number>`count(*)::int`, cents: sql<string>`coalesce(sum(${cardOperations.amountUsdCents}), 0)::bigint` })
      .from(cardOperations)
      .where(and(eq(cardOperations.userId, uid), sql`${cardOperations.createdAt} > ${since}`, notInArray(cardOperations.status, ["failed", "expired"])));
    const [open] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(cardOperations)
      .where(and(eq(cardOperations.userId, uid), inArray(cardOperations.status, ["created", "submitting", "awaiting_payment"])));
    if ((open?.n ?? 0) >= CARD_LIMITS.unpaidInvoices) throw new CardError(409, "finish or let the open payment expire first");
    if ((day?.n ?? 0) >= CARD_LIMITS.opsPerDay) throw new CardError(429, "daily operation limit reached");
    if (Number(day?.cents ?? 0) + amountUsdCents > CARD_LIMITS.usdCentsPerDay) throw new CardError(429, "daily amount limit reached");
  }

  /** Starts an issuance: card row (pending_payment) and operation (created), then asks the provider. */
  async issue(address: string, input: { product: string; email: string; cardholderName: string; finish: string; payNetwork?: PayNetwork }): Promise<{ operation: Op; card: Card }> {
    const slot = await this.activeSlot();
    const pricing = await this.providerPricing(slot).catch((e: unknown) => this.providerFailure(e));
    const product = pricing.products.find((p) => p.product === input.product);
    if (!product?.finishes.includes(input.finish)) throw new CardError(400, "unknown product or finish");
    const uid = await this.userId(address);
    const holderRef = `hr_${randomBytes(12).toString("hex")}`;
    const { op, card } = await this.d.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cards:${uid}`}))`);
      await this.checkVelocity(tx, uid, product.issueFeeUsdCents);
      let [profile] = await tx.select().from(cardProfiles).where(and(eq(cardProfiles.userId, uid), eq(cardProfiles.provider, slot.name)));
      if (!profile) {
        [profile] = await tx
          .insert(cardProfiles)
          .values({ userId: uid, provider: slot.name, providerProfileRef: this.d.crypto.seal(holderRef, `profile:${uid}`).toString("base64") })
          .returning();
      }
      if (!profile) throw new Error("profile insert failed");
      const [card] = await tx
        .insert(cards)
        .values({ accountId: profile.id, provider: slot.name, providerScope: slot.scope, clientCardRef: holderRef, product: input.product, status: "pending_payment", finish: input.finish, balanceUsdCents: 0 })
        .returning();
      if (!card) throw new Error("card insert failed");
      // the email and display name (the only cardholder fields, spec §8) stay sealed on the card row until the
      // provider accepts the order, so a retry after an outage sends the same details; then the provider blob
      // replaces them
      const sealed = this.d.crypto.seal(JSON.stringify({ email: input.email, cardholderName: input.cardholderName }), `holder:${card.id}`);
      await tx.update(cards).set({ cardDataEnc: sealed }).where(eq(cards.id, card.id));
      const [op] = await tx.insert(cardOperations).values({ userId: uid, cardId: card.id, kind: "issuance", status: "created", amountUsdCents: product.issueFeeUsdCents, payNetwork: input.payNetwork ?? null, ...this.stamps() }).returning();
      if (!op) throw new Error("operation insert failed");
      return { op, card };
    });
    // email and name go to the provider only; they are never stored (spec §8: no KYC fields)
    const submitted = await this.submit(op.id);
    const [fresh] = await this.d.db.select().from(cards).where(eq(cards.id, card.id));
    return { operation: submitted, card: fresh ?? card };
  }

  /** Starts a top-up on an issued card. */
  async topup(address: string, cardId: string, amountUsdCents: number, payNetwork?: PayNetwork): Promise<Op> {
    const card = await this.ownedCard(address, cardId);
    if (card.status !== "issued" || !card.providerCardId) throw new CardError(409, "the card is not issued yet");
    const slot = this.slotFor(card);
    const pricing = await this.providerPricing(slot).catch((e: unknown) => this.providerFailure(e));
    const min = Math.max(pricing.minTopupUsdCents, CARD_LIMITS.minTopupUsdCents);
    const max = Math.min(pricing.maxTopupUsdCents, CARD_LIMITS.usdCentsPerDay);
    if (!Number.isInteger(amountUsdCents) || amountUsdCents < min || amountUsdCents > max) {
      throw new CardError(400, `amount must be between ${String(min)} and ${String(max)} cents`);
    }
    const maxBalance = Math.min(pricing.maxCardBalanceUsdCents, CARD_LIMITS.maxCardBalanceUsdCents);
    const readAt = new Date(this.d.now());
    const balance = await this.currentBalance(slot, card);
    const uid = await this.userId(address);
    const op = await this.d.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cards:${uid}`}))`);
      // spec §9 balance cap: the balance plus top-ups already paid but not yet credited (SPEC_NOTES N-058)
      if (balance + (await this.paidNotCredited(tx, card.id, readAt)) + amountUsdCents > maxBalance) throw new CardError(400, "this top-up would pass the card balance limit");
      await this.checkVelocity(tx, uid, amountUsdCents);
      const [row] = await tx.insert(cardOperations).values({ userId: uid, cardId: card.id, kind: "topup", status: "created", amountUsdCents, payNetwork: payNetwork ?? null, ...this.stamps() }).returning();
      if (!row) throw new Error("operation insert failed");
      return row;
    });
    return this.submit(op.id);
  }

  /**
   * Top-ups on this card that are paid but not yet credited (SPEC_NOTES N-058): the provider saw the payment
   * (processing), the operation went to review, or the user's Relay deposit was reported or delivered while the
   * operation still waits for the provider. Read under the user's lock, so two top-ups cannot both slip under the cap.
   * Also counted: top-ups that completed after the balance was read (`since`), which that balance may not show yet.
   */
  private async paidNotCredited(tx: Tx, cardId: string, since: Date): Promise<number> {
    const r = await tx.execute<{ n: string | null }>(sql`
      SELECT COALESCE(SUM(o.amount_usd_cents), 0)::text AS n FROM card_operations o
      WHERE o.card_id = ${cardId} AND o.kind = 'topup'
        AND (o.status IN ('processing', 'review')
          OR (o.status = 'completed' AND o.updated_at >= ${since})
          OR (o.status = 'awaiting_payment' AND EXISTS (
            SELECT 1 FROM relay_orders r WHERE r.operation_id = o.id AND r.status IN ('submitted', 'delivered'))))`);
    return Number(r.rows[0]?.n ?? 0);
  }

  /**
   * The card balance for the spec §9 cap: fresh from the provider; the stored balance only when the provider is
   * down (logged). A spent rate budget refuses the top-up for now instead.
   */
  private async currentBalance(slot: ProviderSlot, card: Card): Promise<number> {
    try {
      const b = await slot.client.getCardBalance(card.providerCardId ?? "");
      await this.d.db.update(cards).set({ balanceUsdCents: b.balanceUsdCents }).where(eq(cards.id, card.id));
      return b.balanceUsdCents;
    } catch (e) {
      // a spent rate budget is not "down": the user tries again next minute (SPEC_NOTES N-048)
      if (e instanceof ProviderBusy) throw new CardError(503, "the card provider is busy: try again in a minute");
      if (!(e instanceof ProviderUnavailable)) throw e;
      // a stored balance that is known to be stale (a credit landed since) cannot hold the cap: refuse for now
      if (card.balanceRefreshPending) throw new CardError(503, "the card provider is not answering: try again later");
      this.d.log.warn(`card ${card.id}: provider not answering, top-up cap checked against the stored balance`);
      return card.balanceUsdCents ?? 0;
    }
  }

  /**
   * Moves a created or submitting operation to awaiting_payment by asking the provider for its invoice. Fine to
   * repeat: the provider call carries the operation id as idempotency key and the invoice is stored only once.
   * For an issuance the cardholder details are read from the sealed copy on the card row.
   */
  async submit(opId: string, system = false): Promise<Op> {
    const op = await this.d.db.transaction(async (tx) => {
      const cur = await this.lockOp(tx, opId);
      if (cur.status === "created") return this.move(tx, cur, "submitting", false);
      return cur;
    });
    if (op.status !== "submitting" || op.invoice) return op;
    let invoice: Invoice | null;
    let providerCardId: string | null = null;
    let providerTopupId: string | null = null;
    let blob: Record<string, unknown> | null = null;
    try {
      const [card] = await this.d.db.select().from(cards).where(eq(cards.id, op.cardId ?? ""));
      if (!card) throw new Error("operation card missing");
      const slot = this.slotFor(card);
      const provider = system ? slot.system : slot.client;
      if (op.kind === "issuance") {
        if (!card.cardDataEnc) throw new ProviderRefused("cardholder details missing");
        const holder = JSON.parse(this.d.crypto.open(card.cardDataEnc, `holder:${card.id}`).toString("utf8")) as { email: string; cardholderName: string };
        const r = await provider.createCard({ holderRef: card.clientCardRef ?? "", product: card.product, email: holder.email, cardholderName: holder.cardholderName, finish: card.finish ?? "", payNetwork: op.payNetwork ?? DEFAULT_PAY_NETWORK }, op.id);
        invoice = r.invoice;
        providerCardId = r.providerCardId;
        blob = r.blob;
      } else {
        if (!card.providerCardId) throw new Error("top-up card missing");
        const r = await provider.reloadCard(card.providerCardId, op.amountUsdCents, op.id, op.payNetwork ?? DEFAULT_PAY_NETWORK);
        if (r.invoice === null) return await this.fundedFromBalance(op.id, r.providerRef);
        invoice = r.invoice;
        providerTopupId = r.providerRef;
      }
    } catch (e) {
      // izipay holds a top-up for review (up to 24 hours): so does the operation (SPEC_NOTES N-065)
      if (e instanceof ProviderRefused && e.code === "TOPUP_PENDING_REVIEW") return this.moveById(op.id, "review", true);
      if (e instanceof ProviderRefused) return this.failOp(op.id, false);
      if (e instanceof ProviderUnavailable || e instanceof ProviderBusy) return op; // reconcile retries
      if (e instanceof CardError && e.status === 503) return op; // provider not configured now: reconcile retries
      throw e;
    }
    // the deposit address must match the network izipay named; any invoice URL must be on the allowlist (spec §8)
    const net = networkOf(invoice.network);
    // izipay's sandbox hands out placeholder deposit addresses that are not real chain addresses (a 32-character
    // "T..." on TRC-20); in sandbox mode only, such an invoice is kept: its payment is confirmed by izipay's sandbox,
    // never sent on chain (SPEC_NOTES N-081). Mock and live keep the full address check.
    const placeholder = this.d.payMode === "sandbox" && !!net && !!invoice.depositAddress && !validDepositAddress(net, invoice.depositAddress);
    const bad = !net || !invoice.depositAddress || (!placeholder && !validDepositAddress(net, invoice.depositAddress)) || (invoice.invoiceUrl !== undefined && !isAllowedInvoiceUrl(invoice.invoiceUrl));
    return this.d.db.transaction(async (tx) => {
      const cur = await this.lockOp(tx, op.id);
      if (cur.invoice) return cur; // stored by an earlier attempt: never regenerated
      if (bad) {
        this.d.log.warn(`card operation ${cur.id}: provider invoice refused (URL or deposit address not allowed)`);
        if (cur.cardId && cur.kind === "issuance") await this.moveCard(tx, cur.cardId, "failed");
        return this.move(tx, cur, "failed", false);
      }
      await tx.update(cardOperations).set({ invoice, providerPaymentId: invoice.paymentId, providerTopupId, updatedAt: new Date(this.d.now()) }).where(eq(cardOperations.id, cur.id));
      if (providerCardId && cur.cardId) {
        await tx.update(cards).set({ providerCardId }).where(and(eq(cards.id, cur.cardId), isNull(cards.providerCardId)));
        await tx
          .update(cards)
          .set({ cardDataEnc: blob ? this.d.crypto.seal(JSON.stringify(blob), `card:${cur.cardId}`) : null })
          .where(eq(cards.id, cur.cardId));
      }
      return this.move(tx, { ...cur, invoice }, "awaiting_payment", false);
    });
  }

  /**
   * izipay took a top-up from our own account balance instead of giving a USDT invoice (SPEC_NOTES N-081).
   * - Test modes (izipay's sandbox does this for every top-up, with test dollars): the top-up counts as paid and
   *   izipay's topup.completed webhook completes it, as for a paid invoice.
   * - Live (never expected: we always send a USDT pay_currency): the user paid nothing and our money was spent, so
   *   the operation is flagged and goes to review, the card is frozen, and a red alarm goes out.
   */
  private async fundedFromBalance(opId: string, providerTopupId: string): Promise<Op> {
    const live = this.d.payMode === "live";
    const op = await this.d.db.transaction(async (tx) => {
      const cur = await this.lockOp(tx, opId);
      if (cur.invoice || cur.providerTopupId) return cur; // stored by an earlier attempt
      await tx.update(cardOperations).set({ providerTopupId, updatedAt: new Date(this.d.now()) }).where(eq(cardOperations.id, cur.id));
      if (!live) return this.move(tx, { ...cur, providerTopupId }, "processing", true);
      await this.setFlag(tx, cur.id, "izipay charged our account balance, not a user payment");
      await this.queueFreeze(tx, cur.id, "freeze after a top-up izipay charged to our balance");
      return this.move(tx, { ...cur, providerTopupId }, "review", true);
    });
    if (live && op.status === "review") {
      await this.drainFreezes();
      this.d.alert?.event(
        "topup-charged-to-our-balance",
        { what: "izipay took a top-up from our own izipay balance instead of giving the user an invoice. The card is being frozen.", where: `card operation ${op.id.slice(0, 8)}`, action: "Dev checks now with izipay; the user has not paid. Tell the owner." },
        "red",
      );
    }
    return op;
  }

  // ---- pricing, reveal, phone wallet -------------------------------------------------------------------------
  /** Products and fees from the provider, with the spec §9 caps applied. */
  async pricing() {
    const p = await this.providerPricing(await this.activeSlot());
    return {
      products: p.products,
      minTopupUsdCents: Math.max(p.minTopupUsdCents, CARD_LIMITS.minTopupUsdCents),
      maxTopupUsdCents: Math.min(p.maxTopupUsdCents, CARD_LIMITS.usdCentsPerDay),
      maxCardBalanceUsdCents: Math.min(p.maxCardBalanceUsdCents, CARD_LIMITS.maxCardBalanceUsdCents),
      // izipay's top-up fees: a percentage plus a flat fee per USDT network; the card gets the amount minus both
      ...(p.topupFee ? { topupFee: p.topupFee } : {}),
      payNetworks: PAY_NETWORKS,
      defaultPayNetwork: DEFAULT_PAY_NETWORK,
    };
  }

  /** PAN, expiry, CVV, fetched live from the provider (spec §7 reveal). Nothing here stores or logs them. */
  async reveal(address: string, cardId: string) {
    const card = await this.ownedCard(address, cardId);
    if (card.status !== "issued" || !card.providerCardId) throw new CardError(409, "the card is not issued yet");
    return this.slotFor(card).client.getCardSecrets(card.providerCardId);
  }

  /**
   * One-tap freeze and unfreeze (spec §3; SPEC_NOTES N-063). The provider is asked first; the stored mirror follows
   * only when the provider accepted.
   */
  async setFrozen(address: string, cardId: string, frozen: boolean): Promise<Card> {
    const card = await this.ownedCard(address, cardId);
    if (card.status !== "issued" || !card.providerCardId) throw new CardError(409, "the card is not issued yet");
    const client = this.slotFor(card).client;
    await (frozen ? client.freezeCard(card.providerCardId) : client.unfreezeCard(card.providerCardId)).catch((e: unknown) => this.providerFailure(e));
    const [row] = await this.d.db.update(cards).set({ frozen }).where(eq(cards.id, card.id)).returning();
    return row ?? { ...card, frozen };
  }

  /**
   * Operator balance return (spec §3 `refundUnused`: closing a card gives its balance back; SPEC_NOTES N-083). There
   * is no user route: spec §6 lists none, and paying the money on from our izipay balance to the user's wallet is
   * still a question for izipay (N-073 (4)), so a person runs scripts/card-return.ts. The provider freezes the card
   * after the return; the card.returned webhook writes the line in the card's history.
   */
  async returnBalance(cardId: string, key: string): Promise<{ amountReturnedCents: number | null; pendingReview: boolean }> {
    const [card] = await this.d.db.select().from(cards).where(eq(cards.id, cardId));
    if (!card) throw new CardError(404, "card not found");
    if (card.status !== "issued" || !card.providerCardId) throw new CardError(409, "the card is not issued");
    const r = await this.slotFor(card).system.refundUnused(card.providerCardId, key).catch((e: unknown) => this.providerFailure(e));
    await this.d.db.update(cards).set({ frozen: true, balanceRefreshPending: true }).where(eq(cards.id, card.id));
    this.d.alert?.event("card-balance-returned", {
      what: r.pendingReview ? "A card balance return is held for the card provider's review; the card is frozen." : "A card balance went back to our card-provider account; the card is frozen.",
      where: `card ${card.id.slice(0, 8)}`,
      action: "Dev pays the amount to the wallet the user confirms, by hand, until the payout steps are confirmed.",
    });
    return { amountReturnedCents: r.amountReturnedCents, pendingReview: r.pendingReview };
  }

  /** Asks the provider to start phone-wallet provisioning; the code comes back as a card.otp webhook. */
  async provisionWallet(card: Card): Promise<void> {
    if (!card.providerCardId) throw new CardError(409, "the card is not issued yet");
    this.assertPhoneWallet(card);
    await this.slotFor(card).client.provisionAppleGoogleWallet(card.providerCardId);
  }

  /**
   * Only izipay's Apple Pay card type goes into a phone wallet (SPEC_NOTES N-079): said before any window opens.
   * A card whose own type is not known counts as the type new cards are ordered as.
   */
  assertPhoneWallet(card: Card): void {
    if (this.phoneWalletReady(card)) return;
    throw new CardError(409, "Apple Pay and Google Pay are not available yet for this card. The card works for online payments meanwhile.", PHONE_WALLET_NOT_AVAILABLE);
  }

  /** True when this card's type can go into Apple Pay or Google Pay. */
  phoneWalletReady(card: Card): boolean {
    const type = this.cardTypeOf(card) ?? this.slotFor(card).cardType ?? null;
    return type === PHONE_WALLET_CARD_TYPE;
  }

  /** The provider card type stored when the card was ordered (sealed with the card), or null when not known. */
  private cardTypeOf(card: Card): string | null {
    if (!card.cardDataEnc || !card.providerCardId) return null;
    try {
      const blob = JSON.parse(this.d.crypto.open(card.cardDataEnc, `card:${card.id}`).toString("utf8")) as { cardType?: unknown };
      return typeof blob.cardType === "string" ? blob.cardType : null;
    } catch {
      return null;
    }
  }

  // ---- paying izipay (spec §7; SPEC_NOTES N-066) -------------------------------------------------------------
  /**
   * POST /card-operations/:id/relay-quote. Recipient, network and amount come from the stored invoice only.
   * - USDT on the invoice's own network: a direct order, one USDT transfer to izipay's deposit address (no Relay).
   * - Anything else accepted (another chain, or USDC): Relay converts it into that exact USDT at that address.
   */
  async relayQuote(address: string, opId: string, body: { originChainId?: unknown; currency?: unknown; sender?: unknown }): Promise<RelayOrder> {
    if (this.d.allowedTargets.length === 0) throw new CardError(503, "payment targets are not configured");
    const op = await this.ownedOp(address, opId);
    const invoice = op.invoice;
    const network = networkOf(invoice?.network);
    if (op.status !== "awaiting_payment" || !invoice?.depositAddress || !network) throw new CardError(409, "this operation is not waiting for payment");
    const targetChain = NETWORKS[network].chainId;
    const originChainId = body.originChainId === undefined ? this.d.defaultOriginChainId : Number(body.originChainId);
    const allowed = RELAY_ORIGINS[originChainId];
    if (!allowed) throw new CardError(400, "origin chain not supported");
    const currency = body.currency === undefined ? "USDT" : body.currency;
    if (currency !== "USDT" && currency !== "USDC") throw new CardError(400, "currency must be USDT or USDC");
    if (!allowed.includes(currency)) throw new CardError(400, `${currency} is not accepted from that chain`);
    if (typeof body.sender !== "string" || !validSender(originChainId, body.sender)) throw new CardError(400, "sender address does not match the origin chain");
    await this.screenOrRefuse(address, originChainId, body.sender, `quote for operation ${op.id}`);
    const inFlight = await this.d.db.select().from(relayOrders).where(and(eq(relayOrders.operationId, op.id), eq(relayOrders.status, "submitted")));
    if (inFlight.length) throw new CardError(409, "a payment for this operation is already on its way");

    const direct = originChainId === targetChain && currency === "USDT";
    // izipay accepts a transfer from any wallet: the real payer is read from the chain and screened before the
    // payment counts (SPEC_NOTES N-075). Without that check, live mode keeps direct payments off (N-074).
    if (direct && this.d.payMode === "live" && !this.d.payer) throw new CardError(503, "direct USDT payment is not open yet: pay through Relay");
    let steps: RelayOrder["steps"];
    let providerOrderId: string | null = null;
    let expiresAt: number;
    if (direct) {
      // the live USDT contract only in live mode; test modes name a stub contract, so no real token can pay a test invoice
      const token = this.directToken(network);
      const step = directPaymentStep(network, invoice.depositAddress, invoice.payAmount, token);
      // izipay's sandbox placeholder address: nothing to sign; reporting the payment has izipay's sandbox confirm it
      const sandboxPlaceholder = this.d.payMode === "sandbox" && !validDepositAddress(network, invoice.depositAddress);
      if (!step && !sandboxPlaceholder) throw new CardError(502, "the payment amount or address cannot be paid exactly");
      steps = step ? [step] : [];
      expiresAt = Date.parse(invoice.expiresAt);
    } else {
      const quote = await this.d.relay
        .quote({ originChainId, currency, sender: body.sender, recipient: invoice.depositAddress, recipientChainId: targetChain, recipientCurrency: "USDT", payAmount: invoice.payAmount, amountUsdCents: op.amountUsdCents })
        .catch(() => {
          throw new CardError(502, "Relay did not answer");
        });
      steps = quote.steps;
      providerOrderId = quote.providerOrderId;
      // a Relay quote never outlives the invoice it pays
      expiresAt = Math.min(quote.expiresAt, Date.parse(invoice.expiresAt));
    }
    for (const s of steps) if (!targetAllowed(this.d.allowedTargets, s.to)) throw new CardError(502, "the payment uses a contract that is not on the allowlist");
    return this.d.db.transaction(async (tx) => {
      const cur = await this.lockOp(tx, op.id);
      if (cur.status !== "awaiting_payment" || cur.invoice?.depositAddress !== invoice.depositAddress) throw new CardError(409, "this operation is not waiting for payment");
      // an older unpaid quote is replaced by the new one
      await tx.update(relayOrders).set({ status: "expired", updatedAt: new Date(this.d.now()) }).where(and(eq(relayOrders.operationId, cur.id), eq(relayOrders.status, "quoted")));
      const [order] = await tx
        .insert(relayOrders)
        .values({
          operationId: cur.id,
          status: "quoted",
          route: direct ? "direct" : "relay",
          originChainId,
          originCurrency: currency,
          sender: body.sender as string,
          recipient: invoice.depositAddress ?? "",
          amountUsdCents: cur.amountUsdCents,
          steps,
          txHashes: {},
          providerOrderId,
          expiresAt: new Date(expiresAt),
        })
        .returning();
      if (!order) throw new Error("relay order insert failed");
      return order;
    });
  }

  /** POST /relay-orders/:id/submitted: waits up to txVisibleWaitMs for the reported transaction to appear. */
  async relaySubmitted(address: string, orderId: string, body: { step?: unknown; txHash?: unknown }): Promise<RelayOrder> {
    const uid = (await this.findUserId(address)) ?? "00000000-0000-0000-0000-000000000000";
    const [row] = await this.d.db
      .select({ order: relayOrders })
      .from(relayOrders)
      .innerJoin(cardOperations, eq(relayOrders.operationId, cardOperations.id))
      .where(and(eq(relayOrders.id, orderId), eq(cardOperations.userId, uid)));
    if (!row) throw new CardError(404, "relay order not found");
    const order = row.order;
    const step = body.step;
    if (step !== "approve" && step !== "deposit") throw new CardError(400, "step must be approve or deposit");
    if (order.route === "direct" && step !== "deposit") throw new CardError(400, "a direct USDT payment has one step: deposit");
    if (typeof body.txHash !== "string" || !validTxHash(order.originChainId, body.txHash)) throw new CardError(400, "txHash does not match the origin chain");
    const hash = body.txHash;
    if (order.txHashes[step]?.toLowerCase() === hash.toLowerCase()) return order;
    if (order.txHashes[step]) throw new CardError(409, `a ${step} transaction was already reported`);
    if (order.status !== "quoted" && !(order.status === "submitted" && step === "approve")) throw new CardError(409, `this relay order is ${order.status}`);
    if (order.expiresAt.getTime() < this.d.now() && order.status === "quoted") throw new CardError(409, "this quote has expired: ask for a new one");
    // a direct payment is read on its chain first: wrong token, destination or amount is refused, and once final its
    // real sender and signer are screened too, not only the address the user named (SPEC_NOTES N-075)
    if (order.route === "direct") {
      // one chain transaction pays one direct payment: an old transfer can never vouch for a new one (N-075)
      const norm = hash.replace(/^0x/i, "").toLowerCase();
      const [used] = await this.d.db
        .select({ id: relayOrders.id })
        .from(relayOrders)
        .where(and(eq(relayOrders.route, "direct"), sql`lower(regexp_replace(${relayOrders.txHashes}->>'deposit', '^0x', '')) = ${norm}`));
      if (used && used.id !== order.id) throw new CardError(409, "this transaction was already reported for another payment");
    }
    const chain = order.route === "direct" && this.d.payer ? await this.readPayer(order, hash) : null;
    const paidBy = chain?.status === "confirmed" ? chain.sender : null;
    const onChain = chain?.status === "confirmed" ? [chain.sender, chain.signer, ...(chain.others ?? [])] : [];
    if (step === "deposit") {
      // spec §9: screened again before the fill; a hit blocks it and the order is refunded at the deadline
      const hit = await this.screenHit(address, order.originChainId, order.sender, onChain);
      if (hit && order.route === "direct") {
        // a direct transfer is already on its way to izipay: nothing can be pulled back on chain. The order is
        // blocked, the operation goes to review with a flag, the card is frozen, and a person sends the money back
        // (SPEC_NOTES N-066, N-076)
        await this.d.db
          .update(relayOrders)
          .set({ status: "blocked", blockedReason: `screening: ${hit}`, txHashes: { ...order.txHashes, deposit: hash }, ...(this.d.payer ? { payerStatus: "flagged" as const, payerAddress: paidBy, payerCheckedAt: new Date(this.d.now()) } : {}), updatedAt: new Date(this.d.now()) })
          .where(and(eq(relayOrders.id, order.id), eq(relayOrders.status, "quoted")))
          .catch((e: unknown) => {
            if ((e as { code?: string }).code === "23505" || (e as { cause?: { code?: string } }).cause?.code === "23505") throw new CardError(409, "this transaction was already reported for another payment");
            throw e;
          });
        await this.setFlag(this.d.db, order.operationId, `screening: ${hit}`);
        await this.moveById(order.operationId, "review", false);
        await this.freezeNow(order.operationId, "freeze after screening hit");
        this.d.alert?.event("screening-hit", { what: `A direct USDT payment was reported from an address on the ${hit} list.`, where: `relay order ${order.id.slice(0, 8)}`, action: "Dev checks. The operation is in review and the card is frozen; return the money by hand if it arrives." });
        throw new CardError(403, "this payment cannot be accepted; support will contact you");
      }
      if (hit) {
        await this.setFlag(this.d.db, order.operationId, `screening: ${hit}`);
        await this.d.db.update(relayOrders).set({ status: "blocked", blockedReason: `screening: ${hit}`, updatedAt: new Date(this.d.now()) }).where(and(eq(relayOrders.id, order.id), inArray(relayOrders.status, ["quoted", "submitted"])));
        this.d.alert?.event("screening-hit", { what: `A reload was blocked: an address matched the ${hit} list.`, where: `relay order ${order.id.slice(0, 8)}`, action: "Dev checks. The reload is refunded at its deadline." });
        throw new CardError(403, "this reload cannot be completed; it will be refunded");
      }
    }
    // a direct payment goes to izipay, not Relay: izipay's own events say when it arrived (topup.paid, card.paid)
    const deadline = this.d.now() + this.d.timers.txVisibleWaitMs;
    for (; order.route === "relay"; ) {
      const seen = await this.d.relay.isTxVisible(order.originChainId, hash, order.providerOrderId ?? "", step).catch(() => false);
      if (seen) break;
      if (this.d.now() >= deadline) throw new CardError(409, "the transaction is not visible yet: report it again in a moment");
      await this.d.sleep(Math.min(this.d.timers.txVisiblePollMs, Math.max(1, deadline - this.d.now())));
    }
    return this.d.db.transaction(async (tx) => {
      const [cur] = await tx.select().from(relayOrders).where(eq(relayOrders.id, order.id)).for("update");
      if (!cur) throw new CardError(404, "relay order not found");
      if (cur.txHashes[step]) {
        if (cur.txHashes[step].toLowerCase() === hash.toLowerCase()) return cur;
        throw new CardError(409, `a ${step} transaction was already reported`);
      }
      // the order may have expired or been replaced while we waited for the transaction to show up
      if (cur.status !== "quoted" && !(cur.status === "submitted" && step === "approve")) throw new CardError(409, `this relay order is ${cur.status}`);
      const now = new Date(this.d.now());
      const next = step === "deposit" ? { status: "submitted" as const, submittedAt: now } : {};
      // final and screened clear above: verified now; otherwise reconcile reads it again until it is final
      const payer = chain ? { payerStatus: chain.status === "confirmed" ? ("verified" as const) : ("pending" as const), payerAddress: paidBy, payerCheckedAt: now } : {};
      const [updated] = await tx
        .update(relayOrders)
        .set({ txHashes: { ...cur.txHashes, [step]: hash }, updatedAt: now, ...next, ...payer })
        .where(eq(relayOrders.id, cur.id))
        .returning();
      if (!updated) throw new Error("relay order update failed");
      return updated;
    }).catch((e: unknown) => {
      // two payments reporting the same transaction at once: the unique index lets only one through (migration 0005)
      if ((e as { code?: string }).code === "23505" || (e as { cause?: { code?: string } }).cause?.code === "23505") throw new CardError(409, "this transaction was already reported for another payment");
      throw e;
    }).then(async (updated) => {
      if (updated.route === "direct" && step === "deposit" && this.d.simulatePayment) {
        const [op] = await this.d.db.select({ invoice: cardOperations.invoice }).from(cardOperations).where(eq(cardOperations.id, updated.operationId));
        await this.d.simulatePayment(updated.recipient, updated.amountUsdCents, op?.invoice?.paymentId ?? "").catch((e: unknown) => this.d.log.warn(`test-mode payment for relay order ${updated.id}: ${(e as Error).message}`));
      }
      return updated;
    });
  }

  /** Screens the signed-in wallet, the reload sender and any addresses read from the chain. Gives the list's name, or null. */
  private async screenHit(wallet: string, chainId: number, sender: string, onChain: readonly string[] = []): Promise<string | null> {
    if (!this.d.screen) return null;
    const kind = chainId === TRON_CHAIN_ID ? "tron" : "evm";
    const entries: ScreenEntry[] = [{ chain: "evm", address: wallet }, { chain: kind, address: sender }];
    for (const a of onChain) if (a && !entries.some((x) => x.address.toLowerCase() === a.toLowerCase())) entries.push({ chain: kind, address: a });
    const r = await this.d.screen.check(entries);
    if (r.status === "unavailable") throw new CardError(503, "reload screening is not available right now");
    return r.status === "hit" ? r.source : null;
  }

  private async screenOrRefuse(wallet: string, chainId: number, sender: string, where: string): Promise<void> {
    const hit = await this.screenHit(wallet, chainId, sender);
    if (!hit) return;
    this.d.alert?.event("screening-hit", { what: `A reload quote was refused: an address matched the ${hit} list.`, where, action: "Dev checks." });
    throw new CardError(403, "this address cannot be used for card reloads");
  }

  // ---- on-chain payer check (spec §9; SPEC_NOTES N-075) ------------------------------------------------------
  private get requireProof(): boolean {
    return this.d.requirePayerProof ?? this.d.payMode === "live";
  }

  /** The USDT contract a direct payment names: the live one only in live mode, a stub contract in test modes. */
  private directToken(network: PayNetwork): string {
    return this.d.payMode === "live" ? NETWORKS[network].usdt : network === "trc20" ? STUB_TARGETS.tronToken : STUB_TARGETS.evmToken;
  }

  /** What a direct order must pay on chain: the step's token, izipay's deposit address and the invoice amount. */
  private payerTarget(order: RelayOrder, invoice: Invoice | null): { network: PayNetwork; expect: PayerExpect } | null {
    const network = networkOf(invoice?.network);
    if (!network || !invoice) return null;
    // the step names the same token; a sandbox placeholder invoice has no step (SPEC_NOTES N-081)
    const token = order.steps[0]?.to ?? this.directToken(network);
    const amount = toBaseUnits(invoice.payAmount, NETWORKS[network].decimals);
    if (amount === null) return null;
    return { network, expect: { token, to: order.recipient, amount, claimedSender: order.sender } };
  }

  /** Reads a reported direct payment on chain, waiting up to txVisibleWaitMs for it to appear. */
  private async readPayer(order: RelayOrder, hash: string): Promise<PayerResult> {
    const payer = this.d.payer;
    const [op] = await this.d.db.select({ invoice: cardOperations.invoice }).from(cardOperations).where(eq(cardOperations.id, order.operationId));
    const target = this.payerTarget(order, op?.invoice ?? null);
    if (!payer || !target) throw new CardError(409, "this operation is not waiting for payment");
    const deadline = this.d.now() + this.d.timers.txVisibleWaitMs;
    for (;;) {
      const r = await payer.check(target.network, hash, target.expect);
      if (r.status === "mismatch") throw new CardError(400, `this transaction does not pay this invoice: ${r.reason}`);
      if (r.status === "pending" || r.status === "confirmed") return r;
      if (this.d.now() >= deadline) {
        if (r.status === "unavailable") throw new CardError(503, "the chain cannot be read right now: report it again in a moment");
        throw new CardError(409, "the transaction is not visible yet: report it again in a moment");
      }
      await this.d.sleep(Math.min(this.d.timers.txVisiblePollMs, Math.max(1, deadline - this.d.now())));
    }
  }

  /** Keeps the first reason an operation was flagged; a flag is never cleared (SPEC_NOTES N-076). */
  private async setFlag(x: Db | Tx, opId: string, reason: string): Promise<void> {
    await x.update(cardOperations).set({ flag: sql`coalesce(${cardOperations.flag}, ${reason.slice(0, 200)})` }).where(eq(cardOperations.id, opId));
  }

  /** Freezes the card of an operation at the provider. Gives false when the provider did not take it (try again). */
  private async freezeOpCard(opId: string, what: string): Promise<boolean> {
    const [opRow] = await this.d.db.select({ cardId: cardOperations.cardId }).from(cardOperations).where(eq(cardOperations.id, opId));
    const [card] = opRow?.cardId ? await this.d.db.select().from(cards).where(eq(cards.id, opRow.cardId)) : [];
    if (!card?.providerCardId) return true;
    try {
      await this.slotFor(card).system.freezeCard(card.providerCardId);
      return true;
    } catch (e) {
      this.d.log.warn(`${what}: ${(e as Error).message}`);
      return false;
    }
  }

  /** A direct payer that is listed or does not pay the invoice: flag, review, freeze, red alert. */
  private async payerProblem(order: RelayOrder, status: "flagged" | "failed", reason: string, payerAddress: string | null): Promise<void> {
    await this.d.db
      .update(relayOrders)
      .set({ payerStatus: status, payerAddress, blockedReason: reason, payerCheckedAt: new Date(this.d.now()), updatedAt: new Date(this.d.now()) })
      .where(and(eq(relayOrders.id, order.id), eq(relayOrders.payerStatus, "pending")));
    await this.setFlag(this.d.db, order.operationId, reason);
    await this.moveById(order.operationId, "review", false);
    await this.freezeNow(order.operationId, "freeze after payer check");
    this.d.alert?.event(
      status === "flagged" ? "screening-hit" : "payer-check-failed",
      {
        what: status === "flagged" ? `The real payer of a direct USDT payment, read on chain, matched a list (${reason}).` : `A reported direct USDT payment does not pay its invoice on chain (${reason}).`,
        where: `relay order ${order.id.slice(0, 8)}`,
        action: "Dev checks. The operation is flagged and in review, the card is frozen; izipay may still credit it. Tell the owner.",
      },
      "red",
    );
  }

  /**
   * Reconcile: reads pending direct payments on chain again (bounded), until each is final. Final and exact: the real
   * sender and signer are screened; clear = verified. A payment still not proven after the processing grace goes to
   * review with a flag.
   */
  private async verifyPayers(now: number): Promise<void> {
    const payer = this.d.payer;
    if (!payer) return;
    const rows = await this.d.db
      .select({ order: relayOrders, op: cardOperations, wallet: users.walletAddress })
      .from(relayOrders)
      .innerJoin(cardOperations, eq(relayOrders.operationId, cardOperations.id))
      .innerJoin(users, eq(cardOperations.userId, users.id))
      .where(and(eq(relayOrders.route, "direct"), eq(relayOrders.payerStatus, "pending"), inArray(relayOrders.status, ["submitted", "delivered"]), or(isNull(relayOrders.payerCheckedAt), lt(relayOrders.payerCheckedAt, new Date(now - PAYER_RECHECK_MS)))))
      .orderBy(asc(relayOrders.payerCheckedAt))
      .limit(PAYER_CHECKS_PER_TICK);
    for (const { order, op, wallet } of rows) {
      const hash = order.txHashes.deposit;
      const target = this.payerTarget(order, op.invoice);
      if (!hash || !target) continue;
      const r = await payer.check(target.network, hash, target.expect);
      await this.d.db.update(relayOrders).set({ payerCheckedAt: new Date(now) }).where(eq(relayOrders.id, order.id));
      if (r.status === "confirmed") {
        let hit: string | null;
        try {
          hit = await this.screenHit(wallet, order.originChainId, order.sender, [r.sender, r.signer, ...(r.others ?? [])]);
        } catch {
          continue; // screening not available: read again next time (the grace rule still applies)
        }
        const paidBy = r.sender;
        if (hit) await this.payerProblem(order, "flagged", `screening: ${hit}`, paidBy);
        else await this.d.db.update(relayOrders).set({ payerStatus: "verified", payerAddress: paidBy }).where(and(eq(relayOrders.id, order.id), eq(relayOrders.payerStatus, "pending")));
        continue;
      }
      if (r.status === "mismatch") {
        await this.payerProblem(order, "failed", `payer check: ${r.reason}`, null);
        continue;
      }
      const expires = op.invoice ? Date.parse(op.invoice.expiresAt) : Number.NaN;
      if (!Number.isNaN(expires) && now > expires + this.d.timers.processingGraceMs && !TERMINAL.has(op.status) && op.status !== "review") {
        await this.setFlag(this.d.db, op.id, "payer not proven in time");
        await this.moveById(op.id, "review", false);
      }
    }
  }

  /**
   * spec §9 "before fill": may izipay's word that a payment arrived move this operation forward?
   * - ok: a verified direct payer, or (proof required) a screened Relay order in flight or delivered;
   * - hold: a direct payment is still being read on chain (the event waits, at most the processing grace);
   * - flag: a listed or failed payer, or no proven payer at all; the reason is returned.
   */
  private async payerGate(x: Db | Tx, op: Op): Promise<{ gate: "ok" } | { gate: "hold" } | { gate: "flag"; reason: string }> {
    if (!this.d.payer) return { gate: "ok" };
    const orders = await x.select().from(relayOrders).where(eq(relayOrders.operationId, op.id));
    const direct = orders.filter((o) => o.route === "direct" && o.payerStatus !== null);
    if (direct.some((o) => o.payerStatus === "verified")) return { gate: "ok" };
    const bad = direct.find((o) => o.payerStatus === "flagged" || o.payerStatus === "failed");
    if (bad) return { gate: "flag", reason: bad.blockedReason ?? "payer check" };
    const pending = direct.filter((o) => o.payerStatus === "pending");
    if (pending.length) {
      const since = Math.min(...pending.map((o) => (o.submittedAt ?? o.createdAt).getTime()));
      return this.d.now() - since > this.d.timers.processingGraceMs ? { gate: "flag", reason: "payer not proven in time" } : { gate: "hold" };
    }
    if (!this.requireProof) return { gate: "ok" };
    if (orders.some((o) => o.route === "relay" && (o.status === "submitted" || o.status === "delivered"))) return { gate: "ok" };
    return { gate: "flag", reason: "payer not proven" };
  }

  /**
   * izipay says a payment arrived (card.paid, topup.paid, or a poll): forward to processing, or held, or flagged and
   * sent to review. Gives false while held.
   */
  private async paidForward(tx: Tx, op: Op, to: OpStatus): Promise<boolean> {
    const g = await this.payerGate(tx, op);
    if (g.gate === "hold") return false;
    if (g.gate === "flag") {
      await this.setFlag(tx, op.id, g.reason);
      await this.move(tx, op, "review", true);
      return true;
    }
    // a flagged operation stays in review until the money is on the card (N-076)
    if (op.flag !== null) await this.move(tx, op, "review", true);
    else await this.move(tx, op, to, true);
    return true;
  }

  /**
   * izipay says the money is on the card (topup.completed, card.issued, or a poll): the operation completes, because
   * that is what happened. A held payer check waits first; an unproven or listed payer leaves a lasting flag and
   * raises a red alert (SPEC_NOTES N-076). Gives false while held.
   */
  private async creditedComplete(tx: Tx, op: Op): Promise<boolean> {
    const g = await this.payerGate(tx, op);
    if (g.gate === "hold") return false;
    if (g.gate === "flag") await this.setFlag(tx, op.id, g.reason);
    await this.complete(tx, op);
    return true;
  }

  // ---- webhook events (spec §7 inbox) ------------------------------------------------------------------------
  /**
   * Inserts one verified event. Gives `inserted: false` for an identical redelivery (dedupe on
   * (provider_scope, provider_event_id)); the caller still kicks reconcile.
   */
  async recordEvent(e: { scope: string; eventId: string; payloadHash: string; type: string; eventAt: Date | null; payload: unknown; processed: boolean }): Promise<{ inserted: boolean; hashMismatch: boolean }> {
    const rows = await this.d.db
      .insert(cardWebhookEvents)
      .values({ providerScope: e.scope, providerEventId: e.eventId, payloadHash: e.payloadHash, type: e.type, eventAt: e.eventAt, payload: e.payload, processedAt: e.processed ? new Date(this.d.now()) : null, receivedAt: new Date(this.d.now()) })
      .onConflictDoNothing()
      .returning({ id: cardWebhookEvents.id });
    if (rows.length) return { inserted: true, hashMismatch: false };
    const [prev] = await this.d.db
      .select({ payloadHash: cardWebhookEvents.payloadHash })
      .from(cardWebhookEvents)
      .where(and(eq(cardWebhookEvents.providerScope, e.scope), eq(cardWebhookEvents.providerEventId, e.eventId)));
    return { inserted: false, hashMismatch: prev !== undefined && prev.payloadHash !== e.payloadHash };
  }

  /** Applies unprocessed events, oldest first. Events that cannot be matched yet stay for the next tick. */
  async applyEvents(scope: string, batch = 200): Promise<number> {
    let applied = 0;
    let after = 0;
    for (;;) {
      // pages by id, so events that cannot be matched yet never block newer ones
      const pending = await this.d.db
        .select()
        .from(cardWebhookEvents)
        .where(and(eq(cardWebhookEvents.providerScope, scope), isNull(cardWebhookEvents.processedAt), gt(cardWebhookEvents.id, after)))
        .orderBy(asc(cardWebhookEvents.id))
        .limit(batch);
      for (const ev of pending) {
        after = ev.id;
        const done = await this.applyEvent(scope, ev.type, reparse(ev.payload), ev.providerEventId);
        // by the provider's time, or by arrival for events that carry no time (SPEC_NOTES N-047)
        const age = this.d.now() - (ev.eventAt ?? ev.receivedAt).getTime();
        const stale = !done && age > this.d.eventRetireMs;
        if (stale) this.d.log.warn(`webhook event ${ev.providerEventId} (${ev.type}) never matched an operation; retired`);
        if (done || stale) {
          await this.d.db.update(cardWebhookEvents).set({ processedAt: new Date(this.d.now()) }).where(eq(cardWebhookEvents.id, ev.id));
          if (done) applied++;
        }
      }
      if (pending.length < batch) return applied;
    }
  }

  /** The issuance operation of a card named by an event: by payment id, provider card id or our client card ref. */
  private async issuanceOpFor(tx: Tx, scope: string, data: LosslessValue | undefined): Promise<Op | null> {
    const paymentId = strField(data, "payment_id");
    const inScope = inArray(cardOperations.cardId, tx.select({ id: cards.id }).from(cards).where(eq(cards.providerScope, scope)));
    if (paymentId) {
      const [op] = await tx.select().from(cardOperations).where(and(eq(cardOperations.providerPaymentId, paymentId), eq(cardOperations.kind, "issuance"), inScope)).for("update");
      if (op) return op;
    }
    const providerCardId = strField(data, "card_id");
    const ref = strField(data, "client_card_ref");
    const match = providerCardId ? eq(cards.providerCardId, providerCardId) : ref ? eq(cards.clientCardRef, ref) : null;
    if (!match) return null;
    const [card] = await tx.select({ id: cards.id }).from(cards).where(and(eq(cards.providerScope, scope), match));
    if (!card) return null;
    const [op] = await tx.select().from(cardOperations).where(and(eq(cardOperations.cardId, card.id), eq(cardOperations.kind, "issuance"))).orderBy(desc(cardOperations.createdAt)).limit(1).for("update");
    return op ?? null;
  }

  /** Gives true when the event is fully handled (or can never apply), false to retry later. */
  private async applyEvent(scope: string, type: string, payload: LosslessValue, eventId = ""): Promise<boolean> {
    const data = field(payload, "data");
    const providerCardId = strField(data, "card_id");
    // operations of this scope only: an event can never touch another provider's or mode's records (spec §8)
    const inScope = inArray(cardOperations.cardId, this.d.db.select({ id: cards.id }).from(cards).where(eq(cards.providerScope, scope)));
    switch (type) {
      case "card.created": {
        const ref = strField(data, "client_card_ref");
        if (ref && providerCardId) await this.d.db.update(cards).set({ providerCardId }).where(and(eq(cards.providerScope, scope), eq(cards.clientCardRef, ref), isNull(cards.providerCardId)));
        return true;
      }
      case "card.paid":
      case "card.issued":
      case "card.failed": {
        if (!strField(data, "payment_id") && !providerCardId && !strField(data, "client_card_ref")) return true;
        return this.d.db.transaction(async (tx) => {
          const op = await this.issuanceOpFor(tx, scope, data);
          if (!op) return false; // invoice not stored yet: retry next tick
          if (type === "card.paid") {
            // izipay sends card.paid once the payment is confirmed; a stated amount below the invoice goes to review
            const paid = asDecimalString(field(data, "pay_amount"));
            const short = paid !== null && (!op.invoice || compareDecimal(paid, op.invoice.payAmount) < 0);
            if (short) await this.move(tx, op, "review", true);
            else if (!(await this.paidForward(tx, op, "processing"))) return false; // payer still being read on chain
            if (op.cardId) await this.moveCard(tx, op.cardId, "paid_pending_issue");
          } else if (type === "card.issued") {
            if (!(await this.creditedComplete(tx, op))) return false;
            const last4 = strField(data, "last4") ?? (strField(data, "card_number_masked") ?? "").slice(-4);
            if (op.cardId) {
              await this.moveCard(tx, op.cardId, "issued");
              if (providerCardId) await tx.update(cards).set({ providerCardId }).where(and(eq(cards.id, op.cardId), isNull(cards.providerCardId)));
              await tx.update(cards).set({ balanceRefreshPending: true, ...(/^\d{4}$/.test(last4) ? { last4 } : {}) }).where(eq(cards.id, op.cardId));
            }
          } else {
            if (op.cardId) await this.moveCard(tx, op.cardId, "failed");
            await this.move(tx, op, "failed", true);
          }
          await this.settleDirect(tx, op.id);
          return true;
        });
      }
      // topup.paid: izipay saw the payment, the credit follows (counts toward the cap, N-058); topup.failed: the
      // top-up will not be credited (SPEC_NOTES N-067)
      case "topup.paid":
      case "topup.completed":
      case "topup.failed": {
        const topupId = strField(data, "topup_id");
        // izipay's real topup events carry card_id and amount_usd but no topup_id (seen in the sandbox; N-081): then
        // the oldest open top-up on that card for exactly that amount is the one (N-073 question 15)
        const amountCents = usdToCents(asDecimalString(field(data, "amount_usd")));
        if (!topupId && (!providerCardId || amountCents === null)) return true;
        return this.d.db.transaction(async (tx) => {
          const match = topupId
            ? eq(cardOperations.providerTopupId, topupId)
            : and(
                eq(cardOperations.kind, "topup"),
                eq(cardOperations.amountUsdCents, amountCents ?? -1),
                // a failure never touches an operation that already failed; paid and credited events may revive one
                inArray(cardOperations.status, type === "topup.failed" ? ["submitting", "awaiting_payment", "processing", "review"] : ["submitting", "awaiting_payment", "processing", "review", "failed"]),
                inArray(cardOperations.cardId, tx.select({ id: cards.id }).from(cards).where(and(eq(cards.providerScope, scope), eq(cards.providerCardId, providerCardId ?? "")))),
              );
          // paid and credited events: a top-up izipay already said was paid (processing, review) goes first; a
          // failure: one still waiting for payment goes first (audit fix: never fail a paid top-up by guesswork)
          const paid = sql`case when ${cardOperations.status} in ('processing', 'review') then 0 else 1 end`;
          const unpaid = sql`case when ${cardOperations.status} in ('processing', 'review') then 1 else 0 end`;
          const [op] = await tx
            .select()
            .from(cardOperations)
            .where(and(match, inScope))
            .orderBy(type === "topup.failed" ? unpaid : paid, asc(cardOperations.createdAt))
            .limit(1)
            .for("update");
          if (!op) return false;
          if (type === "topup.paid") {
            if (!(await this.paidForward(tx, op, "processing"))) return false; // payer still being read on chain
          } else if (type === "topup.failed") {
            // matched by card and amount only: a paid top-up goes to review for a person, never straight to failed
            const guessed = !topupId && (op.status === "processing" || op.status === "review");
            await this.move(tx, op, guessed ? "review" : "failed", true);
          }
          else {
            if (!(await this.creditedComplete(tx, op))) return false;
            if (op.cardId) await tx.update(cards).set({ balanceRefreshPending: true }).where(eq(cards.id, op.cardId));
          }
          await this.settleDirect(tx, op.id);
          return true;
        });
      }
      // card.returned: the card's balance went back to the izipay account balance; recorded in the card's history
      // so the user sees where it went (SPEC_NOTES N-067)
      case "card.returned": {
        if (!providerCardId) return true;
        const [card] = await this.d.db.select({ id: cards.id }).from(cards).where(and(eq(cards.providerScope, scope), eq(cards.providerCardId, providerCardId)));
        if (!card) return false;
        const amount = usdToCents(asDecimalString(field(data, "amount_returned")));
        // stored payloads keep numbers as text: `created` is unix seconds
        const at = Number(asDecimalString(field(payload, "created")) ?? Number.NaN);
        if (amount !== null && amount > 0) {
          await this.d.db
            .insert(cardTransactions)
            .values({ id: `return:${eventId || `${providerCardId}:${String(at)}`}`, cardId: card.id, amountCents: amount, direction: "debit", currency: "USD", merchant: "Balance returned", status: "completed", occurredAt: new Date(Number.isNaN(at) ? this.d.now() : at * 1000) })
            .onConflictDoNothing();
        }
        await this.d.db.update(cards).set({ balanceRefreshPending: true }).where(eq(cards.id, card.id));
        return true;
      }
      case "card.transaction": {
        if (!providerCardId) return true;
        const [card] = await this.d.db.select({ id: cards.id }).from(cards).where(and(eq(cards.providerScope, scope), eq(cards.providerCardId, providerCardId)));
        if (!card) return false;
        const id = strField(data, "transaction_id");
        // izipay: amount is always positive dollars; is_credit gives the direction
        const cents = usdToCents(asDecimalString(field(data, "amount")));
        const direction = field(data, "is_credit") === true ? "credit" : "debit";
        // izipay's sandbox sends no occurred_at: the event's own `created` (unix seconds) is used then (N-081)
        const createdSec = Number(asDecimalString(field(payload, "created")) ?? Number.NaN);
        const occurredAt = Date.parse(strField(data, "occurred_at") ?? "");
        const occurred = Number.isNaN(occurredAt) ? createdSec * 1000 : occurredAt;
        if (!id || cents === null || Number.isNaN(occurred)) return true;
        const rawStatus = (strField(data, "status") ?? "unknown").toLowerCase();
        const status = (TXN_STATUSES as readonly string[]).includes(rawStatus) ? (rawStatus as (typeof TXN_STATUSES)[number]) : "unknown";
        const currency = (strField(data, "currency") ?? "USD").slice(0, 3).toUpperCase();
        const merchant = strField(field(data, "merchant"), "name") ?? strField(data, "merchant") ?? null;
        await this.d.db
          .insert(cardTransactions)
          .values({ id, cardId: card.id, amountCents: cents, direction, currency, merchant: merchant?.slice(0, 200) ?? null, status, occurredAt: new Date(occurred) })
          // a repeated id (izipay's "update" event) only ever updates the same card's row
          .onConflictDoUpdate({ target: cardTransactions.id, set: { status }, setWhere: sql`${cardTransactions.cardId} = excluded.card_id` });
        await this.d.db.update(cards).set({ balanceRefreshPending: true }).where(eq(cards.id, card.id));
        return true;
      }
      default:
        return true;
    }
  }

  /** izipay reported progress on an operation: its direct payment orders are delivered (izipay has the money). */
  private async settleDirect(tx: Tx, opId: string): Promise<void> {
    const [op] = await tx.select({ status: cardOperations.status }).from(cardOperations).where(eq(cardOperations.id, opId));
    if (!op || !["processing", "completed", "review"].includes(op.status)) return;
    await tx.update(relayOrders).set({ status: "delivered", updatedAt: new Date(this.d.now()) }).where(and(eq(relayOrders.operationId, opId), eq(relayOrders.route, "direct"), eq(relayOrders.status, "submitted")));
  }

  // ---- reconcile (spec §4.2: 10-second loop + kick) ----------------------------------------------------------
  /** One reconcile pass: events, stuck submissions, expiries, relay orders, balances. */
  async tick(): Promise<void> {
    // payer checks first, so an event held for one applies in the same tick
    await this.verifyPayers(this.d.now()).catch((e: unknown) => this.d.log.warn(`payer check: ${(e as Error).message}`));
    for (const scope of this.scopes) await this.applyEvents(scope);
    const now = this.d.now();
    const open = await this.d.db.select().from(cardOperations).where(notInArray(cardOperations.status, [...TERMINAL])).orderBy(asc(cardOperations.createdAt)).limit(500);
    for (const op of open) {
      if (op.status === "created" || op.status === "submitting") {
        if (op.status === "submitting" && now - op.updatedAt.getTime() > this.d.timers.submittingTimeoutMs && !op.invoice) {
          await this.failOp(op.id, false);
          continue;
        }
        await this.submit(op.id, true).catch((e: unknown) => this.d.log.warn(`submit ${op.id}: ${(e as Error).message}`));
        continue;
      }
      const expires = op.invoice ? Date.parse(op.invoice.expiresAt) : Number.NaN;
      if (op.status === "awaiting_payment" && !Number.isNaN(expires) && now > expires) {
        const orders = await this.d.db.select().from(relayOrders).where(and(eq(relayOrders.operationId, op.id), inArray(relayOrders.status, ["submitted", "delivered"])));
        if (orders.some((o) => o.status === "delivered")) await this.moveById(op.id, "processing", true);
        // a blocked relay order (screening) is never "in flight": the operation expires and the order is refunded
        else if (!orders.length) await this.moveById(op.id, "expired", false);
        // a reported direct payment that izipay never confirmed: money may have been sent, so a person looks (spec §9
        // processing grace, then review)
        else if (orders.some((o) => o.route === "direct") && now > expires + this.d.timers.processingGraceMs) await this.moveById(op.id, "review", false);
        // a submitted relay order is still in flight: its own timeout decides
      } else if (op.status === "processing" && !Number.isNaN(expires) && now > expires + this.d.timers.processingGraceMs) {
        await this.moveById(op.id, "review", false);
      }
    }
    await this.tickRelay(now);
    await this.pollProvider(now, open);
    await this.drainFreezes();
    await this.refreshBalances();
  }

  /** When reconcile last asked izipay about an operation (memory only; a restart just asks again). */
  private readonly polledAt = new Map<string, number>();

  /**
   * Webhooks can be missed (izipay retries five times over about 2.5 hours). An operation that has heard nothing
   * for pollAfterMs is checked with izipay directly, at most once per pollAfterMs: GET /topups/{id} for a top-up,
   * the card's issue status for an issuance. Uses the system share of the rate budget.
   */
  private async pollProvider(now: number, open: Op[]): Promise<void> {
    const every = this.d.pollAfterMs ?? 5 * 60_000;
    // bounded so polling can never take the users' share of the izipay budget: at most 2 polls a tick, and an
    // unpaid invoice with no reported payment is asked about only every 30 minutes (SPEC_NOTES N-070)
    const reported = new Set((await this.d.db.select({ op: relayOrders.operationId }).from(relayOrders).where(inArray(relayOrders.status, ["submitted", "delivered"]))).map((r) => r.op));
    let budget = 2;
    const due = open
      .filter((op) => op.status === "awaiting_payment" || op.status === "processing")
      .filter((op) => {
        const gap = op.status === "awaiting_payment" && !reported.has(op.id) ? Math.max(every, 30 * 60_000) : every;
        return now - Math.max(op.updatedAt.getTime(), this.polledAt.get(op.id) ?? 0) >= gap;
      })
      .sort((a, b) => (this.polledAt.get(a.id) ?? 0) - (this.polledAt.get(b.id) ?? 0));
    for (const op of due) {
      if (budget-- <= 0) break;
      this.polledAt.set(op.id, now);
      try {
        const [card] = op.cardId ? await this.d.db.select().from(cards).where(eq(cards.id, op.cardId)) : [];
        if (!card) continue;
        const slot = this.slotFor(card);
        if (op.kind === "topup" && op.providerTopupId) {
          const st = await slot.system.topupStatus(op.providerTopupId);
          if (st === "credited") {
            await this.d.db.transaction(async (tx) => {
              if (await this.creditedComplete(tx, await this.lockOp(tx, op.id))) await this.settleDirect(tx, op.id);
            });
            await this.d.db.update(cards).set({ balanceRefreshPending: true }).where(eq(cards.id, card.id));
          } else if (st === "paid_pending_credit" || st === "pending") {
            // "paid, waiting for credit" is only news for an operation still waiting for payment (never undoes review)
            await this.d.db.transaction(async (tx) => {
              const cur = await this.lockOp(tx, op.id);
              if (cur.status === "awaiting_payment") await this.paidForward(tx, cur, "processing");
            });
          }
          else if (st === "failed") await this.moveById(op.id, "failed", true);
          else if (st === "underpaid") await this.moveById(op.id, "review", true);
          else if (st === "expired") {
            // a reported direct transfer that izipay never saw is for a person (grace rule, then review), not expiry
            const reported = await this.d.db.select({ id: relayOrders.id }).from(relayOrders).where(and(eq(relayOrders.operationId, op.id), eq(relayOrders.route, "direct"), eq(relayOrders.status, "submitted")));
            if (!reported.length) await this.moveById(op.id, "expired", false);
          }
        } else if (op.kind === "issuance" && card.providerCardId) {
          const st = await slot.system.cardStatus(card.providerCardId);
          await this.d.db.transaction(async (tx) => {
            const cur = await this.lockOp(tx, op.id);
            if (st.issueStatus === "issued") {
              if (!(await this.creditedComplete(tx, cur))) return; // payer still being read on chain
              await this.moveCard(tx, card.id, "issued");
              await tx.update(cards).set({ balanceRefreshPending: true, ...(st.last4 ? { last4: st.last4 } : {}) }).where(eq(cards.id, card.id));
            } else if (st.issueStatus === "failed") {
              await this.moveCard(tx, card.id, "failed");
              await this.move(tx, cur, "failed", true);
            } else if (st.issueStatus === "paid_pending_issue" && cur.status === "awaiting_payment") {
              if (!(await this.paidForward(tx, cur, "processing"))) return;
              await this.moveCard(tx, card.id, "paid_pending_issue");
            }
            await this.settleDirect(tx, op.id);
          });
        }
      } catch (e) {
        this.d.log.warn(`poll ${op.id}: ${(e as Error).message}`);
      }
    }
    for (const id of this.polledAt.keys()) if (!open.some((o) => o.id === id)) this.polledAt.delete(id);
  }

  private async tickRelay(now: number): Promise<void> {
    const stamp = new Date(now);
    await this.d.db.update(relayOrders).set({ status: "expired", updatedAt: stamp }).where(and(eq(relayOrders.status, "quoted"), lt(relayOrders.expiresAt, stamp)));
    // direct payments are settled by izipay's own events (settleDirect), never by Relay or the Relay timeout
    const submitted = await this.d.db.select().from(relayOrders).where(and(eq(relayOrders.status, "submitted"), eq(relayOrders.route, "relay"))).limit(500);
    for (const o of submitted) {
      const state = await this.d.relay.orderState(o.providerOrderId ?? "").catch(() => null);
      if (state === "delivered") {
        await this.d.db.update(relayOrders).set({ status: "delivered", updatedAt: stamp }).where(and(eq(relayOrders.id, o.id), eq(relayOrders.status, "submitted")));
        // screened once more at delivery: a sender listed since the payment report sends the operation to review
        const [owner] = await this.d.db.select({ wallet: users.walletAddress }).from(users).innerJoin(cardOperations, eq(cardOperations.userId, users.id)).where(eq(cardOperations.id, o.operationId));
        // fail closed: screening not available at delivery also sends the operation to review
        const hit = await this.screenHit(owner?.wallet ?? "", o.originChainId, o.sender).catch(() => "screening (not available)");
        if (hit) {
          this.d.alert?.event("screening-hit", { what: `A delivered reload matched the ${hit} list after it was paid. The operation was sent to review; the card provider may still credit it.`, where: `relay order ${o.id.slice(0, 8)}`, action: "Dev checks with the card provider before the card balance is used. Tell the owner." }, "red");
          await this.setFlag(this.d.db, o.operationId, `screening: ${hit}`);
          await this.moveById(o.operationId, "review", false);
        } else await this.moveById(o.operationId, "processing", true);
      } else if (state === "failed") {
        await this.d.db.update(relayOrders).set({ status: "failed", updatedAt: stamp }).where(and(eq(relayOrders.id, o.id), eq(relayOrders.status, "submitted")));
        this.d.alert?.event("relay-settle-failed", { what: "Relay reported a reload as failed. The operation stays open so the user can pay again or it expires.", where: `relay order ${o.id.slice(0, 8)}`, action: "Dev checks the Relay order and that the user's money came back." });
      } else if (o.submittedAt && now - o.submittedAt.getTime() > this.d.timers.submittedTimeoutMs) {
        // spec §7 step 4: the order expires; the operation stays awaiting_payment so the user can re-quote
        await this.d.db.update(relayOrders).set({ status: "expired", updatedAt: stamp }).where(and(eq(relayOrders.id, o.id), eq(relayOrders.status, "submitted")));
      }
    }
    // spec §9: a blocked reload is refunded at the deadline (when its operation has ended)
    const blocked = await this.d.db
      .select({ order: relayOrders, op: cardOperations })
      .from(relayOrders)
      .innerJoin(cardOperations, eq(relayOrders.operationId, cardOperations.id))
      // only refunds that are due (operation ended, in review, or past its invoice deadline), oldest first
      .where(
        and(
          eq(relayOrders.status, "blocked"),
          // a blocked direct transfer has nothing to refund through Relay: a person handles it from review
          eq(relayOrders.route, "relay"),
          sql`(${cardOperations.status} IN ('completed', 'failed', 'expired', 'review') OR (${cardOperations.invoice}->>'expiresAt')::timestamptz < ${stamp})`,
        ),
      )
      .orderBy(asc(relayOrders.updatedAt))
      .limit(100);
    const deadlinePassed = (op: Op) => now > (op.invoice ? Date.parse(op.invoice.expiresAt) : 0);
    for (const { order, op } of blocked) {
      // a blocked reload is refunded at the deadline, whatever happened to the operation since (paid another way,
      // expired, failed); before the deadline it waits only while the operation is still open
      if (!(TERMINAL.has(op.status) || op.status === "review" || deadlinePassed(op))) continue;
      try {
        await this.d.relay.refund(order.providerOrderId ?? "");
        await this.d.db.update(relayOrders).set({ status: "refunded", updatedAt: stamp }).where(and(eq(relayOrders.id, order.id), eq(relayOrders.status, "blocked")));
      } catch (e) {
        this.d.log.warn(`relay order ${order.id}: refund not done yet (${(e as Error).message})`);
      }
    }
  }

  private async refreshBalances(): Promise<void> {
    const due = await this.d.db.select().from(cards).where(eq(cards.balanceRefreshPending, true)).limit(100);
    for (const c of due) {
      if (!c.providerCardId) continue;
      try {
        const b = await this.slotFor(c).system.getCardBalance(c.providerCardId);
        await this.d.db.update(cards).set({ balanceUsdCents: b.balanceUsdCents, balanceRefreshPending: false, ...(b.last4 ? { last4: b.last4 } : {}) }).where(eq(cards.id, c.id));
      } catch {
        // provider away: the flag stays and the next tick tries again
      }
    }
  }

  // ---- status helpers ----------------------------------------------------------------------------------------
  private async lockOp(tx: Tx, id: string): Promise<Op> {
    const [op] = await tx.select().from(cardOperations).where(eq(cardOperations.id, id)).for("update");
    if (!op) throw new CardError(404, "operation not found");
    return op;
  }

  /** The one place an operation status is written. A refused move leaves the row as it is. */
  private async move(tx: Tx, op: Op, to: OpStatus, authoritative: boolean): Promise<Op> {
    if (!canAdvance(op.status, to, authoritative)) return op;
    const [row] = await tx
      .update(cardOperations)
      .set({ status: to, updatedAt: new Date(this.d.now()) })
      .where(and(eq(cardOperations.id, op.id), eq(cardOperations.status, op.status)))
      .returning();
    if (row && (to === "failed" || to === "review")) {
      const kind = row.kind === "topup" ? "top-up" : "card order";
      this.d.alert?.event(to === "failed" ? `${row.kind}-failed` : `${row.kind}-review`, {
        what: to === "failed" ? `A ${kind} failed (was ${op.status}).` : `A ${kind} needs a manual review (was ${op.status}).`,
        where: `card operation ${row.id.slice(0, 8)}`,
        action: "Dev checks the operation and the provider dashboard.",
      });
    }
    return row ?? op;
  }

  /**
   * Cards still to be frozen at the provider live in Postgres (card_freeze_queue, SPEC_NOTES N-082): a row is
   * written before the provider is asked and removed only when it took the freeze, so a restart or an outage
   * never loses one. Each reconcile pass asks again for the oldest rows.
   */
  private async queueFreeze(tx: Tx | Db, opId: string, reason: string): Promise<void> {
    await tx.insert(cardFreezeQueue).values({ operationId: opId, reason: reason.slice(0, 200) }).onConflictDoNothing();
  }

  /** Queues the freeze, then tries it at once; a refusal stays queued for the next pass. */
  private async freezeNow(opId: string, reason: string): Promise<void> {
    await this.queueFreeze(this.d.db, opId, reason);
    await this.tryQueuedFreeze(opId, reason);
  }

  private async tryQueuedFreeze(opId: string, reason: string): Promise<boolean> {
    const ok = await this.freezeOpCard(opId, reason);
    if (ok) await this.d.db.delete(cardFreezeQueue).where(eq(cardFreezeQueue.operationId, opId));
    else await this.d.db.update(cardFreezeQueue).set({ attempts: sql`${cardFreezeQueue.attempts} + 1`, lastTryAt: new Date(this.d.now()) }).where(eq(cardFreezeQueue.operationId, opId));
    return ok;
  }

  private async drainFreezes(): Promise<void> {
    const now = this.d.now();
    // a refused freeze is asked again after a growing pause (attempts x 30 s, at most 10 minutes), so a card the
    // provider keeps refusing cannot spend the call budget every pass; rows still pausing are left out before the
    // limit, so they never hold back newer ones (audit fix)
    const due = sql`(${cardFreezeQueue.lastTryAt} is null or ${cardFreezeQueue.lastTryAt} <= ${new Date(now)}::timestamptz - make_interval(secs => least(${cardFreezeQueue.attempts} * ${FREEZE_RETRY_STEP_MS / 1000}, ${FREEZE_RETRY_MAX_MS / 1000})))`;
    const rows = await this.d.db.select().from(cardFreezeQueue).where(due).orderBy(asc(cardFreezeQueue.queuedAt)).limit(FREEZE_BATCH);
    for (const r of rows) {
      const ok = await this.tryQueuedFreeze(r.operationId, r.reason);
      if (!ok && r.attempts + 1 === FREEZE_ALERT_ATTEMPTS) {
        this.d.alert?.event(
          "card-freeze-stuck",
          { what: `The card provider refused a card freeze ${String(FREEZE_ALERT_ATTEMPTS)} times (${r.reason}). It is still asked again every 10 minutes.`, where: `card operation ${r.operationId.slice(0, 8)}`, action: "Dev freezes the card in the provider dashboard now and checks why. Tell the owner." },
          "red",
        );
      }
    }
  }

  /** Provider says done. A failed operation first moves to processing (authoritative progress, spec §5). */
  private async complete(tx: Tx, op: Op): Promise<Op> {
    const cur = op.status === "failed" ? await this.move(tx, op, "processing", true) : op;
    const done = await this.move(tx, cur, "completed", true);
    // a flagged operation that the provider credited anyway keeps its flag and raises a red alarm (SPEC_NOTES N-076)
    if (done.status === "completed" && cur.status !== "completed" && done.flag) {
      // queued in the same transaction as the credit: frozen at the end of this reconcile pass, or after a restart
      await this.queueFreeze(tx, done.id, "freeze after a flagged credit");
      const kind = done.kind === "topup" ? "top-up" : "card order";
      this.d.alert?.event(
        `${done.kind}-flagged-credited`,
        { what: `A flagged ${kind} was credited by the card provider anyway (${done.flag}). The card is being frozen.`, where: `card operation ${done.id.slice(0, 8)}`, action: "Dev checks now: confirm the card is frozen and handle the money by hand. Tell the owner." },
        "red",
      );
    }
    return done;
  }

  private moveById(id: string, to: OpStatus, authoritative: boolean): Promise<Op> {
    return this.d.db.transaction(async (tx) => this.move(tx, await this.lockOp(tx, id), to, authoritative));
  }

  private async failOp(id: string, authoritative: boolean): Promise<Op> {
    return this.d.db.transaction(async (tx) => {
      const op = await this.lockOp(tx, id);
      if (op.kind === "issuance" && op.cardId) await this.moveCard(tx, op.cardId, "failed");
      return this.move(tx, op, "failed", authoritative);
    });
  }

  private async moveCard(tx: Tx, cardId: string, to: CardStatus): Promise<void> {
    const [c] = await tx.select({ status: cards.status }).from(cards).where(eq(cards.id, cardId)).for("update");
    if (c && cardCanMove(c.status, to)) await tx.update(cards).set({ status: to }).where(eq(cards.id, cardId));
  }

  private providerFailure(e: unknown): never {
    if (e instanceof ProviderUnavailable || e instanceof ProviderBusy) throw new CardError(503, "the card provider is not answering right now");
    if (e instanceof ProviderRefused) throw new CardError(503, e.message);
    throw e;
  }
}

/** Stored payloads keep amounts as strings; this turns a jsonb value back into the lossless shape. */
function reparse(v: unknown): LosslessValue {
  if (v === null || v === undefined) return null;
  return parseLossless(JSON.stringify(v));
}

export { JsonNumber };
