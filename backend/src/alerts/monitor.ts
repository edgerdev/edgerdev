/**
 * Health monitor (playbook 06b; spec §4.2 status, §9): one check a minute. It
 * - records trading-plane uptime for the status page (a minute counts as up when the server ran the check and
 *   both venues answered);
 * - opens and clears the condition alarms: Redis down, Postgres down, reconcile stuck, a venue down.
 * The server cannot report its own death: `scripts/watchdog.ts`, run from outside, posts "server-down".
 */
import { HL_BASE } from "../routes/hl.js";
import { ASTER_HOSTS, asterHeaders } from "../routes/aster.js";
import type { AsterNetwork, HlNetwork } from "../config.js";
import type { FetchLike } from "../lib/fetcher.js";
import type { Store } from "../lib/store.js";
import type { AlertSink } from "./alerts.js";

export const MONITOR_INTERVAL_MS = 60_000;
/** A venue is "down" after this many failed checks in a row (one blip is not an outage). */
export const VENUE_FAILS_TO_ALERT = 3;

export type Probe = () => Promise<boolean>;

export type MonitorDeps = {
  store: Store;
  alerts: AlertSink;
  now: () => number;
  venues: Record<string, Probe>;
  /** Postgres check (card plane only). */
  postgres?: Probe;
  /** Time of the reconcile loop's last good pass, and the gap after which it counts as stuck. */
  reconcile?: { lastOkAt: () => number; stuckAfterMs: number };
  /** Called after each check (alert repeats). */
  after?: () => void;
};

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Venue probes: Hyperliquid's public meta and Aster's ping, 10 s each. */
export function venueProbes(fetch: FetchLike, asterNetwork: AsterNetwork, hlNetwork: HlNetwork = "testnet"): Record<string, Probe> {
  const ok = async (p: Promise<Response>) => {
    try {
      return (await p).ok;
    } catch {
      return false;
    }
  };
  return {
    hyperliquid: () => ok(fetch(`${HL_BASE[hlNetwork]}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "meta" }), signal: AbortSignal.timeout(10_000) })),
    aster: () => ok(fetch(`${ASTER_HOSTS[asterNetwork].fapi}/fapi/v1/ping`, { method: "GET", headers: asterHeaders(asterNetwork), signal: AbortSignal.timeout(10_000) })),
  };
}

export function createMonitor(d: MonitorDeps) {
  const fails = new Map<string, number>();
  const venueNow = new Map<string, boolean>();
  let timer: NodeJS.Timeout | null = null;

  async function check(): Promise<void> {
    const now = d.now();
    // Redis
    if (d.store.available()) d.alerts.clear("redis-down", "Redis answers again");
    else d.alerts.open("redis-down", { what: "Redis is not answering. Card Apple Pay codes and shared rate limits are paused; sign-in falls back to one process.", where: "backend, Redis DB 11", action: "Dev checks Redis now." });
    // Postgres
    if (d.postgres) {
      if (await d.postgres()) d.alerts.clear("postgres-down", "Postgres answers again");
      else d.alerts.open("postgres-down", { what: "Postgres is not answering. Card orders and top-ups are paused.", where: "backend, database edger_one", action: "Dev checks Postgres now." });
    }
    // reconcile loop
    if (d.reconcile) {
      const gap = now - d.reconcile.lastOkAt();
      if (gap > d.reconcile.stuckAfterMs) d.alerts.open("reconcile-stuck", { what: `The card reconcile loop has not finished a pass for ${String(Math.round(gap / 1000))}s.`, where: "backend card plane", action: "Dev checks the server log." });
      else d.alerts.clear("reconcile-stuck", "reconcile passes again");
    }
    // venues
    let allUp = true;
    for (const [name, probe] of Object.entries(d.venues)) {
      const up = await probe();
      venueNow.set(name, up);
      if (up) {
        fails.set(name, 0);
        d.alerts.clear(`venue-down-${name}`, `${name} answers again`);
      } else {
        allUp = false;
        const n = (fails.get(name) ?? 0) + 1;
        fails.set(name, n);
        if (n >= VENUE_FAILS_TO_ALERT) d.alerts.open(`venue-down-${name}`, { what: `${name} has not answered for ${String(n)} checks in a row. Trading through it may fail.`, where: `upstream venue ${name}`, action: "Dev checks the venue's own status page. No action if it is their outage." }, "yellow");
      }
    }
    // uptime: one mark per minute (several servers never count a minute twice)
    if (d.store.available()) {
      await d.store.setIfAbsent("uptime:since", String(now), 400 * 86_400).catch(() => false);
      if (allUp) {
        const minute = Math.floor(now / 60_000);
        const first = await d.store.setIfAbsent(`uptime:min:${String(minute)}`, "1", 2 * 3600).catch(() => false);
        if (first) await d.store.incr(`uptime:day:${dayOf(now)}`, 40 * 86_400).catch(() => 0);
      }
    }
    d.after?.();
  }

  return {
    check,
    venues: () => Object.fromEntries(venueNow),
    start(): void {
      if (timer) return;
      void check();
      timer = setInterval(() => void check().catch(() => undefined), MONITOR_INTERVAL_MS);
      timer.unref();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
export type Monitor = ReturnType<typeof createMonitor>;

/**
 * Trading-plane uptime per day for the last `days` days (today first), from the minute marks. Minutes before
 * tracking began are not counted; minutes the server was down count as down.
 */
export async function uptimeDays(store: Store, now: number, days: number): Promise<{ since: string | null; days: { date: string; upMinutes: number; minutes: number; percent: number | null }[] }> {
  const sinceRaw = await store.get("uptime:since").catch(() => null);
  const since = sinceRaw ? Number(sinceRaw) : null;
  const out = [];
  for (let i = 0; i < days; i++) {
    const dayStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() - i);
    const from = Math.max(dayStart, since ?? Number.POSITIVE_INFINITY);
    const to = Math.min(dayStart + 86_400_000, now);
    const minutes = to > from ? Math.floor((to - from) / 60_000) : 0;
    const up = Number((await store.get(`uptime:day:${dayOf(dayStart)}`).catch(() => null)) ?? 0);
    const upMinutes = Math.min(up, minutes);
    out.push({ date: dayOf(dayStart), upMinutes, minutes, percent: minutes > 0 ? Math.floor((upMinutes / minutes) * 10_000) / 100 : null });
  }
  return { since: since ? new Date(since).toISOString() : null, days: out };
}
