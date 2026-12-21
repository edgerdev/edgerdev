/**
 * Builds the card plane from config (spec §4.2): izipay client (mock simulator, sandbox or live), Relay (stub, or live
 * at M8), the service, Apple Pay storage and the reconcile loop (every reconcileIntervalMs, 10 s by default, plus
 * a kick on each webhook). Mock mode wires the mock provider's webhooks into our own inbox and the Relay stub's
 * deliveries into the mock provider, so the full state machine runs with nothing leaving the server.
 */
import { CARD_TIMERS, type CardTimers, type Config } from "../config.js";
import { IZIPAY_BASE_URL } from "./izipay-api.js";
import type { HttpFetch } from "./izipay-client.js";
import type { Store } from "../lib/store.js";
import { providerClient, type CardProvider } from "./adapter.js";
import { IzipayClient } from "./izipay-client.js";
import { applePay, type ApplePay } from "./apple-pay.js";
import { cardCrypto } from "./crypto.js";
import { migrate, openDb, type CardDb } from "./db.js";
import { MOCK_API_KEY, MOCK_API_SECRET, MockIzipay } from "./mock-provider.js";
import { LiveRelayNotBuilt, StubRelay, type RelayClient } from "./relay-client.js";
import type { Screener } from "./screening.js";
import { CardService, type ProviderSlot } from "./service.js";
import { ChainPayerCheck, SimulatedChain, type PayerCheck } from "./payer-check.js";
import { NO_ALERTS, type AlertSink } from "../alerts/alerts.js";

export const providerScope = (config: Config) => `izipay:${config.izipayMode}:${config.izipayAccountRef}`;
/** Provider B's scope (spec §9 program redundancy; a mock until the provider is named, SPEC_NOTES N-051). */
export const providerBScope = (config: Config) => `${config.providerBName || "provider-b"}:mock:b`;
export const PROVIDER_B_WEBHOOK_PATH = "/v1/webhooks/provider-b";
export const IZIPAY_WEBHOOK_PATH = "/v1/webhooks/izipay";

export type CardPlaneDeps = {
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  timers?: Partial<CardTimers>;
  /** Redis store for the Apple Pay code (never the memory fallback: a code must not live in process memory alone). */
  store: Store;
  /** Sends a raw webhook to our inbox at `path` (mock mode). */
  deliverWebhook: (path: string, raw: string, signature: string) => Promise<void>;
  screen?: Screener;
  alerts?: AlertSink;
  log: { warn(msg: string): void; error(msg: string): void };
  /** Tests pass a pool already set up; otherwise DATABASE_URL is opened and migrated. */
  db?: CardDb;
  /** Mock provider options for tests (invoice lifetime). */
  invoiceTtlMs?: number;
  /** Mock izipay sandbox limits (defaults: izipay's 10 test cards, 60 requests a minute); tests raise them. */
  mockLimits?: { maxTestCards?: number; ratePerMin?: number; closedCardTypes?: readonly string[]; sandboxShapes?: boolean };
  /** The payer check (tests pass one); default: real chains in live mode, a stand-in chain otherwise. */
  payer?: PayerCheck;
  /** The network fetch for sandbox and live izipay (tests pass a fake); default: global fetch. */
  fetch?: HttpFetch;
};

export type CardPlane = {
  service: CardService;
  applePay: ApplePay;
  scope: string;
  /** Provider B's scope, when provider B is wired (never in production while it is a mock). */
  scopeB: string | null;
  mock: MockIzipay | null;
  /** Provider B's mock (tests drive it like `mock`). */
  mockB: MockIzipay | null;
  /** The stand-in chain in test modes (tests place transfers on it); null in live mode. */
  chain: SimulatedChain | null;
  /** When the reconcile loop last finished a pass (monitor: reconcile stuck). */
  lastOkAt(): number;
  relay: RelayClient;
  /** The Relay stub in stub mode (tests drive its unhappy paths). */
  stub: StubRelay | null;
  timers: CardTimers;
  /** Runs one full pass now (mock: deliver queued webhooks, reconcile, deliver again). */
  tickNow(): Promise<void>;
  kick(): void;
  start(): void;
  close(): Promise<void>;
};

