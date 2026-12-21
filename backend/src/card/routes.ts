/**
 * Card-plane routes (spec §6), all session-gated; reveal and the Apple Pay arm also need fresh auth. Named per-user
 * limits: cards_write 20 / 10 min, cards_sensitive 10 / 10 min, card_apple_pay_user_10m 6 / 10 min. Registered only
 * when CARDS_ENABLED=true (SPEC_NOTES N-038); when the plane cannot run (no database or key) they answer 503.
 *
 * Responses never carry provider ids, the encrypted card blob or the holder reference. Reveal answers with
 * cache-control: no-store and pragma: no-cache, and the secrets are never written to disk, the DB or a log.
 */
import { isPayNetwork, PAY_NETWORKS } from "./izipay-api.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../context.js";
import { makeGuards } from "../lib/guards.js";
import { ProviderBusy, ProviderRefused, ProviderUnavailable } from "./adapter.js";
import type { ApplePay } from "./apple-pay.js";
import type { GeoDecision } from "./geoip.js";
import { cleanCardholderName, cleanEmail } from "./input.js";
import { CardError, type Card, type CardService, type Op, type RelayOrder } from "./service.js";

/** The spec's named limits: requests per 10 minutes per signed-in wallet. */
export const CARD_LIMITS_10M = Object.freeze({ cards_write: 20, cards_sensitive: 10, card_apple_pay_user_10m: 6 });
type LimitName = keyof typeof CARD_LIMITS_10M;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const cardView = (c: Card) => ({ id: c.id, product: c.product, status: c.status, frozen: c.frozen, last4: c.last4, balanceUsdCents: c.balanceUsdCents, finish: c.finish, createdAt: c.createdAt.toISOString() });

export const opView = (o: Op) => ({
  id: o.id,
  kind: o.kind,
  status: o.status,
  cardId: o.cardId,
  amountUsdCents: o.amountUsdCents,
  invoice: o.invoice ? { payAmount: o.invoice.payAmount, payCurrency: o.invoice.payCurrency, invoiceUrl: o.invoice.invoiceUrl ?? null, depositAddress: o.invoice.depositAddress ?? null, depositChainId: o.invoice.depositChainId ?? null, network: o.invoice.network ?? null, amountOnCardUsdCents: o.invoice.amountOnCardUsdCents ?? null, expiresAt: o.invoice.expiresAt } : null,
  // a screening hit or an unproven payer touched this operation; stays true after it completes (SPEC_NOTES N-076)
  flagged: o.flag !== null,
  createdAt: o.createdAt.toISOString(),
  updatedAt: o.updatedAt.toISOString(),
});

export const relayView = (r: RelayOrder) => ({
  id: r.id,
  operationId: r.operationId,
  status: r.status,
  route: r.route,
  originChainId: r.originChainId,
  originCurrency: r.originCurrency,
  sender: r.sender,
  recipient: r.recipient,
  amountUsdCents: r.amountUsdCents,
  steps: r.steps,
  txHashes: r.txHashes,
  // direct payments: the on-chain payer check (pending, verified, flagged, failed), null for Relay orders
  payerCheck: r.payerStatus,
  expiresAt: r.expiresAt.toISOString(),
});

export type CardRouteDeps = {
  service: () => CardService | null;
  applePay: () => ApplePay | null;
  /** Card-creation geofence (spec §9): gives the decision for the request IP. */
  geofence: (ip: string) => GeoDecision;
};

