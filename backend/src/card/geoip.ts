/**
 * Card-creation geofence (spec §9, SPEC_NOTES N-053): the request IP's country must be on CARD_COUNTRIES, which
 * mirrors izipay's country list. An empty list blocks card creation everywhere.
 *
 * IP to country: DB-IP's free "IP to Country Lite" file (CC BY 4.0, no account needed; attribution shown on the
 * status page). It is downloaded monthly to GEOIP_DIR and loaded into memory; lookups are a binary search.
 */
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import type { FetchLike } from "../lib/fetcher.js";

export const GEOIP_FILE = "dbip-country-lite.csv.gz";
export const GEOIP_ATTRIBUTION = { text: "IP geolocation by DB-IP", url: "https://db-ip.com" };
const dbipUrl = (d: Date) => `https://download.db-ip.com/free/dbip-country-lite-${d.toISOString().slice(0, 7)}.csv.gz`;

/** EEA countries (EU 27 plus Iceland, Liechtenstein, Norway): card ordering there is reviewed before July 2027. */
export const EEA = Object.freeze(["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE", "IS", "LI", "NO"]);

export type GeoLookup = (ip: string) => string | null;

function v4(ip: string): number {
  const p = ip.split(".").map(Number);
  return (((p[0] ?? 0) << 24) >>> 0) + ((p[1] ?? 0) << 16) + ((p[2] ?? 0) << 8) + (p[3] ?? 0);
}

function v6(ip: string): bigint {
  let s = ip;
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m?.[1] && m[2]) {
    const n = v4(m[2]);
    s = `${m[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head = "", tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail !== "" ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t];
  return groups.reduce((acc, g) => (acc << 16n) + BigInt(parseInt(g || "0", 16)), 0n);
}

/** In-memory ranges, sorted by start. */
export class GeoTable {
  private s4: Uint32Array = new Uint32Array(0);
  private e4: Uint32Array = new Uint32Array(0);
  private c4: string[] = [];
  private s6: bigint[] = [];
  private e6: bigint[] = [];
  private c6: string[] = [];
  rows = 0;

  static fromRows(rows: Iterable<[string, string, string]>): GeoTable {
    const t = new GeoTable();
    const a4: [number, number, string][] = [];
    const a6: [bigint, bigint, string][] = [];
    for (const [from, to, cc] of rows) {
      if (!/^[A-Z]{2}$/.test(cc)) continue;
      if (isIP(from) === 4 && isIP(to) === 4) a4.push([v4(from), v4(to), cc]);
      else if (isIP(from) === 6 && isIP(to) === 6) a6.push([v6(from), v6(to), cc]);
    }
    a4.sort((x, y) => x[0] - y[0]);
    a6.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
    t.s4 = Uint32Array.from(a4.map((r) => r[0]));
    t.e4 = Uint32Array.from(a4.map((r) => r[1]));
    t.c4 = a4.map((r) => r[2]);
    t.s6 = a6.map((r) => r[0]);
    t.e6 = a6.map((r) => r[1]);
    t.c6 = a6.map((r) => r[2]);
    t.rows = a4.length + a6.length;
    return t;
  }

  lookup(ip: string): string | null {
    let addr = ip;
    if (addr.startsWith("::ffff:") && isIP(addr.slice(7)) === 4) addr = addr.slice(7);
    const kind = isIP(addr);
    if (kind === 4) {
      const n = v4(addr);
      let lo = 0;
      let hi = this.s4.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if ((this.s4[mid] ?? 0) > n) hi = mid - 1;
        else lo = mid + 1;
      }
      return hi >= 0 && n <= (this.e4[hi] ?? 0) ? (this.c4[hi] ?? null) : null;
    }
    if (kind === 6) {
      const n = v6(addr);
      let lo = 0;
      let hi = this.s6.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if ((this.s6[mid] ?? 0n) > n) hi = mid - 1;
        else lo = mid + 1;
      }
      return hi >= 0 && n <= (this.e6[hi] ?? 0n) ? (this.c6[hi] ?? null) : null;
    }
    return null;
  }
}

async function readGz(path: string): Promise<GeoTable> {
  const rows: [string, string, string][] = [];
  const rl = createInterface({ input: createReadStream(path).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    const [a = "", b = "", c = ""] = line.replace(/"/g, "").split(",");
    rows.push([a, b, c.trim()]);
  }
  return GeoTable.fromRows(rows);
}

export type GeoipOptions = { dir: string; fetch: FetchLike; now: () => number; log: { warn(m: string): void; info(m: string): void } };

export function createGeoip(o: GeoipOptions) {
  let table: GeoTable | null = null;
  let loadedAt: number | null = null;
  const path = join(o.dir, GEOIP_FILE);

  async function load(): Promise<boolean> {
    if (!existsSync(path)) return false;
    try {
      table = await readGz(path);
      loadedAt = o.now();
      return table.rows > 0;
    } catch (e) {
      o.log.warn(`geoip: could not read ${GEOIP_FILE} (${(e as Error).message})`);
      return false;
    }
  }

  /** Downloads this month's file (or last month's, early in a month), then loads it. */
  async function refresh(): Promise<boolean> {
    mkdirSync(o.dir, { recursive: true });
    const now = new Date(o.now());
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
    for (const d of [now, prev]) {
      try {
        const res = await o.fetch(dbipUrl(d), { method: "GET", signal: AbortSignal.timeout(120_000) });
        if (!res.ok || !res.body) continue;
        const tmp = `${path}.part`;
        await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
        renameSync(tmp, path);
        if (await load()) return true;
      } catch (e) {
        o.log.warn(`geoip: download failed (${(e as Error).message})`);
      }
    }
    return false;
  }

  return {
    load,
    refresh,
    lookup: ((ip) => table?.lookup(ip) ?? null) as GeoLookup,
    ready: () => table !== null && table.rows > 0,
    /** How old the file on disk is (Infinity when missing). */
    fileAgeMs: () => (existsSync(path) ? o.now() - statSync(path).mtimeMs : Number.POSITIVE_INFINITY),
    info: () => ({ rows: table?.rows ?? 0, loadedAt: loadedAt ? new Date(loadedAt).toISOString() : null }),
  };
}
export type Geoip = ReturnType<typeof createGeoip>;

export type GeoDecision = { ok: true; country: string } | { ok: false; status: 403 | 503; reason: string };

/** The geofence rule for card creation (spec §9). */
export function geofence(countries: readonly string[], ready: boolean, lookup: GeoLookup, ip: string): GeoDecision {
  if (countries.length === 0) return { ok: false, status: 403, reason: "card ordering is not open in any country yet" };
  if (!ready) return { ok: false, status: 503, reason: "card ordering is paused: the country check is not ready" };
  const cc = lookup(ip);
  if (!cc) return { ok: false, status: 403, reason: "card ordering is not available from your location" };
  if (!countries.includes(cc)) return { ok: false, status: 403, reason: "card ordering is not available in your country" };
  return { ok: true, country: cc };
}
