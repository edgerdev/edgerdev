import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { BaseWallet } from "ethers";
import { loadConfig } from "../src/config.js";
import { buildServer, type Deps } from "../src/index.js";
import type { FetchLike } from "../src/lib/fetcher.js";
import { memoryStore, type Store } from "../src/lib/store.js";

export const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

export type Call = { url: string; method: string; headers: Record<string, string>; body: string };
export type Responder = (call: Call) => Response | Promise<Response>;

/** A recording fetch. Throws for any URL the responder does not answer. */
export function fakeFetch(respond: Responder): FetchLike & { calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (input: string, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const call: Call = { url: input, method: (init.method ?? "GET").toUpperCase(), headers, body: typeof init.body === "string" ? init.body : "" };
    calls.push(call);
    return respond(call);
  }) as FetchLike & { calls: Call[] };
  f.calls = calls;
  return f;
}

export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const text = (body: string, type = "application/xml", status = 200): Response => new Response(body, { status, headers: { "content-type": type } });

/** A clock tests can move. */
export function clock(start = Date.parse("2026-12-18T12:00:00Z")) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

export const SECRET = "test-session-secret-0123456789abcdef";

/** A live-mode boot that passes the launch guard (SPEC_NOTES N-059): fresh random secrets on every run. */
export const LIVE_ORIGIN = "https://app.edger-launch-check.com";
export const liveEnv = (): Record<string, string> => ({
  NETWORK_MODE: "live",
  CONFIRM_MAINNET: "EDGER-ONE-MAINNET-YES",
  NODE_ENV: "production",
  ALLOWED_ORIGINS: LIVE_ORIGIN,
  SIWE_DOMAIN: new URL(LIVE_ORIGIN).host,
  SIWE_URI: LIVE_ORIGIN,
  REDIS_URL: "rediss://redis.internal-host.net:6380/0",
  SESSION_JWT_SECRET: randomBytes(32).toString("hex"),
  AGENT_KEY_ENCRYPTION_SECRET: randomBytes(32).toString("hex"),
});
export const AGENT_SECRET = "test-agent-secret-0123456789abcdefgh";

/** Builds the app with a memory store and injected fakes; no network, no Redis. */
export async function makeApp(env: Record<string, string> = {}, deps: Deps & { store?: Store } = {}) {
  const now = deps.now ?? Date.now;
  const config = loadConfig({ NODE_ENV: "test", SESSION_JWT_SECRET: SECRET, AGENT_KEY_ENCRYPTION_SECRET: AGENT_SECRET, SIWE_DOMAIN: "app.example", SIWE_URI: "https://app.example", ...env });
  // venue probes never reach the network in tests unless a test passes its own
  const { app, ctx, cards, ops } = await buildServer(config, { store: memoryStore(now), logger: false, venues: {}, ...deps, now });
  await app.ready();
  return { app, ctx, config, cards, ops };
}

/** An EIP-4361 message. */
export function siweMessage(o: { domain?: string; address: string; uri?: string; chainId?: number; nonce: string; issuedAt: string; statement?: string; expirationTime?: string }): string {
  const lines = [`${o.domain ?? "app.example"} wants you to sign in with your Ethereum account:`, o.address, ""];
  if (o.statement !== undefined) lines.push(o.statement, "");
  else lines.push("");
  lines.push(`URI: ${o.uri ?? "https://app.example"}`, "Version: 1", `Chain ID: ${String(o.chainId ?? 42161)}`, `Nonce: ${o.nonce}`, `Issued At: ${o.issuedAt}`);
  if (o.expirationTime) lines.push(`Expiration Time: ${o.expirationTime}`);
  return lines.join("\n");
}

/** Signs in `wallet` through the real routes and gives the bearer token. */
export async function signIn(app: Awaited<ReturnType<typeof makeApp>>["app"], wallet: BaseWallet, issuedAt: string): Promise<string> {
  const { nonce } = (await app.inject({ method: "GET", url: "/api/auth/nonce" })).json<{ nonce: string }>();
  const message = siweMessage({ address: wallet.address, nonce, issuedAt, statement: "Sign in to EDGER ONE" });
  const signature = await wallet.signMessage(message);
  const res = await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message, signature } });
  if (res.statusCode !== 200) throw new Error(`sign-in failed: ${res.body}`);
  return res.json<{ token: string }>().token;
}

/** Completes a fresh-auth for the session. */
export async function freshAuth(app: Awaited<ReturnType<typeof makeApp>>["app"], wallet: BaseWallet, token: string): Promise<void> {
  const ch = (await app.inject({ method: "POST", url: "/api/auth/fresh/challenge", headers: { authorization: `Bearer ${token}` } })).json<{ domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; message: { nonce: string } & Record<string, unknown> }>();
  const signature = await wallet.signTypedData(ch.domain, ch.types, ch.message);
  const res = await app.inject({ method: "POST", url: "/api/auth/fresh", headers: { authorization: `Bearer ${token}` }, payload: { nonce: ch.message.nonce, signature } });
  if (res.statusCode !== 200) throw new Error(`fresh-auth failed: ${res.body}`);
}
