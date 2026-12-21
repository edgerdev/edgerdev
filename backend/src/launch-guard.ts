/**
 * Mainnet switch guard (SPEC_NOTES N-059; spec §10 launch gates). Runs at boot, before anything starts.
 *
 * - Mixed states are refused in both modes: every venue and provider follows NETWORK_MODE.
 * - Test mode refuses CONFIRM_MAINNET (it belongs to live mode only).
 * - Live mode refuses to start unless CONFIRM_MAINNET is the exact expected value, NODE_ENV is production,
 *   ALLOWED_ORIGINS names real https domains only (spec §10: "the production frontend domain only"), sign-in
 *   points at one of them, and every secret is present and rotated from dev values (spec §10). Cards in live mode
 *   wait for the izipay sandbox check to pass (M7) and for live Relay (M8), so CARDS_ENABLED=true is refused there
 *   for now.
 *
 * Messages name settings, never values.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";

/** The exact value CONFIRM_MAINNET must hold for a live boot. Typed by the owner on the server only. */
export const CONFIRM_MAINNET_VALUE = "EDGER-ONE-MAINNET-YES";

/** Secrets that must be rotated from their dev values before the first live request (spec §10). */
export const ROTATED_SECRETS = {
  SESSION_JWT_SECRET: "sessionJwtSecret",
  AGENT_KEY_ENCRYPTION_SECRET: "agentKeyEncryptionSecret",
  CARD_DATA_ENC_KEY: "cardDataEncKey",
  IZIPAY_API_KEY: "izipayApiKey",
  IZIPAY_API_SECRET: "izipayApiSecret",
  IZIPAY_WEBHOOK_SECRET: "izipayWebhookSecret",
  PROVIDER_B_WEBHOOK_SECRET: "providerBWebhookSecret",
  RELAY_API_KEY: "relayApiKey",
  ASTER_SIGNER_PRIVATE_KEY: "asterSignerPrivateKey",
  ONEINCH_API_KEY: "oneinchApiKey",
  LIFI_API_KEY: "lifiApiKey",
  INDICATOR_SIGNING_PRIVATE_KEY: "indicatorSigningPrivateKey",
} as const satisfies Record<string, keyof Config>;

/** The redis URL the code uses when none is set (dev machine, DB 11). */
export const DEV_REDIS_URL = "redis://localhost:6379/11";

/**
 * Fingerprints of the private keys printed in public dev tools (Hardhat / Anvil accounts 0 to 2): never a live
 * signer. Kept as fingerprints so no key, even a public one, sits in the code.
 */
const PUBLIC_DEV_KEY_PRINTS = new Set(["bc1a50966c9e6486", "8335c55334821eef", "b26ab6529d20ebeb"]);

/** Words that mark a placeholder, sample or dev value. */
const DEV_WORDS = ["dev", "test", "example", "sample", "changeme", "change", "placeholder", "dummy", "local", "secret", "password", "todo", "xxxx"] as const;

/**
 * The runs of letters in a value, lower case ("dev-session_Secret1" gives dev, session, secret). A placeholder word
 * counts only as a whole run, so a random secret that happens to contain "dev" inside a longer run is not refused.
 */
function letterWords(value: string): string[] {
  const words: string[] = [];
  let cur = "";
  for (const ch of value.toLowerCase()) {
    if (ch >= "a" && ch <= "z") cur += ch;
    else if (cur) {
      words.push(cur);
      cur = "";
    }
  }
  if (cur) words.push(cur);
  return words;
}

/** A short fingerprint of a value (first 16 hex of SHA-256): enough to recognise a dev value, never to recover it. */
export const fingerprint = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 16);

export const FINGERPRINT_FILE = fileURLToPath(new URL("../config/dev-secret-fingerprints.json", import.meta.url));

/** Reads the dev fingerprints written by `npm run dev-fingerprints`; missing file = empty list. */
export function loadDevFingerprints(file = FINGERPRINT_FILE): ReadonlySet<string> {
  if (!existsSync(file)) return new Set();
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { fingerprints?: unknown };
  return new Set(Array.isArray(parsed.fingerprints) ? parsed.fingerprints.filter((f): f is string => typeof f === "string") : []);
}

/** Why a secret value looks like a dev value, or null. */
export function devValueReason(value: string, devPrints: ReadonlySet<string>): string | null {
  if (devPrints.has(fingerprint(value))) return "is a dev value";
  if (letterWords(value).some((t) => DEV_WORDS.some((w) => t === w || t === `${w}s` || t === `${w}ing`) || t.startsWith("xxxx") || t.startsWith("changeme"))) return "looks like a placeholder";
  if (new Set(value).size < 12) return "is too simple";
  if (PUBLIC_DEV_KEY_PRINTS.has(fingerprint(value.toLowerCase().replace(/^0x/, "")))) return "is a public dev key";
  return null;
}

