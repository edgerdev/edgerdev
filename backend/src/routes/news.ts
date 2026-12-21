/**
 * News (spec §4.1 news): the eight feeds aggregated, newest first, cached 300 s. A feed that fails is skipped and
 * named in `failed`; the rest still come back.
 */
import type { FastifyInstance } from "fastify";
import { CACHE_TTL } from "../config.js";
import type { Ctx } from "../context.js";
import { callUpstream } from "../lib/cached-proxy.js";
import { parseFeed, type FeedItem } from "../lib/rss-parser.js";
import { NEWS_SOURCES, NEWS_USER_AGENT, type NewsSource } from "../news-sources.js";

export type NewsItem = FeedItem & { source: string; sourceName: string };
export type NewsBody = { items: NewsItem[]; sources: { code: string; name: string }[]; failed: string[]; updatedAt: string };

/** The raw feed XML for one source, cached 300 s. Throws when the feed does not answer 200. */
export function feedXml(ctx: Ctx, s: NewsSource): Promise<string> {
  return ctx.cache.get(`news:raw:${s.code}`, CACHE_TTL.news, async () => {
    const up = await callUpstream(ctx.fetch, s.url, { method: "GET", headers: { accept: "application/rss+xml, application/xml, text/xml", "user-agent": NEWS_USER_AGENT } }, { timeoutMs: 8000, retries: 1 });
    if (up.status !== 200) throw new Error(`${s.code} answered ${String(up.status)}`);
    return up.body;
  });
}

/**
 * A feed that just failed is skipped for this long (longer than the 300 s news cache), so one dead feed does not make
 * every rebuild wait out its timeouts (8 s, one retry); it is asked again on the first rebuild after this.
 */
export const FEED_DOWN_MS = 900_000;
const feedDownUntil = new Map<string, number>();
/** Forget remembered feed failures (tests). */
export const resetFeedFailures = (): void => feedDownUntil.clear();

/** Every source fetched and parsed; items sorted newest first. A feed that failed in the last 15 minutes is named in `failed` without being asked again. */
export async function aggregate(ctx: Ctx): Promise<NewsBody> {
  const results = await Promise.allSettled(
    NEWS_SOURCES.map(async (s) => {
      if ((feedDownUntil.get(s.code) ?? 0) > ctx.now()) throw new Error(`${s.code} failed recently`);
      try {
        return { s, items: parseFeed(await feedXml(ctx, s)) };
      } catch (e) {
        feedDownUntil.set(s.code, ctx.now() + FEED_DOWN_MS);
        throw e;
      }
    }),
  );
  const items: NewsItem[] = [];
  const failed: string[] = [];
  results.forEach((r, i) => {
    const src = NEWS_SOURCES[i];
    if (!src) return;
    if (r.status === "rejected") failed.push(src.code);
    else for (const it of r.value.items) if (it.title && it.link) items.push({ ...it, source: src.code, sourceName: src.name });
  });
  items.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  return { items, sources: NEWS_SOURCES.map(({ code, name }) => ({ code, name })), failed, updatedAt: new Date(ctx.now()).toISOString() };
}

/** Registers GET /news (all feeds merged, filter by source or category). */
export function newsRoutes(ctx: Ctx) {
  return (app: FastifyInstance, _o: unknown, done: (e?: Error) => void): void => {
    /** GET /api/news?source=<code>&category=<text>: aggregated items, optionally filtered. */
    app.get("/news", async (req) => {
      const body = await ctx.cache.get("news:all", CACHE_TTL.news, () => aggregate(ctx));
      for (const it of body.items) ctx.seenImages.add(it.image);
      const { source, category } = req.query as { source?: unknown; category?: unknown };
      let items = body.items;
      if (typeof source === "string" && source) items = items.filter((i) => i.source === source);
      if (typeof category === "string" && category) {
        const c = category.toLowerCase();
        items = items.filter((i) => i.categories.some((x) => x.toLowerCase() === c));
      }
      return { ...body, items };
    });
    done();
  };
}
