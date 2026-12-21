/**
 * Live smoke test against free, read-only endpoints through a running backend. No orders, no keys, no mainnet
 * writes. Usage: npx tsx scripts/live-smoke.ts [baseUrl]  (default http://127.0.0.1:3011). Prints JSON results.
 */
import { Wallet } from "ethers";
import WebSocket from "ws";
import { NEWS_SOURCES } from "../src/news-sources.js";

const base = process.argv[2] ?? "http://127.0.0.1:3011";
type Result = { name: string; ok: boolean; status?: number; ms: number; detail: string };
const results: Result[] = [];

async function check(name: string, run: () => Promise<{ ok: boolean; status?: number; detail: string }>): Promise<void> {
  const t = Date.now();
  try {
    const r = await run();
    results.push({ name, ms: Date.now() - t, ...r });
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t, detail: (e as Error).message });
  }
}

async function get(path: string, init?: RequestInit): Promise<{ status: number; text: string }> {
  const r = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
  return { status: r.status, text: await r.text() };
}

function ws(path: string, send: unknown[], want: (m: Record<string, unknown>) => boolean, ms = 20_000): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    const s = new WebSocket(`${base.replace(/^http/, "ws")}${path}`);
    const timer = setTimeout(() => {
      s.terminate();
      resolve({ ok: false, detail: `no data within ${String(ms / 1000)} s` });
    }, ms);
    s.on("open", () => {
      for (const m of send) s.send(JSON.stringify(m));
    });
    s.on("message", (d: Buffer) => {
      const m = JSON.parse(d.toString()) as Record<string, unknown>;
      if (want(m)) {
        clearTimeout(timer);
        s.close();
        resolve({ ok: true, detail: `first data: ${JSON.stringify(m).slice(0, 80)}` });
      }
    });
    s.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, detail: e.message });
    });
  });
}

const json = (t: string) => JSON.parse(t) as unknown;

await check("health", async () => {
  const r = await get("/health");
  return { ok: r.status === 200, status: r.status, detail: r.text };
});
await check("hl-testnet info meta", async () => {
  const r = await get("/api/hl-testnet/info", { method: "POST", headers: { "content-type": "application/json" }, body: '{"type":"meta"}' });
  const n = (json(r.text) as { universe?: unknown[] }).universe?.length ?? 0;
  return { ok: r.status === 200 && n > 0, status: r.status, detail: `${String(n)} assets` };
});
await check("hl-testnet info allMids", async () => {
  const r = await get("/api/hl-testnet/info", { method: "POST", headers: { "content-type": "application/json" }, body: '{"type":"allMids"}' });
  return { ok: r.status === 200, status: r.status, detail: `${String(Object.keys(json(r.text) as object).length)} mids` };
});
await check("aster-testnet ticker", async () => {
  const r = await get("/api/aster-fapi/fapi/v3/ticker/price?symbol=BTCUSDT");
  return { ok: r.status === 200, status: r.status, detail: r.text.slice(0, 100) };
});
await check("binance ticker", async () => {
  const r = await get("/api/binance/api/v3/ticker/price?symbol=BTCUSDT");
  return { ok: r.status === 200, status: r.status, detail: r.text.slice(0, 100) };
});
await check("coingecko ping", async () => {
  const r = await get("/api/coingecko/api/v3/ping");
  return { ok: r.status === 200, status: r.status, detail: r.text.slice(0, 100) };
});
await check("fear & greed", async () => {
  const r = await get("/api/feargreed/fng/");
  return { ok: r.status === 200, status: r.status, detail: r.text.slice(0, 100) };
});
for (const s of NEWS_SOURCES) {
  await check(`feed ${s.code} (${s.name})`, async () => {
    const r = await get(`/api/${s.code}`);
    const items = (r.text.match(/<item[\s>]|<entry[\s>]/g) ?? []).length;
    return { ok: r.status === 200 && items > 0, status: r.status, detail: `${String(items)} items` };
  });
}
await check("news aggregate", async () => {
  const r = await get("/api/news");
  const b = json(r.text) as { items: unknown[]; failed: string[] };
  return { ok: r.status === 200 && b.failed.length === 0, status: r.status, detail: `${String(b.items.length)} items, failed: [${b.failed.join(",")}]` };
});
await check("sign-in (random throwaway wallet)", async () => {
  const w = Wallet.createRandom();
  const n = await get("/api/auth/nonce");
  const { nonce, domain, uri, chainId } = json(n.text) as { nonce: string; domain: string; uri: string; chainId?: number };
  const message = `${domain} wants you to sign in with your Ethereum account:\n${w.address}\n\n\nURI: ${uri}\nVersion: 1\nChain ID: ${String(chainId ?? 1)}\nNonce: ${nonce}\nIssued At: ${new Date().toISOString()}`;
  const v = await get("/api/auth/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, signature: await w.signMessage(message) }) });
  const token = (json(v.text) as { token?: string }).token ?? "";
  const s = await get("/api/auth/session", { headers: { authorization: `Bearer ${token}` } });
  const c = await get("/api/auth/canary/reveal", { method: "POST", headers: { authorization: `Bearer ${token}` } });
  return { ok: v.status === 200 && s.status === 200 && c.status === 401, status: v.status, detail: `verify ${String(v.status)}, session ${String(s.status)}, canary without fresh-auth ${String(c.status)}` };
});
await check("ws /ws HL allMids", () => ws("/ws", [{ method: "subscribe", subscription: { type: "allMids" } }], (m) => m.channel === "allMids"));
await check("ws /aster-stream markPrice", () => ws("/aster-stream?streams=btcusdt@markPrice", [], (m) => typeof m.stream === "string"));

process.stdout.write(`${JSON.stringify({ base, at: new Date().toISOString(), passed: results.filter((r) => r.ok).length, total: results.length, results }, null, 2)}\n`);
