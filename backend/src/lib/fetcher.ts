/**
 * fetch() with timeout and retry (spec §4.1). Only idempotent reads are retried: a POST is sent once, so an order
 * or a withdrawal can never be sent twice by this layer.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type FetchOptions = {
  /** Abort a single attempt after this many milliseconds. */
  timeoutMs?: number;
  /** Extra attempts for GET/HEAD on a network error, 429 or 5xx. Ignored for every other method. */
  retries?: number;
  /** Base backoff in milliseconds (doubled each attempt). */
  backoffMs?: number;
  /** Largest response body accepted, in bytes. */
  maxBytes?: number;
};

/** An upstream failed or timed out; `status` is what the client gets (502 or 504). */
export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "UpstreamError";
  }
}

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** True when an attempt may be repeated without side effects. */
export const isIdempotent = (method: string | undefined): boolean => ["GET", "HEAD"].includes((method ?? "GET").toUpperCase());

/** Fetches with a per-attempt timeout; retries idempotent requests on network errors, 408/425/429 and 5xx. */
export async function fetchWithRetry(fetchImpl: FetchLike, url: string, init: RequestInit = {}, opts: FetchOptions = {}): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const attempts = 1 + (isIdempotent(init.method) ? Math.max(0, opts.retries ?? 2) : 0);
  const backoffMs = opts.backoffMs ?? 200;
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(backoffMs * 2 ** (i - 1));
    try {
      const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (i < attempts - 1 && RETRYABLE.has(res.status)) {
        last = new UpstreamError(`upstream answered ${String(res.status)}`, res.status);
        continue;
      }
      return res;
    } catch (e) {
      last = e;
    }
  }
  if (last instanceof UpstreamError) throw last;
  throw new UpstreamError(last instanceof Error && last.name === "TimeoutError" ? "upstream timed out" : "upstream unreachable", 502);
}

/** Reads a body as bytes, refusing anything larger than `maxBytes`. */
export async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new UpstreamError("upstream body too large", 502);
  if (!res.body) return new Uint8Array();
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let step: Awaited<ReturnType<typeof reader.read>>;
    try {
      step = await reader.read();
    } catch (e) {
      // the per-attempt timeout also covers the body: a slow body is the upstream's fault (502), never ours (500)
      throw new UpstreamError(e instanceof Error && e.name === "TimeoutError" ? "upstream timed out" : "upstream unreachable", 502);
    }
    const { done, value } = step;
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new UpstreamError("upstream body too large", 502);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
