import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodeEntities, parseFeed, safeUrl, toText } from "../src/lib/rss-parser.js";
import { NEWS_SOURCES } from "../src/news-sources.js";
import { fixture } from "./helpers.js";

describe("rss-parser", () => {
  it.each(NEWS_SOURCES.map((s) => s.code))("parses the recorded %s feed", (code) => {
    const items = parseFeed(fixture(`rss-${code}.xml`));
    expect(items.length).toBe(3);
    for (const it of items) {
      expect(it.title.length).toBeGreaterThan(0);
      expect(it.link).toMatch(/^https?:\/\//);
      expect(it.publishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(it.summary).not.toMatch(/<[a-z]/i);
      if (it.image) expect(it.image).toMatch(/^https?:\/\//);
    }
  });

  it("parses Atom", () => {
    const xml = `<feed><entry><title type="html">A &amp; B</title><link rel="alternate" href="https://a.example/1"/><link rel="self" href="https://a.example/self"/>
      <published>2026-12-01T10:00:00Z</published><summary>&lt;p&gt;Hi&lt;/p&gt;</summary><category term="Markets"/><media:thumbnail url="https://img.example/a.png"/></entry></feed>`;
    const [it] = parseFeed(xml);
    expect(it).toEqual({ title: "A & B", link: "https://a.example/1", publishedAt: "2026-12-01T10:00:00.000Z", summary: "Hi", image: "https://img.example/a.png", categories: ["Markets"] });
  });

  it("reads images from enclosure, media and the first <img>", () => {
    const base = (inner: string) => parseFeed(`<rss><channel><item><title>t</title><link>https://a.example</link>${inner}</item></channel></rss>`)[0]?.image;
    expect(base(`<enclosure url="https://i.example/e.jpg" type="image/jpeg"/>`)).toBe("https://i.example/e.jpg");
    expect(base(`<enclosure url="https://i.example/a.mp3" type="audio/mpeg"/>`)).toBe("");
    expect(base(`<media:content url="https://i.example/m.jpg" medium="image"/>`)).toBe("https://i.example/m.jpg");
    expect(base(`<media:content url="https://i.example/v.mp4" medium="video"/>`)).toBe("");
    expect(base(`<description><![CDATA[<p><img src="https://i.example/d.png"></p>]]></description>`)).toBe("https://i.example/d.png");
    expect(base(`<description><![CDATA[<img src="javascript:alert(1)">]]></description>`)).toBe("");
  });

  it("refuses non-http links, keeps text plain, clips summaries", () => {
    const xml = `<rss><item><title><![CDATA[<b>Bold</b> &#8217; &#x2019; &bogus;]]></title><link>javascript:alert(1)</link><guid>https://g.example/1</guid><description>${"word ".repeat(200)}</description><pubDate>not a date</pubDate></item></rss>`;
    const [it] = parseFeed(xml);
    expect(it?.title).toBe("Bold ’ ’ &bogus;");
    expect(it?.link).toBe("https://g.example/1");
    expect(it?.publishedAt).toBe("");
    expect(it?.summary.length).toBeLessThanOrEqual(400);
    expect(it?.summary.endsWith("…")).toBe(true);
  });

  it("caps items at 50 and gives [] for junk", () => {
    expect(parseFeed(`<rss>${"<item><title>t</title><link>https://a.example</link></item>".repeat(60)}</rss>`)).toHaveLength(50);
    expect(parseFeed("not xml")).toEqual([]);
  });

  it("helpers", () => {
    expect(decodeEntities("&lt;&#0;&#x110000;&amp;")).toBe("<&#0;&#x110000;&");
    expect(toText("<!-- c --><p>a&nbsp;b</p>")).toBe("a b");
    expect(safeUrl("ftp://x")).toBe("");
    expect(safeUrl("  http://x.example/a  ")).toBe("http://x.example/a");
  });

  it("property: never throws, links are always empty or http(s)", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 2000 }), fc.string({ maxLength: 200 }), (junk, link) => {
        const items = parseFeed(`<rss><item><title>${junk}</title><link>${link}</link><description>${junk}</description></item>${junk}</rss>`);
        for (const it of items) {
          expect(it.link === "" || /^https?:\/\//.test(it.link)).toBe(true);
          expect(it.image === "" || /^https?:\/\//.test(it.image)).toBe(true);
        }
      }),
      { numRuns: 500 },
    );
  });
});