/** Why an origin is not a real production domain, or null. */
export function originProblem(origin: string): string | null {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return "is not a URL";
  }
  if (u.protocol !== "https:") return "is not https";
  if (u.origin !== origin) return "must be a bare origin (https://host, no path or slash)";
  const host = u.hostname;
  if (host.includes("*")) return "has a wildcard";
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith("[")) return "is an IP address";
  if (!host.includes(".")) return "is not a public domain";
  if (/(^|\.)(localhost|local|test|invalid|example|internal|lan|home)$/.test(host) || /(^|\.)example\.(com|net|org)$/.test(host)) return "is not a production domain";
  return null;
}

export type GuardInput = { config: Config; devPrints?: ReadonlySet<string> };

/** Every reason this config may not boot; empty = fine. */
export function launchProblems({ config, devPrints = loadDevFingerprints() }: GuardInput): string[] {
  const p: string[] = [];
  if (config.modeConflicts.length) p.push(`mixed test and live settings: NETWORK_MODE=${config.networkMode} but ${config.modeConflicts.join(", ")}`);
  if (config.networkMode === "test") {
    if (config.confirmMainnet !== "") p.push("CONFIRM_MAINNET is set but NETWORK_MODE is test: remove it");
    return p;
  }

  // ---- live mode ----
  if (config.confirmMainnet !== CONFIRM_MAINNET_VALUE) p.push("CONFIRM_MAINNET is not the expected value");
  if (devPrints.size === 0) p.push("config/dev-secret-fingerprints.json is missing or empty: the dev-value check cannot run");
  if (config.nodeEnv !== "production") p.push("NODE_ENV must be production");
  if (config.allowedOrigins.length === 0) p.push("ALLOWED_ORIGINS is empty (spec §10: the production frontend domain only)");
  for (const [i, o] of config.allowedOrigins.entries()) {
    const why = originProblem(o);
    if (why) p.push(`ALLOWED_ORIGINS entry ${String(i + 1)} ${why}`);
  }
  if (!config.allowedOrigins.includes(config.siweUri)) p.push("SIWE_URI must be one of ALLOWED_ORIGINS");
  if (!config.allowedOrigins.some((o) => URL.canParse(o) && new URL(o).host === config.siweDomain)) p.push("SIWE_DOMAIN must be the host of one of ALLOWED_ORIGINS");
  if (!config.sessionJwtSecret) p.push("SESSION_JWT_SECRET is missing (at least 32 characters)");
  if (!config.agentKeyEncryptionSecret) p.push("AGENT_KEY_ENCRYPTION_SECRET is missing (at least 32 characters)");
  if (!config.redisUrlSet || config.redisUrl === DEV_REDIS_URL) p.push("REDIS_URL must be set to the production Redis (not the dev default)");
  if (config.asterSignerPrivateKey && !config.asterSignerAddress) p.push("ASTER_SIGNER_ADDRESS is missing for the set signer key");

  if (config.cardsEnabled) {
    p.push("CARDS_ENABLED=true in live mode waits for the izipay sandbox check (M7, scripts/izipay-sandbox-check.ts) and live Relay (M8)");
    if (!config.databaseUrl) p.push("DATABASE_URL is missing");
    if (!config.izipayApiKey.startsWith("izpk_live_")) p.push("IZIPAY_API_KEY must be a live key (izpk_live_)");
    if (!config.izipayLiveWrites) p.push("IZIPAY_LIVE_WRITES must be true");
    for (const [name, v] of [
      ["IZIPAY_BASE_URL", config.izipayBaseUrl],
      ["IZIPAY_API_SECRET", config.izipayApiSecret],
      ["IZIPAY_WEBHOOK_SECRET", config.izipayWebhookSecret],
      ["CARD_DATA_ENC_KEY", config.cardDataEncKey],
      ["RELAY_API_URL", config.relayApiUrl],
      ["RELAY_API_KEY", config.relayApiKey],
    ] as const)
      if (!v) p.push(`${name} is missing`);
    if (!config.izipayWebhookUrl.startsWith("https://")) p.push("IZIPAY_WEBHOOK_URL must be our public https webhook URL");
    if (config.relayAllowedTargets.length === 0) p.push("RELAY_ALLOWED_TARGETS is empty");
    if (config.cardCountries.length === 0) p.push("CARD_COUNTRIES is empty (card ordering would be closed everywhere)");
  }

  // spec §10: every secret rotated from its dev value; and no secret reused for another
  const seen = new Map<string, string>();
  for (const [name, field] of Object.entries(ROTATED_SECRETS)) {
    const v = config[field];
    if (!v) continue;
    const why = devValueReason(v, devPrints);
    if (why) p.push(`${name} ${why}: rotate it`);
    const fp = fingerprint(v);
    const other = seen.get(fp);
    if (other) p.push(`${name} is the same value as ${other}: use a separate value`);
    seen.set(fp, name);
  }
  return p;
}

/** Throws one plain message listing every problem (names only, never values). */
export function assertLaunchMode(input: GuardInput): void {
  const p = launchProblems(input);
  if (p.length) throw new Error(`${input.config.networkMode} mode refused (SPEC_NOTES N-059): ${p.join("; ")}`);
}
