/**
 * Hyperliquid (spec §4.1 hl): POST /api/hl/info cached per `type`, POST /api/hl/exchange pure passthrough (never
 * cached, never retried), and /api/hl-testnet/* to the HL testnet. HL orders are signed in the user's wallet; the
 * backend only forwards the signed payload (SPEC_NOTES N-007).
 */
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { CACHE_TTL } from "../config.js";
import type { Ctx } from "../context.js";
import { callUpstream, PassThrough, sendUpstream } from "../lib/cached-proxy.js";

/** Hyperliquid REST hosts. */
export const HL_BASE = { mainnet: "https://api.hyperliquid.xyz", testnet: "https://api.hyperliquid-testnet.xyz" } as const;

/**
 * Public /info types and their cache lifetimes (SPEC_NOTES N-022). Any other type (for example a user's state) is
 * passed through uncached, so one user's data is never served to another.
 */
export const HL_PUBLIC_TTL: Record<string, number> = {
  allMids: CACHE_TTL.hlInfoFast,
  l2Book: CACHE_TTL.hlInfoFast,
  metaAndAssetCtxs: CACHE_TTL.hlInfoFast,
  spotMetaAndAssetCtxs: CACHE_TTL.hlInfoFast,
  predictedFundings: CACHE_TTL.hlInfoFast,
  meta: CACHE_TTL.hlInfoSlow,
  spotMeta: CACHE_TTL.hlInfoSlow,
  perpDexs: CACHE_TTL.hlInfoSlow,
  candleSnapshot: CACHE_TTL.hlCandles,
  fundingHistory: CACHE_TTL.hlCandles,
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Stable JSON with sorted keys, for cache keys. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/** Registers /hl/* and /hl-testnet/* (info cached for public types, exchange passed through). */
export function hlRoutes(ctx: Ctx) {
  return (app: FastifyInstance, _o: unknown, done: (e?: Error) => void): void => {
    const post = (base: string, path: string, body: unknown) =>
      callUpstream(ctx.fetch, `${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, { retries: 0 });

    const info = (net: keyof typeof HL_BASE) => async (req: FastifyRequest, reply: FastifyReply) => {
      const body = req.body;
      if (!isObject(body) || typeof body.type !== "string" || !/^[A-Za-z0-9]{1,40}$/.test(body.type)) return reply.code(400).send({ error: "body must be a JSON object with a type" });
      const ttl = HL_PUBLIC_TTL[body.type];
      if (ttl === undefined) return sendUpstream(reply, await post(HL_BASE[net], "/info", body));
      const key = `hl:${net}:info:${createHash("sha256").update(canonical(body)).digest("hex")}`;
      const up = await ctx.cache
        .get(key, ttl, async () => {
          const r = await post(HL_BASE[net], "/info", body);
          if (r.status !== 200) throw new PassThrough(r);
          return r;
        })
        .catch((e: unknown) => {
          if (e instanceof PassThrough) return e.upstream;
          throw e;
        });
      return sendUpstream(reply, up);
    };

    const exchange = (net: keyof typeof HL_BASE) => async (req: FastifyRequest, reply: FastifyReply) => {
      const body = req.body;
      if (!isObject(body) || !isObject(body.action) || typeof body.nonce !== "number" || !isObject(body.signature)) {
        return reply.code(400).send({ error: "body must be a signed HL action" });
      }
      // Pure passthrough: forwarded unchanged, sent once, never cached (spec §2).
      return sendUpstream(reply, await post(HL_BASE[net], "/exchange", body));
    };

    // /api/hl/* follows the test/live switch (SPEC_NOTES N-059): the testnet until the owner goes live
    app.post("/hl/info", info(ctx.config.hlNetwork));
    app.post("/hl/exchange", exchange(ctx.config.hlNetwork));
    app.post("/hl-testnet/info", info("testnet"));
    app.post("/hl-testnet/exchange", exchange("testnet"));
    done();
  };
}
