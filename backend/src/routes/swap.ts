/**
 * 1inch swap (spec §4.1 swap): /quote, /build and /tokens per chain. The key is added server-side only; with
 * ONEINCH_API_KEY empty every route answers 503 (spec §12). /build gives an unsigned transaction for the user's
 * wallet to sign; it is never cached. Built but off: the app swaps with LI.FI (SPEC_NOTES N-129), because a 1inch key
 * now needs a business identity check. Address and version from 1inch's Classic Swap docs, read 2026-12-20
 * (https://business.1inch.com/portal/documentation/apis/swap/classic-swap/introduction, "API version: v6.1"):
 * https://api.1inch.com/swap/v6.1/{chainId}/{quote|swap|tokens}, header "Authorization: Bearer <key>". The old
 * api.1inch.dev host was kept only until January 31, 2026 (N-130). /swap also needs `from` and `origin`.
 */
import type { FastifyInstance } from "fastify";
import { CACHE_TTL } from "../config.js";
import type { Ctx } from "../context.js";
import { callUpstream, PassThrough, rawQuery, sendUpstream } from "../lib/cached-proxy.js";

/** 1inch swap API base. */
export const ONEINCH_BASE = "https://api.1inch.com/swap/v6.1";
const OPS = { quote: "quote", build: "swap", tokens: "tokens" } as const;

/** Registers GET /swap/:chainId/:op (quote, build, tokens), key added server-side. */
export function swapRoutes(ctx: Ctx) {
  return (app: FastifyInstance, _o: unknown, done: (e?: Error) => void): void => {
    app.get("/swap/:chainId/:op", async (req, reply) => {
      if (!ctx.config.oneinchApiKey) return reply.code(503).send({ error: "swap is not configured" });
      const { chainId, op } = req.params as { chainId: string; op: string };
      if (!/^\d{1,10}$/.test(chainId) || !Object.hasOwn(OPS, op)) return reply.code(404).send({ error: "not found" });
      const q = rawQuery(req);
      if (q === null) return reply.code(414).send({ error: "query too long" });
      const url = `${ONEINCH_BASE}/${chainId}/${OPS[op as keyof typeof OPS]}${q ? `?${q}` : ""}`;
      const call = () => callUpstream(ctx.fetch, url, { method: "GET", headers: { accept: "application/json", authorization: `Bearer ${ctx.config.oneinchApiKey}` } }, { retries: op === "build" ? 0 : 2 });
      if (op === "build") return sendUpstream(reply, await call());
      const ttl = op === "tokens" ? CACHE_TTL.oneinchTokens : CACHE_TTL.oneinchQuote;
      const up = await ctx.cache
        .get(`1inch:${url}`, ttl, async () => {
          const r = await call();
          if (r.status !== 200) throw new PassThrough(r);
          return r;
        })
        .catch((e: unknown) => {
          if (e instanceof PassThrough) return e.upstream;
          throw e;
        });
      return sendUpstream(reply, up);
    });
    done();
  };
}