export function cardRoutes(ctx: Ctx, d: CardRouteDeps) {
  const { requireSession, requireFreshAuth } = makeGuards(ctx);

  /** Named per-wallet limit, counted in a fixed 10-minute window. */
  const limit = (name: LimitName) => async (req: FastifyRequest, reply: FastifyReply) => {
    if (reply.sent || !req.session) return;
    const n = await ctx.authStore.incr(`ratelimit:${name}:${req.session.sub.toLowerCase()}`, 600);
    if (n > CARD_LIMITS_10M[name]) await reply.code(429).header("retry-after", "600").send({ error: `too many requests (${name})` });
  };

  const svc = (reply: FastifyReply): CardService | null => {
    const s = d.service();
    if (!s) void reply.code(503).send({ error: "cards are not available right now" });
    return s;
  };

  const id = (req: FastifyRequest): string => {
    const v = (req.params as { id?: string }).id ?? "";
    if (!UUID.test(v)) throw new CardError(404, "not found");
    return v;
  };

  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof CardError) return reply.code(e.status).send(e.code ? { error: e.message, code: e.code } : { error: e.message });
    if (e instanceof ProviderUnavailable || e instanceof ProviderBusy || e instanceof ProviderRefused) return reply.code(503).send({ error: "the card provider is not answering right now" });
    throw e;
  };

  return (app: FastifyInstance): Promise<void> => {
    const session = { preHandler: [requireSession] };
    const write = { preHandler: [requireSession, limit("cards_write")] };
    const me = (req: FastifyRequest) => req.session?.sub ?? "";

    app.get("/v1/app/cards/pricing", session, async (_req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      try {
        return await reply.send(await s.pricing());
      } catch (e) {
        return fail(reply, e);
      }
    });

    app.get("/v1/app/cards", session, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      return reply.send({ cards: (await s.listCards(me(req))).map(cardView) });
    });

    app.post("/v1/app/cards", write, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      const b = (req.body ?? {}) as Record<string, unknown>;
      const email = cleanEmail(b.email);
      const cardholderName = cleanCardholderName(b.cardholderName);
      if (typeof b.product !== "string" || typeof b.finish !== "string" || b.product.length > 40 || b.finish.length > 40) return reply.code(400).send({ error: "product and finish are required" });
      if (!email) return reply.code(400).send({ error: "a valid email is required" });
      if (!cardholderName) return reply.code(400).send({ error: "cardholder name: 2 to 26 letters, spaces, dots, apostrophes or dashes" });
      // spec §9: card creation is geofenced by IP (req.ip honours TRUST_PROXY only, SPEC_NOTES N-028)
      // the USDT network the user pays on (SPEC_NOTES N-066); TRC-20 when not given
      if (b.payNetwork !== undefined && !isPayNetwork(b.payNetwork)) return reply.code(400).send({ error: `payNetwork must be one of ${PAY_NETWORKS.join(", ")}` });
      const geo = d.geofence(req.ip);
      if (!geo.ok) return reply.code(geo.status).send({ error: geo.reason });
      try {
        const r = await s.issue(me(req), { product: b.product, finish: b.finish, email, cardholderName, ...(isPayNetwork(b.payNetwork) ? { payNetwork: b.payNetwork } : {}) });
        return await reply.code(201).send({ card: cardView(r.card), operation: opView(r.operation) });
      } catch (e) {
        return fail(reply, e);
      }
    });

    app.post("/v1/app/cards/:id/topups", write, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      const { amountUsdCents: amount, payNetwork } = (req.body ?? {}) as { amountUsdCents?: unknown; payNetwork?: unknown };
      if (typeof amount !== "number" || !Number.isSafeInteger(amount)) return reply.code(400).send({ error: "amountUsdCents must be a whole number of cents" });
      if (payNetwork !== undefined && !isPayNetwork(payNetwork)) return reply.code(400).send({ error: `payNetwork must be one of ${PAY_NETWORKS.join(", ")}` });
      try {
        return await reply.code(201).send({ operation: opView(await s.topup(me(req), id(req), amount, isPayNetwork(payNetwork) ? payNetwork : undefined)) });
      } catch (e) {
        return fail(reply, e);
      }
    });

    app.get("/v1/app/card-operations/:id", session, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      try {
        const v = await s.operationView(me(req), id(req));
        return await reply.send({ operation: opView(v.operation), relayOrder: v.relayOrder ? relayView(v.relayOrder) : null });
      } catch (e) {
        return fail(reply, e);
      }
    });

    app.post("/v1/app/card-operations/:id/relay-quote", write, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      try {
        // only these three fields are read: recipient and amount always come from the stored invoice
        const b = (req.body ?? {}) as { originChainId?: unknown; currency?: unknown; sender?: unknown };
        const order = await s.relayQuote(me(req), id(req), { originChainId: b.originChainId, currency: b.currency, sender: b.sender });
        return await reply.code(201).send({ relayOrder: relayView(order) });
      } catch (e) {
        return fail(reply, e);
      }
    });

    app.post("/v1/app/relay-orders/:id/submitted", write, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      try {
        // nosemgrep: ajinabraham.njsscan.xss.xss_node.express_xss -- a JSON answer built from the stored order; step and txHash are format-checked first
        const b = (req.body ?? {}) as { step?: unknown; txHash?: unknown };
        return await reply.send({ relayOrder: relayView(await s.relaySubmitted(me(req), id(req), { step: b.step, txHash: b.txHash })) });
      } catch (e) {
        return fail(reply, e);
      }
    });

    app.get("/v1/app/cards/:id/transactions", session, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      const q = req.query as { before?: string; limit?: string };
      const before = q.before ? new Date(q.before) : null;
      if (before && Number.isNaN(before.getTime())) return reply.code(400).send({ error: "before must be a date" });
      const n = Math.min(100, Math.max(1, Number.parseInt(q.limit ?? "50", 10) || 50));
      try {
        const rows = await s.transactions(me(req), id(req), before, n);
        const next = rows.length === n ? rows[rows.length - 1]?.occurredAt.toISOString() : null;
        return await reply.send({
          transactions: rows.map((t) => ({ id: t.id, amountCents: t.amountCents, direction: t.direction, currency: t.currency, merchant: t.merchant, status: t.status, occurredAt: t.occurredAt.toISOString() })),
          next: next ?? null,
        });
      } catch (e) {
        return fail(reply, e);
      }
    });

    app.post("/v1/app/cards/:id/reveal", { preHandler: [requireFreshAuth, limit("cards_sensitive")] }, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      void reply.header("cache-control", "no-store").header("pragma", "no-cache");
      try {
        const secrets = await s.reveal(me(req), id(req));
        return await reply.send({ number: secrets.number, exp: secrets.exp, cvv: secrets.cvv, holder: secrets.holder });
      } catch (e) {
        return fail(reply, e);
      }
    });

    // one-tap freeze (spec §3, Overview §9 item 8; SPEC_NOTES N-063): freezing needs only the session, so a user can
    // stop a card at once; unfreezing needs a fresh wallet signature, so a stolen session cannot undo it
    app.post("/v1/app/cards/:id/freeze", write, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      try {
        return await reply.send({ card: cardView(await s.setFrozen(me(req), id(req), true)) });
      } catch (e) {
        return fail(reply, e);
      }
    });

    app.post("/v1/app/cards/:id/unfreeze", { preHandler: [requireFreshAuth, limit("cards_write")] }, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      try {
        return await reply.send({ card: cardView(await s.setFrozen(me(req), id(req), false)) });
      } catch (e) {
        return fail(reply, e);
      }
    });

    app.post("/v1/app/cards/:id/apple-pay", { preHandler: [requireFreshAuth, limit("card_apple_pay_user_10m")] }, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      const ap = d.applePay();
      if (!ap) return reply.code(503).send({ error: "Apple Pay needs Redis" });
      try {
        const card = await s.ownedCard(me(req), id(req));
        if (card.status !== "issued") return await reply.code(409).send({ error: "the card is not issued yet" });
        s.assertPhoneWallet(card);
        const state = await ap.open(card.id);
        await s.provisionWallet(card);
        return await reply.send(state);
      } catch (e) {
        return fail(reply, e);
      }
    });

    app.get("/v1/app/cards/:id/apple-pay", session, async (req, reply) => {
      const s = svc(reply);
      if (!s) return reply;
      const ap = d.applePay();
      if (!ap) return reply.code(503).send({ error: "Apple Pay needs Redis" });
      void reply.header("cache-control", "no-store").header("pragma", "no-cache");
      try {
        const card = await s.ownedCard(me(req), id(req));
        s.assertPhoneWallet(card); // the same clear "not available yet" as arming, instead of an idle window
        return await reply.send(await ap.state(card.id));
      } catch (e) {
        return fail(reply, e);
      }
    });
    return Promise.resolve();
  };
}
