/**
 * Route guards (spec §4.2, §8): requireSession checks the bearer session token; requireFreshAuth additionally
 * needs a fresh-auth signature for this session within the last AUTH_TTL.freshAuthSec seconds.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { AUTH_TTL } from "../config.js";
import type { Ctx } from "../context.js";
import { bearer, verifySession } from "./session.js";

/** Store key of the fresh-auth mark for one session. */
export const freshKey = (jti: string) => `auth:fresh:${jti}`;
/** Store key marking one session as signed out. */
export const revokedKey = (jti: string) => `auth:revoked:${jti}`;
/** Store key: sessions of this wallet issued at or before the stored second are signed out. */
export const revokedBeforeKey = (address: string) => `auth:revoked-before:${address.toLowerCase()}`;

/** Builds the session and fresh-auth preHandlers for routes. */
export function makeGuards(ctx: Ctx) {
  /** 503 when sessions are not configured, 401 without a valid, unexpired session. */
  async function requireSession(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!ctx.config.sessionJwtSecret) {
      await reply.code(503).send({ error: "sign-in is not configured" });
      return;
    }
    const token = bearer(req.headers.authorization);
    const session = token === null ? null : verifySession(ctx.config.sessionJwtSecret, token, ctx.now());
    if (!session || (await isRevoked(session.jti, session.sub, session.iat))) {
      await reply.code(401).send({ error: "sign in again" });
      return;
    }
    req.session = session;
  }

  /** True when this session was signed out, alone or with every session of its wallet. */
  async function isRevoked(jti: string, address: string, iat: number): Promise<boolean> {
    if ((await ctx.authStore.get(revokedKey(jti))) !== null) return true;
    const before = await ctx.authStore.get(revokedBeforeKey(address));
    return before !== null && iat <= Number(before);
  }

  /** True when the request's session signed a fresh-auth challenge within the window. */
  async function hasFreshAuth(req: FastifyRequest): Promise<boolean> {
    if (!req.session) return false;
    const at = await ctx.authStore.get(freshKey(req.session.jti));
    return at !== null && ctx.now() - Number(at) <= AUTH_TTL.freshAuthSec * 1000;
  }

  /** requireSession, then 401 unless this session signed a fresh-auth challenge recently. */
  async function requireFreshAuth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    await requireSession(req, reply);
    if (reply.sent || !req.session) return;
    if (!(await hasFreshAuth(req))) {
      await reply.code(401).send({ error: "confirm with your wallet first", freshAuth: "required" });
    }
  }

  return { requireSession, requireFreshAuth, hasFreshAuth };
}
