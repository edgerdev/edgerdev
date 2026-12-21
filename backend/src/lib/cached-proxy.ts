/**
 * Upstream calls and the cached GET proxy factory (spec §4.1 cached-proxy). Paths are checked against an
 * allowlist and only ever appended to a fixed upstream base, so a client can never pick the host.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Cache } from "./cache.js";
import { fetchWithRetry, readCapped, UpstreamError, type FetchLike } from "./fetcher.js";

export type Upstream = { status: number; contentType: string; body: string };

// text/html from an upstream is sent as text/plain: third-party markup never renders on our origin.
const TEXT_TYPES = /^(application\/(json|xml|rss\+xml|atom\+xml)|text\/(plain|xml))$/;
/** Largest upstream answer the gateway reads (4 MB). */
export const MAX_UPSTREAM_BYTES = 4 * 1024 * 1024;

/** Calls an upstream and gives status, an allowed content type and the body as text (capped). */
export async function callUpstream(fetchImpl: FetchLike, url: string, init: RequestInit = {}, opts: { timeoutMs?: number; retries?: number; maxBytes?: number } = {}): Promise<Upstream> {
  const res = await fetchWithRetry(fetchImpl, url, init, opts);
  const bytes = await readCapped(res, opts.maxBytes ?? MAX_UPSTREAM_BYTES);
  const raw = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return { status: res.status, contentType: TEXT_TYPES.test(raw) ? raw : "text/plain", body: new TextDecoder().decode(bytes) };
}

/** Sends an upstream result to the client. */
export function sendUpstream(reply: FastifyReply, up: Upstream): FastifyReply {
  return reply.code(up.status).header("content-type", `${up.contentType}; charset=utf-8`).send(up.body);
}

/** Wildcard path checks: plain segments only, no traversal, no empty segments. */
export function cleanPath(p: string): string | null {
  if (p.length > 200 || !/^[A-Za-z0-9._\-/]*$/.test(p)) return null;
  if (p.split("/").some((seg, i, all) => seg === ".." || seg === "." || (seg === "" && i !== all.length - 1))) return null;
  return p;
}

/** The raw query string of a request (without "?"), or null when longer than 2048 characters. */
export function rawQuery(req: FastifyRequest): string | null {
  const i = req.url.indexOf("?");
  const q = i === -1 ? "" : req.url.slice(i + 1);
  return q.length > 2048 ? null : q;
}

export type CachedProxyOptions = {
  /** Route prefix, for example "/binance". */
  prefix: string;
  /** Fixed upstream base URL without a trailing slash. */
  base: string;
  /** True when the wildcard path may be fetched. */
  allow: (path: string) => boolean;
  /** Cache lifetime in seconds for a path. */
  ttl: (path: string) => number;
  /** Extra upstream request headers (keys are added here, server-side only). */
  headers?: () => Record<string, string>;
  /** Cache key namespace. */
  name: string;
  /** True for paths that are never cached (an answer the user will sign, or a status they are waiting on). */
  fresh?: (path: string) => boolean;
  /**
   * Optional second host with the same API. The primary is tried once with `primaryTimeoutMs`; when it is
   * unreachable, answers 5xx, or refuses by region (403/451), the same path goes to `base` here.
   */
  fallback?: { base: string; primaryTimeoutMs: number };
  fetch: FetchLike;
  cache: Cache;
};

/** Registers `GET <prefix>/*` as a cached proxy to `base`. Only 2xx answers are cached. */
export function cachedGetProxy(app: FastifyInstance, o: CachedProxyOptions): void {
  app.get(`${o.prefix}/*`, async (req, reply) => {
    const path = cleanPath((req.params as { "*": string })["*"]);
    const q = rawQuery(req);
    if (path === null || q === null || !o.allow(path)) return reply.code(404).send({ error: "not found" });
    const rel = `${path}${q ? `?${q}` : ""}`;
    const init = () => ({ method: "GET", headers: { accept: "application/json", ...o.headers?.() } });
    const fetchIt = async (): Promise<Upstream> => {
      if (!o.fallback) return callUpstream(o.fetch, `${o.base}/${rel}`, init());
      try {
        const first = await callUpstream(o.fetch, `${o.base}/${rel}`, init(), { retries: 0, timeoutMs: o.fallback.primaryTimeoutMs });
        if (first.status < 500 && first.status !== 403 && first.status !== 451) return first;
      } catch (e) {
        if (!(e instanceof UpstreamError)) throw e;
      }
      return callUpstream(o.fetch, `${o.fallback.base}/${rel}`, init());
    };
    if (o.fresh?.(path)) return sendUpstream(reply, await fetchIt());
    // one cache entry per path, whichever host answered
    const up = await o.cache.get(`${o.name}:${rel}`, o.ttl(path), async () => {
      const r = await fetchIt();
      if (r.status < 200 || r.status >= 300) throw new PassThrough(r);
      return r;
    }).catch((e: unknown) => {
      if (e instanceof PassThrough) return e.upstream;
      throw e;
    });
    return sendUpstream(reply, up);
  });
}

/** Carries a non-2xx upstream answer out of the cache loader so it is returned but never cached. */
export class PassThrough extends Error {
  constructor(readonly upstream: Upstream) {
    super("uncached upstream answer");
  }
}

export { UpstreamError };
