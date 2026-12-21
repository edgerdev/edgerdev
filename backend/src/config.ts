/**
 * Typed env loader (spec §4.1, §12). Every optional secret may be empty: the server still starts, and the
 * endpoints that need a missing secret answer 503 at call time (spec §2, §12).
 */
import "dotenv/config";
import { DEFAULT_CARD_TYPE, MASTERCARD_TYPES, type IzipayCardType } from "./card/izipay-api.js";

/** Every Redis key this service writes starts with this prefix (SPEC_NOTES N-009). */
export const REDIS_KEY_PREFIX = "edger:";
/** The production frontend (SPEC_NOTES N-131): the live-mode default for ALLOWED_ORIGINS, SIWE_DOMAIN and SIWE_URI. */
export const PRODUCTION_ORIGIN = "https://edgerone.org";

/**
 * Cache lifetimes in seconds. The spec gives only the news TTL (300 s); every other value is a short pick listed in
 * SPEC_NOTES N-022. Order placement, signing, withdrawals and agent approval are never cached.
 */
export const CACHE_TTL = Object.freeze({
  /** HL /info for public market types: short, so prices stay live while bursts are absorbed. */
  hlInfoFast: 2,
  /** HL /info for slow-moving public types (meta, spotMeta, perpDexs). */
  hlInfoSlow: 60,
  /** HL /info candleSnapshot. */
  hlCandles: 10,
  /** Aster public market data (/fapi/v1|v3 GET). */
  asterMarket: 2,
  /** Aster exchangeInfo. */
  asterExchangeInfo: 60,
  /** Binance public market data. */
  binance: 5,
  /** CoinGecko: hard upstream rate limit, cached aggressively (spec §2). */
  coingecko: 60,
  /** Fear & Greed index: updated daily upstream, cached aggressively (spec §2). */
  feargreed: 600,
  /** LI.FI GET (chains, tokens, quote, status). */
  lifi: 10,
  /** 1inch token list. */
  oneinchTokens: 3600,
  /** 1inch quote (a price estimate, not an order). */
  oneinchQuote: 5,
  /** News, aggregated and per source (spec §4.1: 300 s). */
  news: 300,
  /** Image proxy. */
  image: 3600,
});

/** Session and fresh-auth lifetimes (spec §4.2: session JWT 15 min; fresh-auth "last N minutes", N = 5). */
export const AUTH_TTL = Object.freeze({ sessionSec: 15 * 60, nonceSec: 5 * 60, freshAuthSec: 5 * 60 });

/**
 * Card-plane timers (spec §4.2, §7, §9). These are the defaults; tests pass shorter values or jump the clock
 * (playbook no-waiting rule) and also check these exact values by clock jump.
 */
export const CARD_TIMERS = Object.freeze({
  /** Reconcile loop interval (spec §4.2: 10 s). */
  reconcileIntervalMs: 10_000,
  /** How long a reported relay tx may take to appear (spec §7: txVisibleWaitMs 60 s). */
  txVisibleWaitMs: 60_000,
  /** Poll step while waiting for a tx to appear. */
  txVisiblePollMs: 2_000,
  /** A submitted relay order whose deposit has not landed expires (spec §7: submittedTimeoutMs 10 min). */
  submittedTimeoutMs: 10 * 60_000,
  /** Processing grace after invoice expiry before an operation goes to review (spec §9: 30 min). */
  processingGraceMs: 30 * 60_000,
  /** An operation stuck in submitting (no invoice ever came back) fails after this long. */
  submittingTimeoutMs: 30 * 60_000,
  /** Apple Pay waiting window and OTP lifetime (spec §7, §8: 10 min). */
  applePayWindowSec: 10 * 60,
  otpTtlSec: 10 * 60,
});
export type CardTimers = { -readonly [K in keyof typeof CARD_TIMERS]: number };

export type AsterNetwork = "testnet" | "mainnet";
export type HlNetwork = "testnet" | "mainnet";
/** The one switch between test and live (SPEC_NOTES N-059). */
export type NetworkMode = "test" | "live";