/** Null when the plane cannot run (no database or no data key): routes then answer 503 (spec §12). */
export async function buildCardPlane(config: Config, d: CardPlaneDeps): Promise<CardPlane | null> {
  if (!config.databaseUrl && !d.db) return null;
  if (!config.cardDataEncKey) return null;
  const timers: CardTimers = { ...CARD_TIMERS, ...d.timers };
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const db = d.db ?? openDb(config.databaseUrl);
  if (!d.db) await migrate(db.pool);
  const crypto = cardCrypto(config.cardDataEncKey);
  const scope = providerScope(config);

  // one izipay client for every mode (SPEC_NOTES N-065): in mock mode its fetch is the in-process simulator, so
  // nothing leaves the server; in sandbox and live it is the network, with the owner's key
  let mock: MockIzipay | null = null;
  let raw: CardProvider;
  if (config.izipayMode === "mock") {
    mock = new MockIzipay({ webhookSecret: config.izipayWebhookSecret, deliver: (raw, sig) => d.deliverWebhook(IZIPAY_WEBHOOK_PATH, raw, sig), now: d.now, ...(d.invoiceTtlMs ? { invoiceTtlMs: d.invoiceTtlMs } : {}), ...d.mockLimits });
    raw = new IzipayClient({ mode: "mock", baseUrl: IZIPAY_BASE_URL, apiKey: MOCK_API_KEY, apiSecret: MOCK_API_SECRET, fetch: mock.fetch, now: d.now, cardType: config.izipayCardType });
  } else {
    raw = new IzipayClient({ mode: config.izipayMode, baseUrl: config.izipayBaseUrl, apiKey: config.izipayApiKey, apiSecret: config.izipayApiSecret, fetch: d.fetch ?? ((url, init) => fetch(url, init)), now: d.now, cardType: config.izipayCardType });
  }
  const alerts = d.alerts ?? NO_ALERTS;
  const onBudgetHit = (name: string) => (system: boolean) =>
    alerts.event(`provider-budget-${name}`, { what: `The ${name} rate budget for this minute is spent (${system ? "system" : "user"} share). Card calls wait for the next minute.`, where: "backend card plane", action: "Dev checks for a loop or a traffic spike." });
  const provider = providerClient(raw, { mode: config.izipayMode, liveWrites: config.izipayLiveWrites, budgetPerMin: config.izipayRateBudgetPerMin, now: d.now, sleep, onBudgetHit: onBudgetHit("izipay") });
  const a: ProviderSlot = { key: "a", name: "izipay", scope, client: provider, system: provider.system, cardType: config.izipayCardType };

  // provider B: a mock until named (SPEC_NOTES N-051). A mock never runs on a production server, so there the
  // switch to B pauses new cards instead of sending them to a stand-in.
  let mockB: MockIzipay | null = null;
  let b: ProviderSlot | undefined;
  if (config.nodeEnv !== "production" && config.providerBWebhookSecret) {
    mockB = new MockIzipay({ webhookSecret: config.providerBWebhookSecret, deliver: (raw, sig) => d.deliverWebhook(PROVIDER_B_WEBHOOK_PATH, raw, sig), now: d.now, ...(d.invoiceTtlMs ? { invoiceTtlMs: d.invoiceTtlMs } : {}), ...d.mockLimits });
    const rawB = new IzipayClient({ mode: "mock", baseUrl: IZIPAY_BASE_URL, apiKey: MOCK_API_KEY, apiSecret: MOCK_API_SECRET, fetch: mockB.fetch, now: d.now });
    const clientB = providerClient(rawB, { mode: "mock", liveWrites: false, budgetPerMin: config.izipayRateBudgetPerMin, now: d.now, sleep, onBudgetHit: onBudgetHit("provider-b") });
    b = { key: "b", name: config.providerBName || "provider-b", scope: providerBScope(config), client: clientB, system: clientB.system, cardType: rawB.cardType };
  }

  const stub =
    config.relayMode === "stub"
      ? new StubRelay({
          now: d.now,
          // the stub hands the reload to whichever mock provider issued that pay-in address
          onDelivered: (recipient, cents) => {
            if (mockB?.hasDepositAddress(recipient)) mockB.receiveFunds(recipient, cents);
            else mock?.receiveFunds(recipient, cents);
          },
        })
      : null;
  const relay: RelayClient = stub ?? new LiveRelayNotBuilt();

  // on-chain payer check of direct USDT payments (SPEC_NOTES N-075): live reads the real chains (free public
  // endpoints unless set); mock and izipay's sandbox have no real chain payment, so a stand-in chain answers
  const urls = Object.fromEntries(Object.entries(config.payerUrls).filter(([, v]) => v !== ""));
  const payer: PayerCheck =
    d.payer ??
    (config.izipayMode === "live"
      ? new ChainPayerCheck({ fetch: (url, init) => fetch(url, init), net: "live", urls, ...(config.trongridApiKey ? { tronApiKey: config.trongridApiKey } : {}) })
      : new SimulatedChain());

  const service = new CardService({
    db: db.db,
    providers: b ? { a, b } : { a },
    relay,
    ...(d.screen ? { screen: d.screen } : {}),
    alert: alerts,
    eventRetireMs: config.cardEventRetireHours * 3_600_000,
    crypto,
    timers,
    now: d.now,
    sleep,
    allowedTargets: config.relayAllowedTargets,
    payMode: config.izipayMode,
    payer,
    // test modes only: a reported direct USDT payment is "seen" by the mock, or confirmed through izipay's sandbox
    ...(config.izipayMode === "mock"
      ? {
          simulatePayment: (recipient: string, cents: number) => {
            if (mockB?.hasDepositAddress(recipient)) mockB.receiveFunds(recipient, cents);
            else mock?.receiveFunds(recipient, cents);
            return Promise.resolve();
          },
        }
      : config.izipayMode === "sandbox"
        ? { simulatePayment: (_recipient: string, _cents: number, paymentId: string) => provider.system.sandboxConfirm(paymentId) }
        : {}),
    defaultOriginChainId: config.relayOriginChainId,
    log: d.log,
  });
  const ap = applePay({ store: d.store, crypto, scope, windowSec: timers.applePayWindowSec, ttlSec: timers.otpTtlSec, now: d.now });

  let running: Promise<void> | null = null;
  let again = false;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  const repeat = () => again && !closed;

  let lastOk = d.now();
  /** Posts the bin-switch alert when the active provider changed since the last pass (seen across restarts). */
  const watchSwitch = async () => {
    const st = await service.programState();
    const prev = await d.store.get("cards:program:seen").catch(() => null);
    if (prev === st.active) return;
    await d.store.set("cards:program:seen", st.active).catch(() => undefined);
    if (prev === null && st.active === "a") return; // first run, normal state
    alerts.event(
      "bin-switch",
      {
        what: st.active === "b" ? `The card BIN switch was flipped: new cards now go to the backup provider${st.providerB ? "" : ", which is not set up, so new cards are paused"}.` : "The card BIN switch was flipped back: new cards go to the main provider again.",
        where: "card program (status page shows it)",
        action: "No action needed if this change was planned. If it was not, tell the owner and the dev at once.",
      },
      "red",
    );
  };
  const pass = async () => {
    await watchSwitch();
    await mock?.flush();
    await mockB?.flush();
    await service.tick();
    await mock?.flush();
    await mockB?.flush();
    for (const sc of service.scopes) await service.applyEvents(sc);
    lastOk = d.now();
  };
  const tickNow = async (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await pass();
        } catch (e) {
          d.log.error(`card reconcile failed: ${(e as Error).message}`);
        }
      } while (repeat());
    })().finally(() => {
      running = null;
    });
    return running;
  };

  return {
    service,
    applePay: ap,
    scope,
    scopeB: b?.scope ?? null,
    mock,
    mockB,
    chain: payer instanceof SimulatedChain ? payer : null,
    lastOkAt: () => lastOk,
    relay,
    stub,
    timers,
    tickNow,
    kick: () => {
      if (!closed) setImmediate(() => void tickNow());
    },
    start: () => {
      if (timer || closed) return;
      timer = setInterval(() => void tickNow(), timers.reconcileIntervalMs);
      timer.unref();
    },
    close: async () => {
      closed = true;
      if (timer) clearInterval(timer);
      await running;
      if (!d.db) await db.close();
    },
  };
}
