import { beforeEach, describe, expect, it } from "vitest";
import { ImageRefused } from "../src/lib/image-guard.js";
import { NEWS_SOURCES, NEWS_USER_AGENT } from "../src/news-sources.js";
import { FEED_DOWN_MS, resetFeedFailures } from "../src/routes/news.js";
import { clock, fakeFetch, fixture, makeApp, text } from "./helpers.js";

const feeds = (failing: string[] = []) =>
  fakeFetch((c) => {
    const s = NEWS_SOURCES.find((x) => x.url === c.url);
    if (!s) return text("", "text/plain", 404);
    if (failing.includes(s.code)) return text("blocked", "text/html", 403);
    return text(fixture(`rss-${s.code}.xml`));
  });

describe("news", () => {
  beforeEach(() => resetFeedFailures());

  it("has eight sources in one list, with unique codes", () => {
    expect(NEWS_SOURCES).toHaveLength(8);
    expect(new Set(NEWS_SOURCES.map((s) => s.code)).size).toBe(8);
    for (const s of NEWS_SOURCES) expect(s.url).toMatch(/^https:\/\//);
  });

  it("aggregates all eight, newest first, cached", async () => {
    const f = feeds();
    const { app } = await makeApp({}, { fetch: f });
    const r = await app.inject({ method: "GET", url: "/api/news" });
    expect(r.statusCode).toBe(200);
    const body = r.json<{ items: { source: string; publishedAt: string }[]; failed: string[]; sources: unknown[] }>();
    expect(new Set(body.items.map((i) => i.source)).size).toBe(8);
    expect(body.failed).toEqual([]);
    expect(body.sources).toHaveLength(8);
    const dates = body.items.map((i) => i.publishedAt);
    expect([...dates].sort().reverse()).toEqual(dates);
    expect(f.calls.every((c) => c.headers["user-agent"] === NEWS_USER_AGENT)).toBe(true);
    await app.inject({ method: "GET", url: "/api/news" });
    expect(f.calls).toHaveLength(8);
  });

  it("skips a failing feed and names it", async () => {
    const { app } = await makeApp({}, { fetch: feeds(["cdnews"]) });
    const body = (await app.inject({ method: "GET", url: "/api/news" })).json<{ items: { source: string }[]; failed: string[] }>();
    expect(body.failed).toEqual(["cdnews"]);
    expect(body.items.some((i) => i.source === "cdnews")).toBe(false);
  });

  it("skips a feed that failed in the last 15 minutes, then asks it again", async () => {
    const c = clock();
    const f = feeds(["cdnews"]);
    const { app } = await makeApp({}, { fetch: f, now: c.now });
    const asked = () => f.calls.filter((x) => x.url.includes("coindesk")).length;
    await app.inject({ method: "GET", url: "/api/news" });
    const first = asked();
    expect(first).toBeGreaterThan(0);
    c.advance(301_000); // the news cache has expired, the failure is still remembered
    const body = (await app.inject({ method: "GET", url: "/api/news" })).json<{ failed: string[]; items: unknown[] }>();
    expect(body.failed).toEqual(["cdnews"]);
    expect(body.items.length).toBeGreaterThan(0);
    expect(asked()).toBe(first);
    c.advance(FEED_DOWN_MS); // past the memory and the cache: asked again
    await app.inject({ method: "GET", url: "/api/news" });
    expect(asked()).toBeGreaterThan(first);
  });

  it("filters by source and category", async () => {
    const { app } = await makeApp({}, { fetch: feeds() });
    const bySource = (await app.inject({ method: "GET", url: "/api/news?source=decnews" })).json<{ items: { source: string; categories: string[] }[] }>();
    expect(bySource.items.length).toBeGreaterThan(0);
    expect(bySource.items.every((i) => i.source === "decnews")).toBe(true);
    const all = (await app.inject({ method: "GET", url: "/api/news" })).json<{ items: { categories: string[] }[] }>();
    const cat = all.items.flatMap((i) => i.categories)[0] ?? "none";
    const byCat = (await app.inject({ method: "GET", url: `/api/news?category=${encodeURIComponent(cat.toUpperCase())}` })).json<{ items: { categories: string[] }[] }>();
    expect(byCat.items.length).toBeGreaterThan(0);
    expect(byCat.items.every((i) => i.categories.some((c) => c.toLowerCase() === cat.toLowerCase()))).toBe(true);
  });

  it.each(NEWS_SOURCES.map((s) => s.code))("per-source route /api/%s gives its feed XML", async (code) => {
    const f = feeds();
    const { app } = await makeApp({}, { fetch: f });
    const r = await app.inject({ method: "GET", url: `/api/${code}` });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toMatch(/rss\+xml/);
    expect(r.body).toContain("<item");
    const sub = await app.inject({ method: "GET", url: `/api/${code}/anything/at/all` });
    expect(sub.statusCode).toBe(200);
    expect(f.calls).toHaveLength(1);
  });

  it("per-source route answers 502 when the feed fails", async () => {
    const { app } = await makeApp({}, { fetch: feeds(["ctnews"]) });
    expect((await app.inject({ method: "GET", url: "/api/ctnews" })).statusCode).toBe(502);
  });
});

describe("img-proxy (N-020)", () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");

  it("serves only images seen in the feeds, with protective headers", async () => {
    let fetched = 0;
    const { app } = await makeApp({}, {
      fetch: feeds(),
      fetchImage: () => {
        fetched++;
        return Promise.resolve({ contentType: "image/png", body: png });
      },
    });
    const unseen = await app.inject({ method: "GET", url: `/api/img-proxy?url=${encodeURIComponent("https://images.example.com/a.png")}` });
    expect(unseen.statusCode).toBe(403);
    const items = (await app.inject({ method: "GET", url: "/api/news" })).json<{ items: { image: string }[] }>().items;
    const img = items.map((i) => i.image).find((u) => u.startsWith("https://"));
    if (!img) throw new Error("no https image in fixtures");
    const r = await app.inject({ method: "GET", url: `/api/img-proxy?url=${encodeURIComponent(img)}` });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("image/png");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["content-security-policy"]).toContain("sandbox");
    expect(r.rawPayload.equals(png)).toBe(true);
    await app.inject({ method: "GET", url: `/api/img-proxy?url=${encodeURIComponent(img)}` });
    expect(fetched).toBe(1);
  });

  it("refuses bad URLs before any fetch", async () => {
    const { app } = await makeApp({}, { fetch: feeds(), fetchImage: () => Promise.reject(new Error("must not fetch")) });
    expect((await app.inject({ method: "GET", url: "/api/img-proxy" })).statusCode).toBe(400);
    for (const u of ["http://images.example.com/a.png", "https://127.0.0.1/a.png", "https://localhost/a.png", "javascript:alert(1)"]) {
      expect((await app.inject({ method: "GET", url: `/api/img-proxy?url=${encodeURIComponent(u)}` })).statusCode).toBe(400);
    }
  });

  it("passes refusals and failures through as their status", async () => {
    for (const [err, status] of [[new ImageRefused("not an image", 415), 415], [new Error("boom"), 502]] as const) {
      const { app, ctx } = await makeApp({}, { fetch: feeds(), fetchImage: () => Promise.reject(err) });
      ctx.seenImages.add("https://images.example.com/a.png");
      expect((await app.inject({ method: "GET", url: `/api/img-proxy?url=${encodeURIComponent("https://images.example.com/a.png")}` })).statusCode).toBe(status);
    }
  });
});
