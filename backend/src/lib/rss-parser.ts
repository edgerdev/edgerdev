/**
 * Zero-dependency RSS 2.0 / Atom parser (spec §4.1). It reads only the fields the news page needs and never
 * evaluates markup: every value comes back as plain text, and links and images only as http(s) URLs.
 */

export type FeedItem = {
  title: string;
  link: string;
  /** ISO 8601, or "" when the feed gives no usable date. */
  publishedAt: string;
  summary: string;
  image: string;
  categories: string[];
};

const MAX_ITEMS = 50;
const MAX_SUMMARY = 400;

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Decodes the XML/HTML entities feeds use. Unknown named entities are left as written. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e.startsWith("#x") || e.startsWith("#X")) return codePoint(parseInt(e.slice(2), 16), m);
    if (e.startsWith("#")) return codePoint(parseInt(e.slice(1), 10), m);
    return NAMED[e] ?? m;
  });
}

const codePoint = (n: number, fallback: string) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback);

const unCdata = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");

/** Removes tags, decodes entities, collapses whitespace. */
export function toText(s: string): string {
  const noTags = decodeEntities(unCdata(s).replace(/<!--[\s\S]*?-->/g, "")).replace(/<[^>]*>/g, " ");
  return decodeEntities(noTags).replace(/\s+/g, " ").trim();
}

/** Gives the URL only if it is absolute http(s); otherwise "". */
export function safeUrl(raw: string): string {
  const s = decodeEntities(unCdata(raw)).trim();
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : "";
  } catch {
    return "";
  }
}

const esc = (tag: string) => tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Inner text of the first `<tag>…</tag>` in `xml`, or "". */
function inner(xml: string, tag: string): string {
  const m = new RegExp(`<${esc(tag)}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc(tag)}>`, "i").exec(xml);
  return m?.[1] ?? "";
}

/** Value of attribute `attr` on the first `<tag …>` in `xml` that passes `pick`, or "". */
function attr(xml: string, tag: string, name: string, pick: (tagText: string) => boolean = () => true): string {
  const re = new RegExp(`<${esc(tag)}\\b([^>]*)/?>`, "gi");
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const attrs = m[1] ?? "";
    if (!pick(attrs)) continue;
    const a = new RegExp(`\\b${esc(name)}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(attrs);
    if (a) return a[2] ?? a[3] ?? "";
  }
  return "";
}

function blocks(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${esc(tag)}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc(tag)}>`, "gi");
  for (let m = re.exec(xml); m && out.length < MAX_ITEMS; m = re.exec(xml)) out.push(m[1] ?? "");
  return out;
}

function isoDate(raw: string): string {
  const t = Date.parse(toText(raw));
  return Number.isNaN(t) ? "" : new Date(t).toISOString();
}

function image(block: string, html: string): string {
  const candidates = [
    attr(block, "media:content", "url", (a) => !/\bmedium\s*=\s*["'](?!image)/i.test(a)),
    attr(block, "media:thumbnail", "url"),
    attr(block, "enclosure", "url", (a) => /\btype\s*=\s*["']image\//i.test(a)),
    attr(unCdata(decodeEntities(html)), "img", "src"),
  ];
  for (const c of candidates) {
    const u = safeUrl(c);
    if (u) return u;
  }
  return "";
}

function clip(s: string): string {
  return s.length <= MAX_SUMMARY ? s : `${s.slice(0, MAX_SUMMARY - 1).trimEnd()}…`;
}

/** Parses an RSS 2.0 or Atom document into at most 50 items. Malformed input gives an empty list, never a throw. */
export function parseFeed(xml: string): FeedItem[] {
  const rss = blocks(xml, "item");
  if (rss.length > 0) {
    return rss.map((b) => {
      const html = inner(b, "content:encoded") || inner(b, "description");
      return {
        title: toText(inner(b, "title")),
        link: safeUrl(inner(b, "link")) || safeUrl(inner(b, "guid")),
        publishedAt: isoDate(inner(b, "pubDate") || inner(b, "dc:date")),
        summary: clip(toText(inner(b, "description") || html)),
        image: image(b, html),
        categories: blocks(b, "category").map(toText).filter(Boolean).slice(0, 10),
      };
    });
  }
  return blocks(xml, "entry").map((b) => {
    const html = inner(b, "content") || inner(b, "summary");
    return {
      title: toText(inner(b, "title")),
      link: safeUrl(attr(b, "link", "href", (a) => !/\brel\s*=\s*["'](?!alternate)/i.test(a))),
      publishedAt: isoDate(inner(b, "published") || inner(b, "updated")),
      summary: clip(toText(inner(b, "summary") || html)),
      image: image(b, html),
      categories: [...b.matchAll(/<category\b[^>]*\bterm\s*=\s*["']([^"']*)["']/gi)].map((m) => toText(m[1] ?? "")).filter(Boolean).slice(0, 10),
    };
  });
}
