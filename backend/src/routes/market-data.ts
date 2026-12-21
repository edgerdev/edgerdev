/**
 * Market data (spec §4.1 market-data): Binance, CoinGecko, Fear & Greed and LI.FI, all cached (spec §2: hard-limited
 * upstreams are cached aggressively). The LI.FI key, when set, is added server-side only (spec §2).
 */
import type { FastifyInstance } from "fastify";
import { CACHE_TTL } from "../config.js";
import type { Ctx } from "../context.js";
import { cachedGetProxy, callUpstream, cleanPath, sendUpstream } from "../lib/cached-proxy.js";

/** Fixed upstream hosts for market data. */
export const UPSTREAM = {
  binance: "https://api.binance.com",
  /** Binance's public market-data host, used when api.binance.com fails (SPEC_NOTES N-027). */
  binanceData: "https://data-api.binance.vision",
  coingecko: "https://api.coingecko.com",
  feargreed: "https://api.alternative.me",
  lifi: "https://li.quest",
} as const;

/** How long api.binance.com gets before the public data host is asked instead. */
export const BINANCE_PRIMARY_TIMEOUT_MS = 4000;

/** Registers the Binance, CoinGecko, Fear & Greed and LI.FI proxies. */
export function marketDataRoutes(ctx: Ctx) {
  return (app: FastifyInstance, _o: unknown, done: (e?: Error) => void): void => {
    const common = { fetch: ctx.fetch, cache: ctx.cache };
    cachedGetProxy(app, { ...common, prefix: "/binance", base: UPSTREAM.binance, fallback: { base: UPSTREAM.binanceData, primaryTimeoutMs: BINANCE_PRIMARY_TIMEOUT_MS }, name: "binance", allow: (p) => /^api\/v3\/[A-Za-z0-9/]+$/.test(p), ttl: () => CACHE_TTL.binance });
    cachedGetProxy(app, { ...common, prefix: "/coingecko", base: UPSTREAM.coingecko, name: "coingecko", allow: (p) => /^api\/v3\/[A-Za-z0-9_\-/]+$/.test(p), ttl: () => CACHE_TTL.coingecko });
    cachedGetProxy(app, { ...common, prefix: "/feargreed", base: UPSTREAM.feargreed, name: "feargreed", allow: (p) => /^fng\/?$/.test(p), ttl: () => CACHE_TTL.feargreed });

    const lifiHeaders = (): Record<string, string> => (ctx.config.lifiApiKey ? { "x-lifi-api-key": ctx.config.lifiApiKey } : {});
    // v1 paths only, no empty segment (a trailing slash would dodge the fresh rule below)
    const lifiAllow = (p: string) => /^v1(\/[A-Za-z0-9]+)+$/.test(p);
    // quotes carry the transaction the wallet signs (swaps, N-129) and status is polled: both always fresh
    cachedGetProxy(app, { ...common, prefix: "/lifi-api", base: UPSTREAM.lifi, name: "lifi", allow: lifiAllow, ttl: () => CACHE_TTL.lifi, headers: lifiHeaders, fresh: (p) => /^v1\/(quote|status)(\/|$)/.test(p) });

    /** POST /api/lifi-api/v1/*: route and quote requests (not cached: each is a fresh calculation). */
    app.post("/lifi-api/*", async (req, reply) => {
      const path = cleanPath((req.params as { "*": string })["*"]);
      if (path === null || !lifiAllow(path)) return reply.code(404).send({ error: "not found" });
      const up = await callUpstream(ctx.fetch, `${UPSTREAM.lifi}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...lifiHeaders() },
        body: JSON.stringify(req.body ?? {}),
      }, { retries: 0 });
      return sendUpstream(reply, up);
    });
    done();
  };
}
