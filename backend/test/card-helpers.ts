/**
 * Card-plane test setup: every test file gets its own Postgres schema in the test database (TEST_DATABASE_URL,
 * default postgres://localhost:5432/edger_one_test), migrated from the repo's SQL, and dropped afterwards. Nothing
 * outside that schema is touched. Without Postgres the card tests are skipped, unless CARD_TESTS_REQUIRED=1 (CI).
 */
import { randomBytes } from "node:crypto";
import { Wallet, type BaseWallet } from "ethers";
import pg from "pg";
import type { AlertSink } from "../src/alerts/alerts.js";
import { migrate, openDb, type CardDb } from "../src/card/db.js";
import type { Screener } from "../src/card/screening.js";
import type { CardPlane } from "../src/card/plane.js";
import { STUB_TARGETS } from "../src/card/relay-client.js";
import type { CardTimers } from "../src/config.js";
import { memoryStore, type Store } from "../src/lib/store.js";
import { clock, freshAuth, makeApp, signIn } from "./helpers.js";

export const TEST_DB = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/edger_one_test";
export const WEBHOOK_SECRET = "test-webhook-secret-0123456789abcdef";
export const DATA_KEY = "test-card-data-key-0123456789abcdefgh";

/** True when the test database answers. */
export async function pgAvailable(): Promise<boolean> {
  const c = new pg.Client({ connectionString: TEST_DB, connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    await c.query("SELECT 1");
    return true;
  } catch {
    if (process.env.CARD_TESTS_REQUIRED === "1") throw new Error(`card tests need Postgres at ${TEST_DB}`);
    return false;
  } finally {
    await c.end().catch(() => undefined);
  }
}

/** A fresh, migrated schema. `queries` records every statement (for the write-set checks). */
export async function schemaDb(): Promise<CardDb & { schema: string; queries: { sql: string; params: unknown[] }[]; drop(): Promise<void> }> {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: TEST_DB });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const sep = TEST_DB.includes("?") ? "&" : "?";
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = openDb(`${TEST_DB}${sep}options=${encodeURIComponent(`-c search_path=${schema}`)}`, (sql, params) => queries.push({ sql, params }));
  await migrate(db.pool);
  return {
    ...db,
    schema,
    queries,
    async drop() {
      await db.close();
      const a = new pg.Client({ connectionString: TEST_DB });
      await a.connect();
      await a.query(`DROP SCHEMA ${schema} CASCADE`);
      await a.end();
    },
  };
}

export const FAST_TIMERS: Partial<CardTimers> = { txVisibleWaitMs: 3000, txVisiblePollMs: 1000, submittedTimeoutMs: 10_000, processingGraceMs: 5000, submittingTimeoutMs: 5000 };

/** The app with the card plane on (mock izipay, stub Relay), a movable clock and a sleep that moves it. */
/** Records alerts instead of posting them. */
export function alertRecorder() {
  const posts: { kind: "event" | "open" | "clear"; name: string; text: string }[] = [];
  const sink: AlertSink = {
    event: (name, info) => posts.push({ kind: "event", name, text: `${info.what} | ${info.where} | ${info.action}` }),
    open: (name, info) => posts.push({ kind: "open", name, text: `${info.what} | ${info.where} | ${info.action}` }),
    clear: (name, reason) => posts.push({ kind: "clear", name, text: reason }),
  };
  return { sink, posts, names: () => posts.map((p) => `${p.kind}:${p.name}`) };
}

/** A screener over an in-memory list (tests add addresses; `down` makes it unavailable). */
export function testScreener() {
  const listed = new Set<string>();
  const state = { down: false, calls: 0 };
  const screener: Screener = {
    check: (entries) => {
      state.calls++;
      if (state.down) return Promise.resolve({ status: "unavailable" as const });
      for (const e of entries) {
        const a = e.chain === "evm" ? e.address.toLowerCase() : e.address;
        if (listed.has(a)) return Promise.resolve({ status: "hit" as const, source: "OFAC SDN", address: a });
      }
      return Promise.resolve({ status: "clear" as const });
    },
  };
  return { screener, listed, state, add: (a: string) => listed.add(a.startsWith("0x") ? a.toLowerCase() : a) };
}

export const PROVIDER_B_SECRET = "provider-b-webhook-secret-for-tests-only-0123456789";

export async function cardApp(o: { db: CardDb; env?: Record<string, string>; timers?: Partial<CardTimers>; store?: Store; invoiceTtlMs?: number; logStream?: NodeJS.WritableStream; country?: string | null; geoReady?: boolean; mock?: { closedCardTypes?: readonly string[]; sandboxShapes?: boolean } }) {
  const c = clock();
  const store = o.store ?? memoryStore(c.now);
  const alerts = alertRecorder();
  const screen = testScreener();
  const geo = { country: o.country === undefined ? "PE" : o.country, ready: o.geoReady ?? true };
  const made = await makeApp(
    {
      CARDS_ENABLED: "true",
      IZIPAY_MODE: "mock",
      RELAY_MODE: "stub",
      IZIPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
      CARD_DATA_ENC_KEY: DATA_KEY,
      RELAY_ALLOWED_TARGETS: Object.values(STUB_TARGETS).join(","),
      CARD_COUNTRIES: "PE,MX",
      PROVIDER_B_WEBHOOK_SECRET: PROVIDER_B_SECRET,
      // the phone-wallet tests need the Apple Pay card type; the default (mastercard_online, N-079) has its own tests
      IZIPAY_CARD_TYPE: "mastercard_applepay",
      ...o.env,
    },
    {
      now: c.now,
      store,
      cardDb: o.db,
      alerts: alerts.sink,
      screen: screen.screener,
      geo: { lookup: () => geo.country, ready: () => geo.ready },
      ...(o.timers ? { cardTimers: o.timers } : {}),
      sleep: (ms: number) => {
        c.advance(ms);
        return Promise.resolve();
      },
      // izipay keeps a crypto payment open 24 hours (the simulator's default); these tests use 30 minutes
      invoiceTtlMs: o.invoiceTtlMs ?? 30 * 60_000,
      // the flow tests make many cards in one simulated minute; izipay's own limits have their own test
      mockLimits: { maxTestCards: 10_000, ratePerMin: 100_000, ...o.mock },
      ...(o.logStream ? { logger: true, logStream: o.logStream } : {}),
    },
  );
  const cards: CardPlane | null = made.cards;
  const iso = () => new Date(c.now()).toISOString();
  const user = async () => {
    const wallet = Wallet.createRandom();
    const token = await signIn(made.app, wallet, iso());
    return { wallet, token, auth: { authorization: `Bearer ${token}` } };
  };
  return { ...made, clock: c, store, cards, user, alerts, screen, geo, fresh: (w: BaseWallet, t: string) => freshAuth(made.app, w, t) };
}

export const ISSUE = { product: "mastercard", finish: "titanium", email: "ada@example.com", cardholderName: "Ada Lovelace" };