export type Config = Readonly<{
  /** test: HL testnet, Aster testnet, izipay mock, Relay stub. live: all four live (SPEC_NOTES N-059). */
  networkMode: NetworkMode;
  /** CONFIRM_MAINNET as given; live mode refuses to start unless it is the exact expected value. */
  confirmMainnet: string;
  /** Settings that were set by hand to the other mode's value (a mixed state; the boot refuses it). */
  modeConflicts: readonly string[];
  /** True when REDIS_URL was set (live mode refuses the dev default). */
  redisUrlSet: boolean;
  /** Hyperliquid network for /api/hl/* and the /ws relay; /api/hl-testnet/* is always the testnet (spec §4.1). */
  hlNetwork: HlNetwork;
  port: number;
  nodeEnv: string;
  allowedOrigins: readonly string[];
  redisUrl: string;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  /** Proxy addresses whose X-Forwarded-For is trusted for the client IP (SPEC_NOTES N-028). Empty = none. */
  trustProxy: readonly string[];
  oneinchApiKey: string;
  lifiApiKey: string;
  asterNetwork: AsterNetwork;
  asterSignerAddress: string;
  asterSignerPrivateKey: string;
  agentKeyEncryptionSecret: string;
  xBearerToken: string;
  /** Card plane (spec §3 to §8). Off unless CARDS_ENABLED=true (SPEC_NOTES N-038). */
  cardsEnabled: boolean;
  /** Postgres for the card plane (SPEC_NOTES N-037) and the STTMA presets (spec §4.3.8). Empty = those routes answer 503. */
  databaseUrl: string;
  /** STTMA Official preset signing (spec §4.3.8, §12): Ed25519, private key PEM or base64 PKCS#8; public key PEM, base64 SPKI or base64 raw 32 bytes. Either missing = indicator routes answer 503. */
  indicatorSigningPrivateKey: string;
  indicatorSigningPublicKey: string;
  izipayMode: "mock" | "sandbox" | "live";
  izipayLiveWrites: boolean;
  izipayBaseUrl: string;
  izipayApiKey: string;
  izipayApiSecret: string;
  izipayWebhookSecret: string;
  izipayWebhookUrl: string;
  izipayAccountRef: string;
  izipayRateBudgetPerMin: number;
  /** izipay card type for new cards: a Mastercard type only (spec §3; SPEC_NOTES N-079). */
  izipayCardType: IzipayCardType;
  cardDataEncKey: string;
  relayMode: "live" | "stub";
  relayApiUrl: string;
  relayApiKey: string;
  relayAllowedTargets: readonly string[];
  relayOriginChainId: number;
  usdgAddress: string;
  /** On-chain payer check endpoints (SPEC_NOTES N-075); empty = the free public default for NETWORK_MODE. */
  payerUrls: { trc20: string; bsc: string; eth: string; polygon: string };
  /** Optional free TronGrid key: raises TronGrid's rate limit for the payer check. Never logged. */
  trongridApiKey: string;
  sessionJwtSecret: string;
  siweDomain: string;
  siweUri: string;
  /** Chain ids a sign-in message may name (SPEC_NOTES N-036). */
  siweChainIds: readonly number[];
  /** Unmatched provider events are retired after this many hours (SPEC_NOTES N-047). */
  cardEventRetireHours: number;
  /** Provider B (spec §9 program redundancy): its name once chosen, and its webhook secret (SPEC_NOTES N-051). */
  providerBName: string;
  providerBWebhookSecret: string;
  /** ISO country codes where card creation is allowed (mirrors izipay's list; empty = blocked, SPEC_NOTES N-053). */
  cardCountries: readonly string[];
  /** Folder for the downloaded IP-country file (SPEC_NOTES N-053). */
  geoipDir: string;
  geoipRefreshHours: number;
  screeningRefreshHours: number;
  /** Operator float address on the settlement chain; empty = no float is used (spec §3, SPEC_NOTES N-055). */
  operatorFloatAddress: string;
  /** Read-only RPC on the settlement chain (float balance on the status page). */
  settlementRpcUrl: string;
  /** Telegram alert bot (SPEC_NOTES N-056): token, the alert group, and the staff group slot (unused, empty). */
  telegramBotToken: string;
  alertChatId: string;
  staffChatId: string;
}>;

type Env = Record<string, string | undefined>;

const str = (env: Env, key: string, fallback = ""): string => {
  const v = env[key]?.trim();
  return v === undefined || v === "" ? fallback : v;
};

/** An https URL, or empty (no plain http: a chain answer decides whether a payment counts). */
const httpsOrEmpty = (env: Env, key: string): string => {
  const v = str(env, key);
  if (v === "") return "";
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`${key} must be an https URL`);
  }
  if (u.protocol !== "https:") throw new Error(`${key} must be an https URL`);
  return v.replace(/\/+$/, "");
};

