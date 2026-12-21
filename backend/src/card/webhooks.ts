/**
 * izipay webhook inbox (spec §4.2 card-webhooks, §7 webhook inbox, §8): POST /v1/webhooks/izipay, HMAC only.
 *
 * 1. The raw body is read as bytes before any JSON parsing, capped at 64 KB.
 * 2. HMAC-SHA256 of the raw bytes with IZIPAY_WEBHOOK_SECRET, compared in constant time. Header
 *    `X-Izipay-Signature: <hex>` as izipay's docs give it (SPEC_NOTES N-065; replaces the guess in N-039).
 * 3. Parsed with the lexeme-preserving reader, so `pay_amount` never passes through a float.
 * 4. Only the §8 allowlist plus three izipay events the card flows need (N-067) is accepted; payment-gateway
 *    events (payment.*, payout.*) and balance.credited are ignored. Dedupe by (provider_scope, provider_event_id).
 *    An identical redelivery is a no-op for the inbox but still kicks reconcile. A sandbox event never counts in a
 *    live inbox, and a live event never counts in a sandbox inbox (izipay marks sandbox events "sandbox": true).
 * 5. `card.otp` with kind wallet_provision goes straight to Redis (never the DB); a 3-D Secure code (payment_3ds) is
 *    never stored or shown. Either way the stored row has the code removed and is marked processed.
 * 6. Personal fields izipay includes (cardholder email and alias, full or masked card numbers) are removed before the
 *    event is stored; only the last four digits are kept (spec §8: no KYC fields stored).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ApplePay } from "./apple-pay.js";
import { field, JsonNumber, parseLossless, strField, type LosslessValue } from "./lossless-json.js";
import type { CardService } from "./service.js";

export const WEBHOOK_BODY_LIMIT = 64 * 1024;
export const SIGNATURE_HEADER = "x-izipay-signature";
/** Spec §8 allowlist, plus topup.paid, topup.failed and card.returned (SPEC_NOTES N-067). */
export const ALLOWED_EVENTS: ReadonlySet<string> = new Set(["card.created", "card.paid", "card.issued", "card.failed", "topup.completed", "card.transaction", "card.otp", "topup.paid", "topup.failed", "card.returned"]);
/** Fields never stored from an event (spec §8: email and display name go to the provider only; no card numbers). */
const PERSONAL = new Set(["cardholder_email", "cardholder_alias", "card_number", "card_number_masked", "number", "cvv", "exp", "code"]);

/** Constant-time check of the hex HMAC-SHA256 in X-Izipay-Signature against the raw body. */
export function verifySignature(secret: string, raw: Buffer, header: unknown): boolean {
  if (!secret || typeof header !== "string") return false;
  const m = /^([0-9a-f]{64})$/i.exec(header.trim());
  if (!m?.[1]) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  const given = Buffer.from(m[1], "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Turns the lossless tree into plain JSON for jsonb: numbers become their exact text (strings), personal fields are
 * dropped, and a masked card number is kept only as its last four digits.
 */
function toStorable(v: LosslessValue): unknown {
  if (v instanceof JsonNumber) return v.text;
  if (Array.isArray(v)) return v.map(toStorable);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "card_number_masked" && typeof x === "string" && /\d{4}$/.test(x) && !("last4" in v)) out.last4 = x.slice(-4);
      if (!PERSONAL.has(k)) out[k] = toStorable(x);
    }
    return out;
  }
  return v;
}

export type InboxDeps = {
  /** Inbox path: /v1/webhooks/izipay, or provider B's (spec §9 program redundancy). */
  path?: string;
  secret: string;
  /** Events from this inbox only ever match records of this scope (spec §8). */
  scope: string;
  /** The provider mode behind this inbox: a sandbox event never counts in a live inbox, nor the reverse. */
  mode?: "mock" | "sandbox" | "live";
  /** Called on every failed signature check (alerts count them). */
  onBadSignature?: () => void;
  service: () => CardService | null;
  applePay: () => ApplePay | null;
  kick: () => void;
  now: () => number;
};

