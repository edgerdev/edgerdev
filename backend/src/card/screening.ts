/**
 * Reload screening (spec §9): reload sources (the paying wallet and sender) and reload orders are checked against sanctions lists and
 * known-exploit addresses before the fill. Free public sources only (SPEC_NOTES N-052):
 * - OFAC SDN list (US Treasury), the "Digital Currency Address - <coin> <address>" entries of SDN.CSV;
 * - ScamSniffer's public blacklist of drainer and exploit addresses (github.com/scamsniffer/scam-database).
 * Lists are refreshed on a schedule and kept in the store, so a restart screens with the last good copy. If no
 * list is missing (never loaded, here or in the store), screening answers "unavailable" and reloads are refused
 * (fail closed); the server then retries the missing list every 10 minutes.
 */
import type { FetchLike } from "../lib/fetcher.js";
import type { Store } from "../lib/store.js";

export type ScreenEntry = { chain: "evm" | "tron"; address: string };
export type ScreenResult = { status: "clear" } | { status: "hit"; source: string; address: string } | { status: "unavailable" };
export interface Screener {
  check(entries: ScreenEntry[]): Promise<ScreenResult>;
}

export type ScreeningSource = { name: string; url: string; parse: (body: string) => string[] };

const OFAC_ADDRESS = /Digital Currency Address - ([A-Z0-9]{2,10}) ([A-Za-z0-9]{20,100})/g;

/** Addresses from OFAC's SDN.CSV (every coin; EVM ones lower-cased, others kept as written). */
export function parseOfac(csv: string): string[] {
  const out = new Set<string>();
  for (const m of csv.matchAll(OFAC_ADDRESS)) {
    const a = m[2] ?? "";
    out.add(/^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : a);
  }
  return [...out];
}

/** Addresses from a JSON array of strings (ScamSniffer's blacklist/address.json). */
export function parseAddressJson(body: string): string[] {
  const v = JSON.parse(body) as unknown;
  if (!Array.isArray(v)) throw new Error("address list is not an array");
  return v.filter((x): x is string => typeof x === "string" && /^0x[0-9a-fA-F]{40}$|^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(x)).map((x) => (x.startsWith("0x") ? x.toLowerCase() : x));
}

export const SCREENING_SOURCES: readonly ScreeningSource[] = Object.freeze([
  { name: "OFAC SDN", url: "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV", parse: parseOfac },
  { name: "ScamSniffer blacklist", url: "https://raw.githubusercontent.com/scamsniffer/scam-database/main/blacklist/address.json", parse: parseAddressJson },
]);

const key = (name: string) => `screening:list:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
/** OFAC's export service can take minutes to answer. */
export const SCREENING_FETCH_TIMEOUT_MS = 300_000;
type Stored = { fetchedAt: number; addresses: string[] };

export type ScreeningOptions = { store: Store; fetch: FetchLike; now: () => number; sources?: readonly ScreeningSource[]; log: { warn(m: string): void; info(m: string): void }; onRefreshFailed?: (source: string, why: string) => void };

export function createScreening(o: ScreeningOptions) {
  const sources = o.sources ?? SCREENING_SOURCES;
  const lists = new Map<string, { fetchedAt: number; set: Set<string> }>();
  const norm = (e: ScreenEntry) => (e.chain === "evm" ? e.address.toLowerCase() : e.address);

  async function loadStored(): Promise<void> {
    for (const s of sources) {
      if (lists.has(s.name)) continue;
      const raw = await o.store.get(key(s.name)).catch(() => null);
      if (!raw) continue;
      const v = JSON.parse(raw) as Stored;
      lists.set(s.name, { fetchedAt: v.fetchedAt, set: new Set(v.addresses) });
    }
  }

  /** Downloads every source; a failed one keeps its last good copy. Gives counts per source. */
  async function refresh(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const s of sources) {
      try {
        const res = await o.fetch(s.url, { method: "GET", signal: AbortSignal.timeout(SCREENING_FETCH_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`answered ${String(res.status)}`);
        const addresses = s.parse(await res.text());
        if (addresses.length === 0) throw new Error("no addresses found");
        lists.set(s.name, { fetchedAt: o.now(), set: new Set(addresses) });
        await o.store.set(key(s.name), JSON.stringify({ fetchedAt: o.now(), addresses } satisfies Stored)).catch(() => undefined);
        counts[s.name] = addresses.length;
      } catch (e) {
        const why = (e as Error).message;
        o.log.warn(`screening: ${s.name} refresh failed (${why}); keeping the last good copy`);
        o.onRefreshFailed?.(s.name, why);
      }
    }
    return counts;
  }

  const screener: Screener = {
    async check(entries) {
      await loadStored();
      if (sources.some((s) => !lists.has(s.name))) return { status: "unavailable" };
      for (const e of entries) {
        const a = norm(e);
        for (const [name, l] of lists) if (l.set.has(a)) return { status: "hit", source: name, address: a };
      }
      return { status: "clear" };
    },
  };

  return {
    screener,
    refresh,
    /** Sources with no copy at all (the server retries these every 10 minutes). */
    missing: async () => {
      await loadStored();
      return sources.filter((s) => !lists.has(s.name)).map((s) => s.name);
    },
    /** For the status page and tests: list sizes and ages. */
    info: () => [...lists].map(([name, l]) => ({ name, count: l.set.size, fetchedAt: new Date(l.fetchedAt).toISOString() })),
  };
}
export type Screening = ReturnType<typeof createScreening>;
