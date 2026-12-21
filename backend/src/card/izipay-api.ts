/**
 * izipay Business API facts (SPEC_NOTES N-065, from https://izipay.me/api-docs/ read 2026-12-18) and the small
 * pure helpers the client, the mock and the webhook inbox share.
 *
 * - One base URL for sandbox and live: the key decides (izpk_test_ = sandbox data, izpk_live_ = live).
 * - Bearer auth; optional request signing with the izps_ secret: hex HMAC-SHA256 over
 *   `timestamp\nMETHOD\npath_with_query\nraw_body` in X-Timestamp / X-Signature.
 * - Idempotency header X-Idempotency-Key; 429 RATE_LIMITED carries Retry-After (seconds).
 * - Envelope {"success": true, "data": ...} or {"success": false, "error": {"code", "message"}}.
 * - Webhooks: X-Izipay-Signature = hex HMAC-SHA256 of the raw body; envelope {id, type, created (unix s), data}.
 * - Card top-ups accept USDT only, on TRC-20 (default), BSC, Ethereum and Polygon.
 */
import { createHmac } from "node:crypto";

export const IZIPAY_BASE_URL = "https://izipay.me/api/v1";
/** The path prefix the signature covers (the docs sign `/api/v1/cards?limit=50`, not `/cards?limit=50`). */
export const IZIPAY_PATH_PREFIX = "/api/v1";
export const IDEMPOTENCY_HEADER = "x-idempotency-key";
export const WEBHOOK_SIGNATURE_HEADER = "x-izipay-signature";

/** The only card product (spec §3: one reloadable virtual Mastercard; phone wallets are "preferred"). */
export const PRODUCT = "mastercard";
/**
 * izipay Mastercard card types we may issue (SPEC_NOTES N-079). Visa types are never allowed (spec §3 says
 * Mastercard). The default is `mastercard_online`, the plain virtual Mastercard: izipay closed `mastercard_applepay`
 * (the one that also goes into Apple Pay and Google Pay) for new cards, for every account. Spec §3 requires a
 * Mastercard; the phone wallet is "preferred", so it waits until izipay reopens that type.
 */
export const MASTERCARD_TYPES = ["mastercard_applepay", "mastercard_online", "mastercard_5556"] as const;
export type IzipayCardType = (typeof MASTERCARD_TYPES)[number];
export const DEFAULT_CARD_TYPE: IzipayCardType = "mastercard_online";
/** Only this type can be added to a phone wallet (izipay: apple-pay-code is mastercard_applepay only). */
export const PHONE_WALLET_CARD_TYPE: IzipayCardType = "mastercard_applepay";
/**
 * GET /balance price fields per type (first one present wins) and the top-up commission field. izipay: the
 * visa_* commission covers cards starting 4, 5378 and 5556; the mastercard_* one the other cards.
 */
export const CARD_TYPE_PRICING: Readonly<Record<IzipayCardType, { issue: readonly string[]; commission: string }>> = Object.freeze({
  mastercard_applepay: { issue: ["mastercard_issue_usd"], commission: "mastercard_topup_commission_pct" },
  mastercard_online: { issue: ["mastercard_537882_issue_usd", "visa_issue_usd"], commission: "visa_topup_commission_pct" },
  mastercard_5556: { issue: ["mastercard_5556_issue_usd"], commission: "visa_topup_commission_pct" },
});
/** Our own cosmetic choice (the Card page's metal finishes, SPEC_NOTES N-120); izipay has no finish field, it is never sent. */
export const FINISHES = Object.freeze(["titanium", "midnight", "cobalt"]);

export type PayNetwork = "trc20" | "bsc" | "eth" | "polygon";
export const PAY_NETWORKS: readonly PayNetwork[] = ["trc20", "bsc", "eth", "polygon"];
export const DEFAULT_PAY_NETWORK: PayNetwork = "trc20";

/** Relay's chain id for TRON (checked against api.relay.link/chains). */
export const TRON_CHAIN_ID = 728126428;

type NetworkInfo = { payCurrency: string; chainId: number; usdt: string; decimals: number };
/**
 * Accepted USDT top-up rails (izipay `pay_currency`), the chain each lives on, and the USDT contract there (public,
 * well-known contracts; used only for live direct-payment steps). Test modes never use these contracts.
 */
