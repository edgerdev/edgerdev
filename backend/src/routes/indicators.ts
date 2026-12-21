/**
 * STTMA preset routes (spec §4.3.8). Public: the signed Official preset, a past version, the public key. Session: the
 * user's saved presets and the active preset per symbol and timeframe. Every route answers 503 when a signing key is
 * missing, the two keys are not one pair, or there is no database. The Official preset is served only when its stored
 * signature checks out with the configured public key, so the backend never serves what clients would reject.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../context.js";
import { makeGuards } from "../lib/guards.js";
import { checkCharts, COINS, FRAMES } from "../indicators/charts.js";
import { loadSigningKeys, verifyOfficial, type SigningKeys } from "../indicators/sign.js";
import type { IndicatorStore, OfficialRow } from "../indicators/store.js";

/** Writes per signed-in wallet per 10 minutes. */
export const INDICATOR_WRITES_10M = 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A preset id: exactly 36 characters, then the anchored, fixed-length pattern (linear, no backtracking). */
const isId = (v: string): boolean => v.length === 36 && UUID.test(v);
/** An Official version: 1 to 6 digits, no leading zero. */
const isVersion = (v: string): boolean => v.length >= 1 && v.length <= 6 && /^[1-9][0-9]*$/.test(v);
const NAME_MAX = 60;
/** The request body as an object, or null when it is missing, null, an array or a plain value (answered with 400). */
const bodyOf = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const NO_BODY = { error: "the body must be a JSON object" };

export type IndicatorDeps = { store: () => IndicatorStore | null };

