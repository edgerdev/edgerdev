/**
 * Public status page (spec §4.2 `status`, §9, §10 launch gate): GET /status (plain HTML) and GET /status.json.
 * It shows trading-plane uptime, the card program's BIN status (which provider new cards go to), and the
 * operator float balance only when a float is used (spec §3). Plain facts, no claims.
 */
import type { FastifyInstance } from "fastify";
import type { Config } from "../config.js";
import type { FetchLike } from "../lib/fetcher.js";
import type { Store } from "../lib/store.js";
import { uptimeDays } from "../alerts/monitor.js";
import type { CardService } from "../card/service.js";
import { GEOIP_ATTRIBUTION } from "../card/geoip.js";
import { NETWORKS } from "../card/izipay-api.js";

export type StatusDeps = {
  config: Config;
  store: Store;
  fetch: FetchLike;
  now: () => number;
  venues: () => Record<string, boolean>;
  cards: () => CardService | null;
};

type Float = { address: string; balance: string | null; asset: string; note: string | null };

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/**
 * USDT balance of the float address by read-only eth_calls (settlement is USDT straight to izipay, SPEC_NOTES N-066):
 * the RPC's chain id picks the USDT contract (BSC, Ethereum or Polygon); balanceOf and decimals give the amount.
 */
async function floatBalance(d: StatusDeps): Promise<Float | null> {
  const c = d.config;
  if (!c.operatorFloatAddress) return null;
  const base: Float = { address: short(c.operatorFloatAddress), balance: null, asset: "USDT", note: null };
  if (!c.settlementRpcUrl || !/^0x[0-9a-fA-F]{40}$/.test(c.operatorFloatAddress)) return { ...base, note: "balance not readable: settlement chain not set" };
  const rpc = async (method: string, params: unknown[]): Promise<string> => {
    const res = await d.fetch(c.settlementRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(8_000),
    });
    const body = (await res.json()) as { result?: string };
    if (!body.result || !/^0x[0-9a-fA-F]*$/.test(body.result)) throw new Error("bad answer");
    return body.result === "0x" ? "0x0" : body.result;
  };
  try {
    const chainId = Number(BigInt(await rpc("eth_chainId", [])));
    const net = Object.values(NETWORKS).find((n) => n.chainId === chainId);
    if (!net || !net.usdt.startsWith("0x")) return { ...base, note: "balance not readable: the settlement RPC is not on BSC, Ethereum or Polygon" };
    const call = async (data: string) => BigInt(await rpc("eth_call", [{ to: net.usdt, data }, "latest"]));
    const bal = await call(`0x70a08231${c.operatorFloatAddress.slice(2).toLowerCase().padStart(64, "0")}`);
    const dec = Number(await call("0x313ce567"));
    const s = bal.toString().padStart(dec + 1, "0");
    return { ...base, balance: `${s.slice(0, s.length - dec)}.${s.slice(s.length - dec, s.length - dec + 2) || "00"}` };
  } catch {
    return { ...base, note: "balance not readable right now" };
  }
}

