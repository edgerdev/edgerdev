/**
 * Per-source RSS (spec §4.1 rss): GET /api/<code> and /api/<code>/* return that source's feed XML (cached 300 s;
 * the sub-path is ignored, so a client never chooses the upstream URL). GET /api/img-proxy?url= serves feed
 * thumbnails with CORS, guarded so it is not an open proxy (SPEC_NOTES N-020).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { CACHE_TTL } from "../config.js";
import type { Ctx } from "../context.js";
import { parseFeed } from "../lib/rss-parser.js";
import { checkImageUrl, ImageRefused } from "../lib/image-guard.js";
import { NEWS_SOURCES } from "../news-sources.js";
import { feedXml } from "./news.js";

/** Registers one raw-feed route per news source and the guarded image proxy. */
export function rssRoutes(ctx: Ctx) {
  return (app: FastifyInstance, _o: unknown, done: (e?: Error) => void): void => {
    for (const s of NEWS_SOURCES) {
      const handler = async (_req: FastifyRequest, reply: FastifyReply) => {
        let xml: string;
        try {
          xml = await feedXml(ctx, s);
        } catch {
          return reply.code(502).send({ error: `${s.name} is not answering` });
        }
        for (const it of parseFeed(xml)) ctx.seenImages.add(it.image);
        return reply.header("content-type", "application/rss+xml; charset=utf-8").header("cache-control", `public, max-age=${String(CACHE_TTL.news)}`).send(xml);
      };
      app.get(`/${s.code}`, handler);
      app.get(`/${s.code}/*`, handler);
    }

    /** GET /api/img-proxy?url=<https image URL from a feed>. */
    app.get("/img-proxy", async (req, reply) => {
      const raw = (req.query as { url?: unknown }).url;
      if (typeof raw !== "string" || raw.length > 2048) return reply.code(400).send({ error: "url is required" });
      let url: URL;
      try {
        url = checkImageUrl(raw);
      } catch (e) {
        if (e instanceof ImageRefused) return reply.code(e.status).send({ error: e.message });
        throw e;
      }
      if (!ctx.seenImages.has(url.toString())) return reply.code(403).send({ error: "only images from the news feeds" });
      let img: { contentType: string; b64: string };
      try {
        img = await ctx.cache.get(`img:${url.toString()}`, CACHE_TTL.image, async () => {
          const r = await ctx.fetchImage(url);
          return { contentType: r.contentType, b64: r.body.toString("base64") };
        });
      } catch (e) {
        if (e instanceof ImageRefused) return reply.code(e.status).send({ error: e.message });
        return reply.code(502).send({ error: "image not available" });
      }
      return reply
        .header("content-type", img.contentType)
        .header("cache-control", `public, max-age=${String(CACHE_TTL.image)}`)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .send(Buffer.from(img.b64, "base64"));
    });
    done();
  };
}