export function indicatorRoutes(ctx: Ctx, d: IndicatorDeps) {
  const { requireSession } = makeGuards(ctx);
  const keys = loadSigningKeys(ctx.config.indicatorSigningPrivateKey, ctx.config.indicatorSigningPublicKey);
  const ready = (reply: FastifyReply): { store: IndicatorStore; keys: SigningKeys } | null => {
    if ("problem" in keys) {
      void reply.code(503).send({ error: "indicator presets are not available right now" });
      return null;
    }
    const store = d.store();
    if (!store) {
      void reply.code(503).send({ error: "indicator presets are not available right now" });
      return null;
    }
    return { store, keys };
  };
  const view = (r: OfficialRow) => ({
    version: r.version,
    publishedAt: r.publishedAt,
    charts: r.payload.charts,
    ...(r.payload.constants ? { constants: r.payload.constants } : {}),
    changelog: r.changelog,
    signature: r.signature.toString("base64"),
  });
  const served = (req: FastifyRequest, reply: FastifyReply, k: SigningKeys, r: OfficialRow | null, maxAge: number) => {
    if (!r) return reply.code(404).send({ error: "no such Official version" });
    if (!verifyOfficial(r, r.signature, k.publicKey)) {
      req.log.error({ version: r.version }, "stored Official preset signature does not match the signing key");
      return reply.code(503).send({ error: "indicator presets are not available right now" });
    }
    return reply.header("cache-control", `public, max-age=${String(maxAge)}`).send(view(r));
  };

  const limit = async (req: FastifyRequest, reply: FastifyReply) => {
    if (reply.sent || !req.session) return;
    const n = await ctx.authStore.incr(`ratelimit:indicators_write:${req.session.sub.toLowerCase()}`, 600);
    if (n > INDICATOR_WRITES_10M) await reply.code(429).header("retry-after", "600").send({ error: "too many requests (indicators_write)" });
  };
  const noStore = (_req: FastifyRequest, reply: FastifyReply, done: () => void) => {
    reply.header("cache-control", "private, no-store");
    done();
  };
  /** The signed-in wallet; the session guard runs first, so a missing session is a bug, not a user error. */
  const wallet = (req: FastifyRequest): string => {
    if (!req.session) throw new Error("session guard did not run");
    return req.session.sub;
  };
  const cleanName = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    const s = v.normalize("NFC").trim();
    // printable text only: no control or format characters
    return s.length >= 1 && s.length <= NAME_MAX && !/[\p{Cc}\p{Cf}]/u.test(s) ? s : null;
  };

  return (app: FastifyInstance): Promise<void> => {
    app.get("/v1/indicators/official", async (req, reply) => {
      const r = ready(reply);
      if (!r) return reply;
      return served(req, reply, r.keys, await r.store.latestOfficial(), 300);
    });

    app.get("/v1/indicators/official/pubkey", async (_req, reply) => {
      const r = ready(reply);
      if (!r) return reply;
      return reply.header("cache-control", "public, max-age=86400").send({ algorithm: "Ed25519", publicKey: r.keys.publicRaw, encoding: "base64-raw" });
    });

    app.get<{ Params: { version: string } }>("/v1/indicators/official/:version", async (req, reply) => {
      const r = ready(reply);
      if (!r) return reply;
      if (!isVersion(req.params.version)) return reply.code(400).send({ error: "version must be a whole number" });
      return served(req, reply, r.keys, await r.store.official(Number(req.params.version)), 86_400);
    });

    const session = { preHandler: [requireSession, noStore] };
    const write = { preHandler: [requireSession, noStore, limit] };

    app.get("/v1/app/indicators/presets", session, async (req, reply) => {
      const r = ready(reply);
      if (!r) return reply;
      const user = await r.store.userId(wallet(req));
      return { presets: await r.store.listPresets(user) };
    });

    app.get<{ Params: { id: string } }>("/v1/app/indicators/presets/:id", session, async (req, reply) => {
      const r = ready(reply);
      if (!r) return reply;
      if (!isId(req.params.id)) return reply.code(404).send({ error: "no such preset" });
      const p = await r.store.getPreset(await r.store.userId(wallet(req)), req.params.id);
      return p ? { preset: p } : reply.code(404).send({ error: "no such preset" });
    });

    app.post<{ Body: { name?: unknown; source?: unknown; charts?: unknown } }>("/v1/app/indicators/presets", write, async (req, reply) => {
      const r = ready(reply);
      if (!r) return reply;
      const body = bodyOf(req.body);
      if (!body) return reply.code(400).send(NO_BODY);
      const name = cleanName(body.name);
      if (!name) return reply.code(400).send({ error: `name must be 1 to ${String(NAME_MAX)} characters` });
      const why = checkCharts(body.charts);
      if (why) return reply.code(400).send({ error: why });
      const user = await r.store.userId(wallet(req));
      const source = typeof body.source === "string" ? body.source : "";
      const off = /^official:v([1-9]\d{0,5})$/.exec(source);
      const own = /^preset:([0-9a-f-]{36})$/.exec(source);
      if (off) {
        if (!(await r.store.official(Number(off[1])))) return reply.code(400).send({ error: "no such Official version" });
      } else if (own) {
        if (!isId(own[1] ?? "") || !(await r.store.getPreset(user, own[1] ?? ""))) return reply.code(400).send({ error: "no such preset to base this on" });
      } else if (source !== "fresh") return reply.code(400).send({ error: 'source must be "fresh", "official:v<n>" or "preset:<id>"' });
      const made = await r.store.createPreset(user, name, source, body.charts as Record<string, unknown>);
      if (made === "name-taken") return reply.code(409).send({ error: "a preset with this name exists" });
      if (made === "too-many") return reply.code(409).send({ error: "too many saved presets" });
      return reply.code(201).send({ preset: made });
    });

    app.put<{ Params: { id: string }; Body: { name?: unknown; charts?: unknown } }>("/v1/app/indicators/presets/:id", write, async (req, reply) => {
      const r = ready(reply);
      if (!r) return reply;
      if (!isId(req.params.id)) return reply.code(404).send({ error: "no such preset" });
      const body = bodyOf(req.body);
      if (!body) return reply.code(400).send(NO_BODY);
      const change: { name?: string; charts?: Record<string, unknown> } = {};
      if (body.name !== undefined) {
        const name = cleanName(body.name);
        if (!name) return reply.code(400).send({ error: `name must be 1 to ${String(NAME_MAX)} characters` });
        change.name = name;
      }
      if (body.charts !== undefined) {
        const why = checkCharts(body.charts);
        if (why) return reply.code(400).send({ error: why });
        change.charts = body.charts as Record<string, unknown>;
      }
      if (!change.name && !change.charts) return reply.code(400).send({ error: "nothing to change" });
      const p = await r.store.updatePreset(await r.store.userId(wallet(req)), req.params.id, change);
      if (p === "name-taken") return reply.code(409).send({ error: "a preset with this name exists" });
      return p ? { preset: p } : reply.code(404).send({ error: "no such preset" });
    });

    app.delete<{ Params: { id: string } }>("/v1/app/indicators/presets/:id", write, async (req, reply) => {
      const r = ready(reply);
      if (!r) return reply;
      if (!isId(req.params.id)) return reply.code(404).send({ error: "no such preset" });
      const gone = await r.store.deletePreset(await r.store.userId(wallet(req)), req.params.id);
      return gone ? { deleted: true } : reply.code(404).send({ error: "no such preset" });
    });

    app.get("/v1/app/indicators/active", session, async (req, reply) => {
      const r = ready(reply);
      if (!r) return reply;
      return { active: await r.store.getActive(await r.store.userId(wallet(req))) };
    });

    app.post<{ Body: { symbol?: unknown; timeframe?: unknown; presetId?: unknown } }>("/v1/app/indicators/active", write, async (req, reply) => {
      const r = ready(reply);
      if (!r) return reply;
      const body = bodyOf(req.body);
      if (!body) return reply.code(400).send(NO_BODY);
      const { symbol, timeframe, presetId } = body;
      if (typeof symbol !== "string" || !(COINS as readonly string[]).includes(symbol)) return reply.code(400).send({ error: "symbol must be BTC, ETH or SOL" });
      if (typeof timeframe !== "string" || !(FRAMES as readonly string[]).includes(timeframe)) return reply.code(400).send({ error: "timeframe must be 5M, 15M, 4H or 1D" });
      if (typeof presetId !== "string") return reply.code(400).send({ error: 'presetId must be "official" or a preset id' });
      const user = await r.store.userId(wallet(req));
      if (presetId !== "official") {
        const p = isId(presetId) ? await r.store.getPreset(user, presetId) : null;
        if (!p) return reply.code(400).send({ error: "no such preset" });
        if (!p.charts[`${symbol}_${timeframe}`]) return reply.code(400).send({ error: "this preset has no settings for that chart" });
      }
      await r.store.setActive(user, symbol, timeframe, presetId);
      return { active: await r.store.getActive(user) };
    });
    return Promise.resolve();
  };
}