export async function statusBody(d: StatusDeps) {
  const up = await uptimeDays(d.store, d.now(), 30);
  const last7 = up.days.slice(0, 7);
  const sum = (xs: typeof up.days) => {
    const m = xs.reduce((a, x) => a + x.minutes, 0);
    const u = xs.reduce((a, x) => a + x.upMinutes, 0);
    return m > 0 ? Math.floor((u / m) * 10_000) / 100 : null;
  };
  const svc = d.cards();
  let card: Record<string, unknown> = { enabled: false, binStatus: "card program not enabled on this server" };
  if (svc) {
    const p = await svc.programState().catch(() => null);
    const test = d.config.izipayMode !== "live";
    const active = p?.active ?? "a";
    card = {
      enabled: true,
      mode: test ? "test mode: no real cards" : "live",
      binStatus: active === "a" ? "normal: new cards go to the main card provider" : "switched: new cards go to the backup card provider",
      newCards: active === "b" && !p?.providerB ? "paused until the backup provider is ready" : "open",
      reloads: "work the same way for every card",
      // when the switch last moved (null while it has never moved)
      changedAt: p && p.reason !== "initial" ? p.changedAt.toISOString() : null,
    };
  }
  const float = await floatBalance(d);
  return {
    generatedAt: new Date(d.now()).toISOString(),
    // the test/live switch (SPEC_NOTES N-059): the post-deploy check reads it
    network: d.config.networkMode === "live" ? "live" : "test mode: testnets, no real money",
    tradingPlane: {
      serverRunningForSec: Math.floor(process.uptime()),
      venuesNow: d.venues(),
      uptimePercent: { last7Days: sum(last7), last30Days: sum(up.days) },
      countedSince: up.since,
      days: last7,
      howCounted: "A minute counts as up when the backend ran its check and both venues answered. Minutes the backend was down count as down.",
    },
    card,
    ...(float ? { operatorFloat: float } : {}),
    sources: { ipCountry: GEOIP_ATTRIBUTION },
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);

function html(b: Awaited<ReturnType<typeof statusBody>>): string {
  const pct = (v: number | null) => (v === null ? "no data yet" : `${v.toFixed(2)}%`);
  const venues = Object.entries(b.tradingPlane.venuesNow)
    .map(([k, v]) => `<li>${esc(k)}: ${v ? "answering" : "not answering"}</li>`)
    .join("");
  const days = b.tradingPlane.days.map((x) => `<tr><td>${esc(x.date)}</td><td>${esc(pct(x.percent))}</td></tr>`).join("");
  const card = Object.entries(b.card)
    .filter(([k]) => k !== "enabled")
    .map(([k, v]) => `<li>${esc(k)}: ${esc(typeof v === "string" ? v : "never")}</li>`)
    .join("");
  const fl = b.operatorFloat ? `<h2>Operator float</h2><p>${esc(b.operatorFloat.address)}: ${esc(b.operatorFloat.balance ?? b.operatorFloat.note ?? "")} ${esc(b.operatorFloat.asset)}</p>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>EDGER ONE status</title></head><body>
<h1>EDGER ONE status</h1><p>Updated ${esc(b.generatedAt)}</p><p>Network: ${esc(b.network)}</p>
<h2>Trading plane</h2><p>Last 7 days: ${esc(pct(b.tradingPlane.uptimePercent.last7Days))}. Last 30 days: ${esc(pct(b.tradingPlane.uptimePercent.last30Days))}.</p>
<ul>${venues || "<li>venues: not checked yet</li>"}</ul>
<table><tr><th>Day (UTC)</th><th>Up</th></tr>${days}</table><p>${esc(b.tradingPlane.howCounted)}</p>
<h2>Card program</h2><ul>${card}</ul>${fl}
<p><a href="${esc(b.sources.ipCountry.url)}">${esc(b.sources.ipCountry.text)}</a></p>
</body></html>`;
}

/** The page is built at most once every 30 s, so a public page cannot be used to load Redis, Postgres or the RPC. */
export const STATUS_CACHE_MS = 30_000;

export function statusRoutes(d: StatusDeps) {
  let cached: { at: number; body: Promise<Awaited<ReturnType<typeof statusBody>>> } | null = null;
  const body = () => {
    if (!cached || d.now() - cached.at >= STATUS_CACHE_MS) {
      const fresh = statusBody(d);
      cached = { at: d.now(), body: fresh };
      fresh.catch(() => {
        cached = null;
      });
    }
    return cached.body;
  };
  return (app: FastifyInstance): Promise<void> => {
    app.get("/status.json", async (_req, reply) => reply.header("cache-control", "public, max-age=30").send(await body()));
    app.get("/status", async (_req, reply) => reply.header("cache-control", "public, max-age=30").type("text/html; charset=utf-8").send(html(await body())));
    return Promise.resolve();
  };
}
