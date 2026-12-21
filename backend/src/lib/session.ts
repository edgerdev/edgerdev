/**
 * Session tokens (spec §4.2: SIWE sign-in, 15-minute session JWT, fresh-auth challenge). HS256 JWTs signed with
 * SESSION_JWT_SECRET; only HS256 is accepted, signatures are compared in constant time, and expiry is enforced.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type Session = { sub: string; cid: number; jti: string; iat: number; exp: number };

const ISSUER = "edger-one";
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const HEADER = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));

const mac = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest();

/** A random id for nonces and token ids (hex, 128 bits). */
export const randomId = (): string => randomBytes(16).toString("hex");

/** Issues a session token for `address` on `chainId`, valid for `ttlSec`. */
export function issueSession(secret: string, address: string, chainId: number, ttlSec: number, nowMs: number = Date.now()): { token: string; session: Session } {
  const iat = Math.floor(nowMs / 1000);
  const session: Session = { sub: address, cid: chainId, jti: randomId(), iat, exp: iat + ttlSec };
  const body = b64url(JSON.stringify({ ...session, iss: ISSUER }));
  const sig = b64url(mac(secret, `${HEADER}.${body}`));
  return { token: `${HEADER}.${body}.${sig}`, session };
}

/** The session in `token`, or null if it is malformed, signed with another key or algorithm, or expired. */
export function verifySession(secret: string, token: string, nowMs: number = Date.now()): Session | null {
  if (!secret || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, b, s] = parts as [string, string, string];
  if (h !== HEADER) return null;
  const expected = mac(secret, `${h}.${b}`);
  const given = Buffer.from(s, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(b, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof claims !== "object" || claims === null) return null;
  const c = claims as Record<string, unknown>;
  if (c.iss !== ISSUER || typeof c.sub !== "string" || typeof c.jti !== "string") return null;
  if (typeof c.cid !== "number" || typeof c.iat !== "number" || typeof c.exp !== "number") return null;
  const now = Math.floor(nowMs / 1000);
  if (c.exp <= now || c.iat > now + 60) return null;
  return { sub: c.sub, cid: c.cid, jti: c.jti, iat: c.iat, exp: c.exp };
}

/** Reads a bearer token from an Authorization header value. */
export function bearer(header: string | undefined): string | null {
  const m = /^Bearer ([A-Za-z0-9_\-.]+)$/.exec(header ?? "");
  return m?.[1] ?? null;
}
