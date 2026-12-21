/**
 * Guarded image fetch for /api/img-proxy (spec §4.1; SPEC_NOTES N-020). Not an open proxy:
 * - https only, default port only, no credentials in the URL;
 * - the host must resolve to public addresses only, checked at connect time (so DNS rebinding cannot switch to a
 *   private address after the check);
 * - no redirects followed; image content types only; size and time capped.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";

/** Image types the proxy serves (no SVG: it can carry script). */
export const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);
/** Largest image the proxy serves (5 MB). */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 8000;

export type ImageResult = { contentType: string; body: Buffer };
export type ImageFetcher = (url: URL) => Promise<ImageResult>;

/** The image URL or answer was refused; `status` is sent to the client. */
export class ImageRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ImageRefused";
  }
}

const v4 = (ip: string) => ip.split(".").map(Number) as [number, number, number, number];

/** True for loopback, private, link-local, CGNAT, multicast, reserved and other non-public addresses. */
export function isNonPublicIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const [a, b] = v4(ip);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (kind === 6) {
    const s = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped?.[1]) return isNonPublicIp(mapped[1]);
    return s === "::" || s === "::1" || /^(fc|fd|fe[89ab]|ff)/.test(s) || s.startsWith("64:ff9b:") || s.startsWith("2001:db8") || s.startsWith("::ffff:");
  }
  return true;
}

/** Checks the URL's shape. Throws ImageRefused (400) when it is not an allowed image URL. */
export function checkImageUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ImageRefused("not a URL", 400);
  }
  if (u.protocol !== "https:") throw new ImageRefused("https only", 400);
  if (u.username || u.password) throw new ImageRefused("credentials not allowed", 400);
  if (u.port !== "" && u.port !== "443") throw new ImageRefused("default port only", 400);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) throw new ImageRefused("hostnames only", 400);
  if (!host.includes(".") || /\.(local|internal|localhost)$/i.test(host)) throw new ImageRefused("host not allowed", 400);
  return u;
}

/** A DNS lookup that refuses any non-public address. Exported for tests. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses: LookupAddress[]) => {
    if (err) return callback(err, "", 0);
    const list = addresses;
    if (list.length === 0 || list.some((a) => isNonPublicIp(a.address))) {
      return callback(Object.assign(new Error("address not allowed"), { code: "EADDRNOTALLOWED" }), "", 0);
    }
    const first = list[0] as LookupAddress;
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
    return callback(null, first.address, first.family);
  });
};

/** The real fetcher: node https with the guarded lookup. */
export const fetchImageGuarded: ImageFetcher = (url) =>
  new Promise((resolve, reject) => {
    const req = request(url, { method: "GET", lookup: guardedLookup, timeout: TIMEOUT_MS, headers: { accept: [...IMAGE_TYPES].join(","), "user-agent": "edger-one-img/1.0" } }, (res) => {
      readImageResponse(res, resolve, reject);
    });
    req.on("timeout", () => req.destroy(new ImageRefused("upstream timed out", 504)));
    req.on("error", (e) => {
      const blocked = (e as { code?: string }).code === "EADDRNOTALLOWED";
      reject(e instanceof ImageRefused ? e : new ImageRefused(blocked ? "address not allowed" : "upstream unreachable", blocked ? 403 : 502));
    });
    req.end();
  });

/** Checks status, type and size of an image answer and collects at most IMAGE_MAX_BYTES. */
export function readImageResponse(res: IncomingMessage, resolve: (v: { contentType: string; body: Buffer }) => void, reject: (e: ImageRefused) => void): void {
  const status = res.statusCode ?? 0;
  const type = (res.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (status !== 200) {
    res.resume();
    return reject(new ImageRefused(`upstream answered ${String(status)}`, 502));
  }
  if (!IMAGE_TYPES.has(type)) {
    res.resume();
    return reject(new ImageRefused("not an image", 415));
  }
  if (Number(res.headers["content-length"] ?? "0") > IMAGE_MAX_BYTES) {
    res.destroy();
    return reject(new ImageRefused("image too large", 413));
  }
  const chunks: Buffer[] = [];
  let total = 0;
  res.on("data", (c: Buffer) => {
    total += c.length;
    if (total > IMAGE_MAX_BYTES) {
      res.destroy();
      reject(new ImageRefused("image too large", 413));
      return;
    }
    chunks.push(c);
  });
  res.on("end", () => {
    resolve({ contentType: type, body: Buffer.concat(chunks) });
  });
  res.on("error", () => {
    reject(new ImageRefused("upstream failed", 502));
  });
}

/** Bounded set of image URLs seen in parsed feeds: the proxy serves only these. */
export class SeenImages {
  private readonly set = new Set<string>();
  constructor(private readonly max = 5000) {}
  add(url: string): void {
    if (!url) return;
    this.set.delete(url);
    this.set.add(url);
    if (this.set.size > this.max) {
      const oldest = this.set.values().next().value;
      if (oldest !== undefined) this.set.delete(oldest);
    }
  }
  has(url: string): boolean {
    return this.set.has(url);
  }
}