const int = (env: Env, key: string, fallback: number, min: number, max: number): number => {
  const raw = str(env, key);
  if (raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${key} must be a whole number`);
  const n = Number(raw);
  if (n < min || n > max) throw new Error(`${key} must be between ${String(min)} and ${String(max)}`);
  return n;
};

const oneOf = <T extends string>(env: Env, key: string, allowed: readonly T[], fallback: T): T => {
  const raw = str(env, key);
  if (raw === "") return fallback;
  if (!(allowed as readonly string[]).includes(raw)) throw new Error(`${key} must be one of ${allowed.join(", ")}`);
  return raw as T;
};

/** A secret shorter than `min` characters counts as missing (spec §12: "random string ≥ 32 chars"). */
const secret = (env: Env, key: string, min: number): string => {
  const v = str(env, key);
  return v.length >= min ? v : "";
};

/** Loads and validates settings. Throws only on a malformed value, never on an empty optional one. */
export function loadConfig(env: Env = process.env): Config {
  // One switch (SPEC_NOTES N-059): NETWORK_MODE sets all four venues and providers. A per-setting value may still be
  // given, but only if it agrees; a disagreement is kept in modeConflicts and the boot refuses it.
  const networkMode = oneOf(env, "NETWORK_MODE", ["test", "live"] as const, "test");
  const live = networkMode === "live";
  const conflicts: string[] = [];
  const follow = <T extends string>(key: string, allowed: readonly [T, T], testValue: T, liveValue: T): T => {
    const want = live ? liveValue : testValue;
    const got = oneOf(env, key, allowed, want);
    if (got !== want) conflicts.push(`${key}=${got}`);
    return want;
  };
  const hlNetwork = follow("HL_NETWORK", ["testnet", "mainnet"] as const, "testnet", "mainnet");
  const asterNetwork = follow("ASTER_NETWORK", ["testnet", "mainnet"] as const, "testnet", "mainnet");
  // izipay has two test-side modes: mock (in-process simulator, default) and sandbox (izipay with an izpk_test_ key,
  // SPEC_NOTES N-065). Both belong to test mode; live belongs to live mode.
  const izipayRaw = oneOf(env, "IZIPAY_MODE", ["mock", "sandbox", "live"] as const, live ? "live" : "mock");
  const izipayMode: "mock" | "sandbox" | "live" = live ? "live" : izipayRaw === "live" ? "mock" : izipayRaw;
  if ((izipayRaw === "live") !== live) conflicts.push(`IZIPAY_MODE=${izipayRaw}`);
  const relayMode = follow("RELAY_MODE", ["stub", "live"] as const, "stub", "live");
  // Production frontend (SPEC_NOTES N-131): live mode defaults to the project domain; test and dev stay local.
  const site = live ? PRODUCTION_ORIGIN : "";
  return Object.freeze({
    networkMode,
    confirmMainnet: str(env, "CONFIRM_MAINNET"),
    modeConflicts: Object.freeze(conflicts),
    redisUrlSet: str(env, "REDIS_URL") !== "",
    hlNetwork,
    // Spec default is 3001; this machine runs the backend on 3011 (spec §12, §13; SPEC_NOTES N-014).
    port: int(env, "PORT", 3011, 1, 65535),
    nodeEnv: str(env, "NODE_ENV", "development"),
    allowedOrigins: Object.freeze(
      str(env, "ALLOWED_ORIGINS", site)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
    // Spec default is redis://localhost:6379; DB 11 on this shared machine (SPEC_NOTES N-009).
    redisUrl: str(env, "REDIS_URL", "redis://localhost:6379/11"),
    rateLimitMax: int(env, "RATE_LIMIT_MAX", 200, 1, 1_000_000),
    rateLimitWindowMs: int(env, "RATE_LIMIT_WINDOW_MS", 60_000, 1_000, 86_400_000),
    // Only the listed proxy addresses (IPs or CIDRs, e.g. the Next.js frontend) may set the client IP (N-028).
    trustProxy: str(env, "TRUST_PROXY")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    oneinchApiKey: str(env, "ONEINCH_API_KEY"),
    // Spec §4.1 injects a LI.FI key but §12 names no variable for it (SPEC_NOTES N-023). Optional.
    lifiApiKey: str(env, "LIFI_API_KEY"),
    // Aster runs a documented testnet (SPEC_NOTES N-016). Testnet is the default until the owner says mainnet (N-008).
    asterNetwork,
    asterSignerAddress: str(env, "ASTER_SIGNER_ADDRESS"),
    asterSignerPrivateKey: str(env, "ASTER_SIGNER_PRIVATE_KEY"),
    agentKeyEncryptionSecret: secret(env, "AGENT_KEY_ENCRYPTION_SECRET", 32),
    xBearerToken: str(env, "X_BEARER_TOKEN"),
    // Card plane (spec §12 planned list, plus N-037 DATABASE_URL and N-038 CARDS_ENABLED).
    cardsEnabled: oneOf(env, "CARDS_ENABLED", ["true", "false"] as const, "false") === "true",
    databaseUrl: str(env, "DATABASE_URL"),
    indicatorSigningPrivateKey: str(env, "INDICATOR_SIGNING_PRIVATE_KEY"),
    indicatorSigningPublicKey: str(env, "INDICATOR_SIGNING_PUBLIC_KEY"),
    izipayMode,
    izipayLiveWrites: oneOf(env, "IZIPAY_LIVE_WRITES", ["true", "false"] as const, "false") === "true",
    // one base URL for sandbox and live; the key decides (SPEC_NOTES N-065)
    izipayBaseUrl: str(env, "IZIPAY_BASE_URL", "https://izipay.me/api/v1"),
    izipayApiKey: str(env, "IZIPAY_API_KEY"),
    izipayApiSecret: str(env, "IZIPAY_API_SECRET"),
    izipayWebhookSecret: secret(env, "IZIPAY_WEBHOOK_SECRET", 32),
    izipayWebhookUrl: str(env, "IZIPAY_WEBHOOK_URL"),
    izipayAccountRef: str(env, "IZIPAY_ACCOUNT_REF", "primary"),
    izipayRateBudgetPerMin: int(env, "IZIPAY_RATE_BUDGET_PER_MIN", 30, 1, 10_000),
    izipayCardType: oneOf(env, "IZIPAY_CARD_TYPE", MASTERCARD_TYPES, DEFAULT_CARD_TYPE),
    cardDataEncKey: secret(env, "CARD_DATA_ENC_KEY", 32),
    relayMode,
    relayApiUrl: str(env, "RELAY_API_URL"),
    relayApiKey: str(env, "RELAY_API_KEY"),
    // TRON addresses are case-sensitive (base58): kept as written; EVM ones are compared case-insensitively.
    relayAllowedTargets: str(env, "RELAY_ALLOWED_TARGETS")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    // Relay's chain id for TRON: the default reload origin is USDT on TRON (spec §7, SPEC_NOTES N-019).
    relayOriginChainId: int(env, "RELAY_ORIGIN_CHAIN_ID", 728126428, 1, 9_999_999_999),
    // no longer needed: settlement is USDT paid straight to izipay (SPEC_NOTES N-066); kept so old settings still load
    usdgAddress: str(env, "USDG_ADDRESS"),
    // on-chain payer check of direct USDT payments (SPEC_NOTES N-075): free public endpoints unless set
    payerUrls: { trc20: httpsOrEmpty(env, "PAYER_TRON_URL"), bsc: httpsOrEmpty(env, "PAYER_RPC_BSC"), eth: httpsOrEmpty(env, "PAYER_RPC_ETH"), polygon: httpsOrEmpty(env, "PAYER_RPC_POLYGON") },
    trongridApiKey: str(env, "TRONGRID_API_KEY"),
    // M5 session (spec §4.2, SPEC_NOTES N-024).
    sessionJwtSecret: secret(env, "SESSION_JWT_SECRET", 32),
    siweDomain: str(env, "SIWE_DOMAIN", live ? new URL(PRODUCTION_ORIGIN).host : "localhost:3007"),
    siweUri: str(env, "SIWE_URI", live ? PRODUCTION_ORIGIN : "http://localhost:3007"),
    // Ethereum, Arbitrum (Hyperliquid's bridge chain) and Arbitrum Sepolia (its testnet) unless set (N-036).
    siweChainIds: chainIds(str(env, "SIWE_CHAIN_IDS", "1,42161,421614")),
    cardEventRetireHours: int(env, "CARD_EVENT_RETIRE_HOURS", 168, 1, 8760),
    providerBName: str(env, "PROVIDER_B_NAME"),
    providerBWebhookSecret: secret(env, "PROVIDER_B_WEBHOOK_SECRET", 32),
    cardCountries: countries(str(env, "CARD_COUNTRIES")),
    geoipDir: str(env, "GEOIP_DIR", "data/geoip"),
    geoipRefreshHours: int(env, "GEOIP_REFRESH_HOURS", 168, 1, 8760),
    screeningRefreshHours: int(env, "SCREENING_REFRESH_HOURS", 6, 1, 168),
    operatorFloatAddress: str(env, "OPERATOR_FLOAT_ADDRESS"),
    settlementRpcUrl: str(env, "SETTLEMENT_RPC_URL"),
    telegramBotToken: str(env, "TELEGRAM_BOT_TOKEN"),
    alertChatId: str(env, "ALERT_CHAT_ID"),
    staffChatId: str(env, "STAFF_CHAT_ID"),
  });
}

/** Parses a comma list of two-letter country codes (upper case); a malformed entry stops the boot. */
function countries(raw: string): readonly string[] {
  const list = raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  for (const c of list) if (!/^[A-Z]{2}$/.test(c)) throw new Error(`CARD_COUNTRIES has a bad entry: ${c.slice(0, 10)}`);
  return Object.freeze([...new Set(list)]);
}

/** Parses a comma list of positive chain ids; a malformed entry stops the boot with a clear message. */
function chainIds(raw: string): readonly number[] {
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
  for (const id of ids) if (!/^\d{1,12}$/.test(id) || Number(id) < 1) throw new Error(`SIWE_CHAIN_IDS has a bad entry: ${id.slice(0, 20)}`);
  return Object.freeze(ids.map(Number));
}
