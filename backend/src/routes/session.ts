/**
 * M5 session routes (spec §4.2, §11): SIWE / EIP-4361 sign-in, a 15-minute session JWT, the fresh-auth challenge,
 * and two canary endpoints behind requireFreshAuth.
 */
import type { FastifyInstance } from "fastify";
import { AUTH_TTL } from "../config.js";
import type { Ctx } from "../context.js";
import { freshKey, makeGuards, revokedBeforeKey, revokedKey } from "../lib/guards.js";
import { issueSession, randomId } from "../lib/session.js";
import { parseSiwe, siweProblem, siweSignedBy } from "../lib/siwe.js";
import { freshAuthPayload, isTypedSignatureFrom } from "../lib/wallet-auth.js";

const SIG = /^0x[0-9a-fA-F]{130}$/;
const siweNonceKey = (n: string) => `auth:siwe:${n}`;
const freshNonceKey = (jti: string, n: string) => `auth:fresh-nonce:${jti}:${n}`;

/** Registers sign-in, session, fresh-auth and the two canary routes. */
export function sessionRoutes(ctx: Ctx) {
  return (app: FastifyInstance, _o: unknown, done: (e?: Error) => void): void => {
    const { requireSession, requireFreshAuth } = makeGuards(ctx);
    const configured = () => ctx.config.sessionJwtSecret !== "";

    /** GET /api/auth/nonce: a single-use nonce for the SIWE message, valid 5 minutes. */
    app.get("/auth/nonce", async (_req, reply) => {
      if (!configured()) return reply.code(503).send({ error: "sign-in is not configured" });
      const nonce = randomId();
      await ctx.authStore.set(siweNonceKey(nonce), "1", AUTH_TTL.nonceSec);
      return { nonce, domain: ctx.config.siweDomain, uri: ctx.config.siweUri };
    });

    /** POST /api/auth/verify {message, signature}: checks the SIWE message and gives a session token. */
    app.post("/auth/verify", async (req, reply) => {
      if (!configured()) return reply.code(503).send({ error: "sign-in is not configured" });
      const b = req.body as { message?: unknown; signature?: unknown } | null;
      if (typeof b?.message !== "string" || typeof b.signature !== "string" || !SIG.test(b.signature)) return reply.code(400).send({ error: "message and signature are required" });
      const m = parseSiwe(b.message);
      if (!m) return reply.code(400).send({ error: "not a sign-in message" });
      const problem = siweProblem(m, { domain: ctx.config.siweDomain, uri: ctx.config.siweUri, now: ctx.now(), maxAgeSec: AUTH_TTL.nonceSec });
      if (problem) return reply.code(401).send({ error: problem });
      if (!ctx.config.siweChainIds.includes(m.chainId)) return reply.code(401).send({ error: "chain not allowed for sign-in" });
      if (!siweSignedBy(b.message, b.signature, m.address)) return reply.code(401).send({ error: "signature does not match" });
      if ((await ctx.authStore.take(siweNonceKey(m.nonce))) === null) return reply.code(401).send({ error: "nonce unknown or already used" });
      const { token, session } = issueSession(ctx.config.sessionJwtSecret, m.address, m.chainId, AUTH_TTL.sessionSec, ctx.now());
      return { token, address: session.sub, chainId: session.cid, expiresAt: new Date(session.exp * 1000).toISOString() };
    });

    /** GET /api/auth/session: the current session. */
    app.get("/auth/session", { preHandler: requireSession }, (req) => {
      const s = req.session;
      return Promise.resolve(s ? { address: s.sub, chainId: s.cid, expiresAt: new Date(s.exp * 1000).toISOString() } : {});
    });

    /** POST /api/auth/fresh/challenge: EIP-712 typed data for the wallet to sign (single use, 5 minutes). */
    app.post("/auth/fresh/challenge", { preHandler: requireSession }, async (req) => {
      const s = req.session;
      if (!s) throw new Error("session missing");
      const nonce = randomId();
      const issuedAt = new Date(ctx.now()).toISOString();
      await ctx.authStore.set(freshNonceKey(s.jti, nonce), issuedAt, AUTH_TTL.nonceSec);
      const p = freshAuthPayload({ chainId: s.cid, session: s.jti, nonce, issuedAt });
      return { domain: p.domain, types: p.types, primaryType: "FreshAuth", message: p.value };
    });

    /** POST /api/auth/fresh {nonce, signature}: records a fresh-auth for this session. */
    app.post("/auth/fresh", { preHandler: requireSession }, async (req, reply) => {
      const s = req.session;
      if (!s) throw new Error("session missing");
      const b = req.body as { nonce?: unknown; signature?: unknown } | null;
      if (typeof b?.nonce !== "string" || !/^[0-9a-f]{32}$/.test(b.nonce) || typeof b.signature !== "string" || !SIG.test(b.signature)) {
        return reply.code(400).send({ error: "nonce and signature are required" });
      }
      const issuedAt = await ctx.authStore.take(freshNonceKey(s.jti, b.nonce));
      if (issuedAt === null) return reply.code(401).send({ error: "challenge unknown or already used" });
      const payload = freshAuthPayload({ chainId: s.cid, session: s.jti, nonce: b.nonce, issuedAt });
      if (!isTypedSignatureFrom(payload, b.signature, s.sub)) return reply.code(401).send({ error: "signature does not match" });
      await ctx.authStore.set(freshKey(s.jti), String(ctx.now()), AUTH_TTL.freshAuthSec);
      return { freshUntil: new Date(ctx.now() + AUTH_TTL.freshAuthSec * 1000).toISOString() };
    });

    /** POST /api/auth/logout: signs this session out at once (it stays refused until it would have expired). */
    app.post("/auth/logout", { preHandler: requireSession }, async (req) => {
      const s = req.session;
      if (!s) throw new Error("session missing");
      await ctx.authStore.set(revokedKey(s.jti), "1", Math.max(1, s.exp - Math.floor(ctx.now() / 1000)));
      await ctx.authStore.del(freshKey(s.jti));
      return { ok: true };
    });

    /** POST /api/auth/logout-all: signs out every session of this wallet issued until now. */
    app.post("/auth/logout-all", { preHandler: requireSession }, async (req) => {
      const s = req.session;
      if (!s) throw new Error("session missing");
      await ctx.authStore.set(revokedBeforeKey(s.sub), String(Math.floor(ctx.now() / 1000)), AUTH_TTL.sessionSec + 120);
      return { ok: true };
    });

    /** Canary 1 (spec §11 M5): stands in for card reveal until the card plane exists. */
    app.post("/auth/canary/reveal", { preHandler: requireFreshAuth }, (req) => Promise.resolve({ ok: true, canary: "reveal", address: req.session?.sub }));

    /** Canary 2 (spec §11 M5): stands in for the Apple Pay arm step until the card plane exists. */
    app.post("/auth/canary/apple-pay", { preHandler: requireFreshAuth }, (req) => Promise.resolve({ ok: true, canary: "apple-pay", address: req.session?.sub }));

    done();
  };
}
