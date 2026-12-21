/**
 * Card-plane database (spec §5): Drizzle table definitions matching migrations/0001_card_plane.sql, the pool, and
 * a small migration runner (hand-written SQL files applied once, in order, under an advisory lock).
 */
import { readdirSync, readFileSync } from "node:fs";
import { bigint, bigserial, boolean, char, customType, index, integer, jsonb, pgTable, smallint, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  walletAddress: text("wallet_address").notNull().unique(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const cardProfiles = pgTable("card_profiles", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id),
  provider: text("provider").notNull(),
  providerProfileRef: text("provider_profile_ref"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const CARD_STATUSES = ["pending_payment", "paid_pending_issue", "issued", "failed", "unknown"] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];

export const cards = pgTable("cards", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id").notNull().references(() => cardProfiles.id),
  provider: text("provider").notNull(),
  /** 'izipay:mode:accountRef' (or provider B's): webhooks only ever match cards of their own scope. */
  providerScope: text("provider_scope").notNull(),
  providerCardId: text("provider_card_id").unique(),
  clientCardRef: text("client_card_ref"),
  product: text("product").notNull(),
  status: text("status").$type<CardStatus>().notNull(),
  last4: char("last4", { length: 4 }),
  balanceUsdCents: bigint("balance_usd_cents", { mode: "number" }),
  finish: text("finish"),
  cardDataEnc: bytea("card_data_enc"),
  balanceRefreshPending: boolean("balance_refresh_pending").notNull().default(false),
  /** Mirrors the provider's freeze (spec §3 one-tap freeze; migration 0003). */
  frozen: boolean("frozen").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const OP_STATUSES = ["created", "submitting", "awaiting_payment", "processing", "completed", "failed", "expired", "review"] as const;
export type OpStatus = (typeof OP_STATUSES)[number];
export type OpKind = "issuance" | "topup";

/** The provider's invoice, stored as first received. Amounts are decimal strings (never rounded). */
export type Invoice = {
  paymentId: string;
  /** USDT to send, exactly as izipay gave it. */
  payAmount: string;
  /** izipay pay_currency (usdttrc20, usdtbsc, usdterc20, usdtpoly). */
  payCurrency: string;
  invoiceUrl?: string;
  /** izipay's deposit address for this payment (SPEC_NOTES N-066: the user pays it, directly or through Relay). */
  depositAddress?: string;
  depositChainId?: number;
  /** The USDT network of the deposit address. */
  network?: "trc20" | "bsc" | "eth" | "polygon";
  /** What lands on the card after izipay's top-up fee (top-ups only). */
  amountOnCardUsdCents?: number;
  expiresAt: string;
};

export const cardOperations = pgTable(
  "card_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id),
    cardId: uuid("card_id").references(() => cards.id),
    kind: text("kind").$type<OpKind>().notNull(),
    status: text("status").$type<OpStatus>().notNull(),
    amountUsdCents: bigint("amount_usd_cents", { mode: "number" }).notNull(),
    invoice: jsonb("invoice").$type<Invoice>(),
    providerPaymentId: text("provider_payment_id"),
    providerTopupId: text("provider_topup_id"),
    /** The USDT network chosen for payment (migration 0004); null = TRC-20. */
    payNetwork: text("pay_network").$type<"trc20" | "bsc" | "eth" | "polygon">(),
    /** Set when a screening hit or an unproven payer touched this operation; kept even when it completes (migration 0005). */
    flag: text("flag"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("card_operations_payment").on(t.providerPaymentId), index("card_operations_topup").on(t.providerTopupId)],
);

export const TXN_STATUSES = ["pending", "success", "failed", "reversed", "settled", "completed", "declined", "unknown"] as const;

export const cardTransactions = pgTable("card_transactions", {
  id: text("id").primaryKey(),
  cardId: uuid("card_id").notNull().references(() => cards.id),
  amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  direction: text("direction").$type<"credit" | "debit">().notNull(),
  currency: char("currency", { length: 3 }).notNull(),
  merchant: text("merchant"),
  status: text("status").$type<(typeof TXN_STATUSES)[number]>().notNull(),
  occurredAt: ts("occurred_at").notNull(),
});

export const cardWebhookEvents = pgTable("card_webhook_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  providerScope: text("provider_scope").notNull(),
  providerEventId: text("provider_event_id").notNull(),
  payloadHash: text("payload_hash").notNull(),
  type: text("type").notNull(),
  eventAt: ts("event_at"),
  payload: jsonb("payload"),
  processedAt: ts("processed_at"),
  receivedAt: ts("received_at").notNull(),
});

export type RelayStatus = "quoted" | "submitted" | "delivered" | "expired" | "failed" | "blocked" | "refunded";
/** direct: one USDT transfer to izipay; relay: Relay converts another token into that USDT (SPEC_NOTES N-066). */
export type PayRoute = "direct" | "relay";
/** pending: not final or not read yet; verified: final, exact, sender screened clear; flagged: a list hit; failed: does not pay the invoice. */
export type PayerStatus = "pending" | "verified" | "flagged" | "failed";
export type RelayStep = { id: "approve" | "deposit"; chainId: number; to: string; data: string; value: string };

export const relayOrders = pgTable("relay_orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  operationId: uuid("operation_id").notNull().references(() => cardOperations.id),
  status: text("status").$type<RelayStatus>().notNull(),
  route: text("route").$type<PayRoute>().notNull().default("relay"),
  originChainId: bigint("origin_chain_id", { mode: "number" }).notNull(),
  originCurrency: text("origin_currency").$type<"USDT" | "USDC">().notNull(),
  sender: text("sender").notNull(),
  recipient: text("recipient").notNull(),
  amountUsdCents: bigint("amount_usd_cents", { mode: "number" }).notNull(),
  steps: jsonb("steps").$type<RelayStep[]>().notNull(),
  txHashes: jsonb("tx_hashes").$type<Partial<Record<"approve" | "deposit", string>>>().notNull(),
  providerOrderId: text("provider_order_id"),
  blockedReason: text("blocked_reason"),
  /** Direct payments only (migration 0005): the on-chain payer check (SPEC_NOTES N-075). */
  payerStatus: text("payer_status").$type<PayerStatus>(),
  /** The real paying address read from the chain, once final. */
  payerAddress: text("payer_address"),
  payerCheckedAt: ts("payer_checked_at"),
  expiresAt: ts("expires_at").notNull(),
  submittedAt: ts("submitted_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Which provider new cards go to (spec §9 BIN-shutdown switch); one row, changed only by scripts/bin-switch.ts. */
export const cardProgramState = pgTable("card_program_state", {
  id: smallint("id").primaryKey(),
  activeProvider: text("active_provider").$type<"a" | "b">().notNull(),
  reason: text("reason").notNull(),
  changedAt: ts("changed_at").notNull(),
});

/** Cards still to be frozen at the provider (migration 0006, SPEC_NOTES N-082): kept until the provider takes it. */
export const cardFreezeQueue = pgTable("card_freeze_queue", {
  operationId: uuid("operation_id").primaryKey().references(() => cardOperations.id),
  reason: text("reason").notNull(),
  queuedAt: ts("queued_at").notNull().defaultNow(),
  attempts: integer("attempts").notNull().default(0),
  lastTryAt: ts("last_try_at"),
});

export const schema = { users, cardProfiles, cards, cardOperations, cardTransactions, cardWebhookEvents, relayOrders, cardProgramState, cardFreezeQueue };
export type Db = NodePgDatabase<typeof schema>;
export type CardDb = { db: Db; pool: pg.Pool; close(): Promise<void> };

/** Opens the pool. `onQuery` sees every statement and its parameters (tests use it to check the write set). */
export function openDb(url: string, onQuery?: (sql: string, params: unknown[]) => void): CardDb {
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 5000 });
  const db = drizzle(pool, { schema, ...(onQuery ? { logger: { logQuery: (q: string, p: unknown[]) => onQuery(q, p) } } : {}) });
  return { db, pool, close: () => pool.end() };
}

const MIGRATIONS = new URL("../../migrations/", import.meta.url);

/** Applies every migration file not yet applied, in name order, each in its own transaction. Gives the applied names. */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('edger_one_migrations'))");
    await client.query("CREATE TABLE IF NOT EXISTS edger_schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM edger_schema_migrations")).rows.map((r) => r.name));
    for (const name of readdirSync(MIGRATIONS).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort()) {
      if (done.has(name)) continue;
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(new URL(name, MIGRATIONS), "utf8"));
        await client.query("INSERT INTO edger_schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
        applied.push(name);
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('edger_one_migrations'))").catch(() => undefined);
    client.release();
  }
  return applied;
}