/** The inbox route, in its own scope so its raw-body parser applies to it alone. */
export function webhookRoutes(d: InboxDeps) {
  return (app: FastifyInstance): Promise<void> => {
    app.removeAllContentTypeParsers();
    app.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: WEBHOOK_BODY_LIMIT }, (_req, body, done) => {
      done(null, body);
    });

    // spec §6: no rate limit on the inbox (the provider's bursts must not get 429); HMAC and the 64 KB cap guard it
    app.post(d.path ?? "/v1/webhooks/izipay", { bodyLimit: WEBHOOK_BODY_LIMIT, config: { rateLimit: false } }, async (req, reply) => {
      const service = d.service();
      if (!service || !d.secret) return reply.code(503).send({ error: "card webhooks are not configured" });
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!verifySignature(d.secret, raw, req.headers[SIGNATURE_HEADER])) {
        d.onBadSignature?.();
        return reply.code(401).send({ error: "bad signature" });
      }

      let event: LosslessValue;
      try {
        event = parseLossless(raw.toString("utf8"));
      } catch {
        return reply.code(400).send({ error: "body is not valid JSON" });
      }
      const eventId = strField(event, "id");
      const type = strField(event, "type");
      if (!eventId || eventId.length > 200 || !type) return reply.code(400).send({ error: "event id and type are required" });
      if (!ALLOWED_EVENTS.has(type)) return reply.code(202).send({ ok: true, ignored: true });
      // izipay's docs put the mark inside data ("sandbox": true); the top level is read too (SPEC_NOTES N-081)
      const sandboxEvent = field(event, "sandbox") === true || field(field(event, "data"), "sandbox") === true;
      if ((d.mode === "live" && sandboxEvent) || (d.mode === "sandbox" && !sandboxEvent)) {
        req.log.warn({ eventId }, "webhook event from the other izipay mode ignored");
        return reply.code(202).send({ ok: true, ignored: true });
      }

      // izipay: `created` is unix seconds (inside the signed body; the X-Izipay-Timestamp header is not signed)
      const created = field(event, "created");
      const createdMs = created instanceof JsonNumber && /^\d{9,11}$/.test(created.text) ? Number(created.text) * 1000 : Date.parse(strField(event, "created_at") ?? "");
      const eventAt = Number.isNaN(createdMs) ? null : new Date(createdMs);
      const payloadHash = createHash("sha256").update(raw).digest("hex");
      let payload = toStorable(event);

      if (type === "card.otp") {
        const data = field(event, "data");
        const providerCardId = strField(data, "card_id");
        const code = strField(data, "code");
        // only a phone-wallet code is an Apple Pay code; a 3-D Secure code (payment_3ds) is never stored or shown
        const kind = strField(data, "kind") ?? "";
        const ap = d.applePay();
        if (!ap) return reply.code(503).send({ error: "Apple Pay needs Redis" });
        // the code is never written to the DB: the stored copy has it removed
        payload = { id: eventId, type, created: eventAt ? Math.floor(eventAt.getTime() / 1000) : null, data: { card_id: providerCardId ?? null, kind, code: "[removed]" } };
        const rec = await service.recordEvent({ scope: d.scope, eventId, payloadHash, type, eventAt, payload, processed: true });
        if (rec.inserted && kind === "wallet_provision" && providerCardId && code && /^[0-9A-Za-z]{4,12}$/.test(code)) {
          const cardId = await service.cardIdForProvider(d.scope, providerCardId);
          if (cardId) await ap.deliver(cardId, code, eventAt?.getTime() ?? d.now());
        }
        return reply.code(200).send({ ok: true });
      }

      const rec = await service.recordEvent({ scope: d.scope, eventId, payloadHash, type, eventAt, payload, processed: false });
      if (rec.hashMismatch) {
        req.log.warn({ eventId }, "webhook event id seen before with a different body");
        return reply.code(409).send({ error: "event id already used with a different body" });
      }
      d.kick();
      return reply.code(200).send({ ok: true, duplicate: !rec.inserted });
    });
    return Promise.resolve();
  };
}