export const NETWORKS: Readonly<Record<PayNetwork, NetworkInfo>> = Object.freeze({
  trc20: { payCurrency: "usdttrc20", chainId: TRON_CHAIN_ID, usdt: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", decimals: 6 },
  bsc: { payCurrency: "usdtbsc", chainId: 56, usdt: "0x55d398326f99059fF775485246999027B3197955", decimals: 18 },
  eth: { payCurrency: "usdterc20", chainId: 1, usdt: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6 },
  polygon: { payCurrency: "usdtpoly", chainId: 137, usdt: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6 },
});

/** The network for an izipay pay_currency or network value (aliases from the docs), or null. */
export function networkOf(v: string | null | undefined): PayNetwork | null {
  const s = (v ?? "").toLowerCase();
  if (s === "trc20" || s === "tron" || s === "usdttrc20") return "trc20";
  if (s === "bsc" || s === "bep20" || s === "usdtbsc" || s === "usdtbep20") return "bsc";
  if (s === "eth" || s === "erc20" || s === "usdterc20") return "eth";
  if (s === "polygon" || s === "matic" || s === "usdtpoly") return "polygon";
  return null;
}

export function isPayNetwork(v: unknown): v is PayNetwork {
  return typeof v === "string" && (PAY_NETWORKS as readonly string[]).includes(v);
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

/**
 * Dollars as decimal text to whole cents, exactly (never through a float). Digits past the cent are dropped toward
 * zero (a balance of 12.349 shows as 12.34: never more than izipay holds). Null for anything that is not a number.
 */
export function usdToCents(text: string | null): number | null {
  if (text === null || !DECIMAL.test(text)) return null;
  const neg = text.startsWith("-");
  const [int = "0", frac = ""] = text.replace("-", "").split(".");
  const cents = Number(int) * 100 + Number(frac.padEnd(2, "0").slice(0, 2));
  if (!Number.isSafeInteger(cents)) return null;
  return neg ? -cents : cents;
}

/** Whole cents as dollar text with two decimals ("25.00"), for request bodies. */
export function centsToUsd(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new Error("cents must be a non-negative integer");
  return `${String(Math.floor(cents / 100))}.${String(cents % 100).padStart(2, "0")}`;
}

/** Decimal token text to base units for `decimals`, exactly; null when it has more digits than the token. */
export function toBaseUnits(text: string, decimals: number): bigint | null {
  // plain character checks, no pattern: the text comes from izipay
  const parts = text.split(".");
  const digits = (s: string) => {
    if (s.length === 0 || s.length > 40) return false;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 48 || c > 57) return false;
    }
    return true;
  };
  if (parts.length > 2 || !parts.every(digits)) return null;
  const [int = "0", frac = ""] = parts;
  let end = frac.length;
  while (end > 0 && frac[end - 1] === "0") end--;
  const trimmed = frac.slice(0, end);
  if (trimmed.length > decimals) return null;
  return BigInt(int) * 10n ** BigInt(decimals) + BigInt(trimmed.padEnd(decimals, "0") || "0");
}

/** The request signature (docs "Request signing"): lowercase hex HMAC-SHA256. A GET signs an empty body. */
export function signRequest(secret: string, timestampSec: number, method: string, pathWithQuery: string, rawBody: string): string {
  return createHmac("sha256", secret).update(`${String(timestampSec)}\n${method.toUpperCase()}\n${pathWithQuery}\n${rawBody}`).digest("hex");
}

/** The webhook signature: lowercase hex HMAC-SHA256 of the raw body with the endpoint's signing secret. */
export function signWebhook(secret: string, raw: string | Buffer): string {
  return createHmac("sha256", secret).update(raw).digest("hex");
}

/** Error codes where trying again later with the same idempotency key is the documented answer. */
export const RETRYABLE_CODES: ReadonlySet<string> = new Set(["IN_PROGRESS", "CARD_BUSY", "FREEZE_FAILED", "RETURN_FAILED", "CARD_BALANCE_UNAVAILABLE", "PAYMENT_PROVIDER_ERROR", "CARD_SERVICE_UNAVAILABLE", "NETWORK_UNAVAILABLE", "INTERNAL_ERROR", "TEMPORARY_ERROR"]);
/** 429 codes that a short wait does not fix (daily caps, open top-ups, sandbox caps). */
export const LIMIT_CODES: ReadonlySet<string> = new Set(["DAILY_LIMIT_REACHED", "TOO_MANY_OPEN_TOPUPS", "SANDBOX_LIMIT_REACHED", "SANDBOX_LIMIT"]);
