/**
 * Apple Pay OTP window (spec §6, §7, §8). The issuer code lives only in Redis: AES-GCM sealed (bound to its key),
 * 10-minute TTL, at cards:applepay:code:{scope}:{cardId}. A delivery-time key next to it, written by one Lua
 * script, makes sure a late retry of an older code can never replace a newer one. expiresInSec is computed here.
 */
import type { Store } from "../lib/store.js";
import type { CardCrypto } from "./crypto.js";

export const codeKey = (scope: string, cardId: string) => `cards:applepay:code:${scope}:${cardId}`;
export const codeAtKey = (scope: string, cardId: string) => `cards:applepay:code-at:${scope}:${cardId}`;
export const windowKey = (scope: string, cardId: string) => `cards:applepay:window:${scope}:${cardId}`;

export type ApplePayState =
  | { status: "idle" }
  | { status: "waiting"; expiresAt: string; expiresInSec: number }
  | { status: "delivered"; code: string; receivedAt: string; expiresAt: string; expiresInSec: number };

type Sealed = { c: string; r: number };

export function applePay(o: { store: Store; crypto: CardCrypto; scope: string; windowSec: number; ttlSec: number; now: () => number }) {
  const left = (expMs: number) => Math.max(0, Math.ceil((expMs - o.now()) / 1000));
  return {
    /** Opens (or re-opens) the waiting window. An older delivered code no longer shows. */
    async open(cardId: string): Promise<ApplePayState> {
      const at = o.now();
      await o.store.set(windowKey(o.scope, cardId), String(at), o.windowSec);
      await o.store.del(codeKey(o.scope, cardId));
      const exp = at + o.windowSec * 1000;
      return { status: "waiting", expiresAt: new Date(exp).toISOString(), expiresInSec: left(exp) };
    },

    /**
     * Stores a code delivered by the `card.otp` webhook. `deliveredAt` is the provider's event time: a code older
     * than the one stored is refused, and so is a code that arrives with no waiting window open. Gives true when stored.
     */
    async deliver(cardId: string, code: string, deliveredAt: number): Promise<boolean> {
      // only while the user's own waiting window is open (armed with a fresh signature); a code nobody asked for is
      // never kept, so a session alone can never read it
      if ((await o.store.get(windowKey(o.scope, cardId))) === null) return false;
      const blob: Sealed = { c: o.crypto.seal(code, codeKey(o.scope, cardId)).toString("base64"), r: o.now() };
      return o.store.setIfNewer(codeKey(o.scope, cardId), codeAtKey(o.scope, cardId), JSON.stringify(blob), deliveredAt, o.ttlSec);
    },

    /** idle / waiting / delivered, with server-computed time left. */
    async state(cardId: string): Promise<ApplePayState> {
      const opened = await o.store.get(windowKey(o.scope, cardId));
      const raw = await o.store.get(codeKey(o.scope, cardId));
      if (raw !== null) {
        const s = JSON.parse(raw) as Sealed;
        const code = o.crypto.open(Buffer.from(s.c, "base64"), codeKey(o.scope, cardId)).toString("utf8");
        const exp = s.r + o.ttlSec * 1000;
        if (left(exp) > 0) return { status: "delivered", code, receivedAt: new Date(s.r).toISOString(), expiresAt: new Date(exp).toISOString(), expiresInSec: left(exp) };
      }
      if (opened !== null) {
        const exp = Number(opened) + o.windowSec * 1000;
        if (left(exp) > 0) return { status: "waiting", expiresAt: new Date(exp).toISOString(), expiresInSec: left(exp) };
      }
      return { status: "idle" };
    },
  };
}
export type ApplePay = ReturnType<typeof applePay>;
