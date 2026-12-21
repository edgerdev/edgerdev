/**
 * Payer check on real test chains (Build 6, SPEC_NOTES N-075). Read-only: no key, no account, no wallet, nothing sent.
 *
 *   npm run payer-check:testnet
 *
 * For TRON Nile, TRON Shasta, BSC testnet, Ethereum Sepolia and Polygon Amoy it finds a recent, final token transfer
 * on that chain (TRON: the test USDT contract; EVM: any token), then runs the same on-chain payer check the server
 * uses for a direct USDT payment, expecting:
 *   - the real transfer: confirmed, with the sender the chain shows;
 *   - the same transfer with the amount one unit off: refused (amount);
 *   - the same transfer to another address: refused (destination);
 *   - a made-up transaction hash: not found.
 * Prints one PASS or FAIL line per check and a total. Uses free public endpoints only.
 */
import { ChainPayerCheck, PAYER_CONFIRMATIONS, PAYER_ENDPOINTS, TRANSFER_TOPIC, tronBase58, type PayerExpect, type PayerResult } from "../src/card/payer-check.js";
import type { PayNetwork } from "../src/card/izipay-api.js";

const out = (line: string) => process.stdout.write(`${line}\n`);
let passed = 0;
let total = 0;
function report(name: string, ok: boolean, detail: string): void {
  total++;
  if (ok) passed++;
  out(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`);
}
const show = (r: PayerResult) => (r.status === "mismatch" ? `mismatch (${r.reason})` : r.status);

async function getJson(url: string, body?: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`answered ${String(res.status)}`);
  return res.json();
}

type Found = { hash: string; expect: PayerExpect; sender: string };
const OTHER_TRON = "TLsV52sRDL79HXGGm9yzwKibb6BeruhUzy";
const OTHER_EVM = "0x000000000000000000000000000000000000dEaD";

async function findTron(base: string, usdt: string): Promise<Found> {
  const r = (await getJson(`${base}/v1/contracts/${usdt}/events?event_name=Transfer&limit=20&only_confirmed=true`)) as { data?: { transaction_id?: string; result?: { from?: string; to?: string; value?: string } }[] };
  for (const ev of r.data ?? []) {
    const from = ev.result?.from;
    const to = ev.result?.to;
    const value = ev.result?.value;
    if (!ev.transaction_id || !from || !to || !value || !/^\d+$/.test(value) || value === "0") continue;
    return { hash: ev.transaction_id, expect: { token: usdt, to: tronBase58(to), amount: BigInt(value) }, sender: tronBase58(from) };
  }
  throw new Error("no recent confirmed USDT transfer found");
}

async function rpc(url: string, method: string, params: unknown[]): Promise<unknown> {
  const r = (await getJson(url, { jsonrpc: "2.0", id: 1, method, params })) as { result?: unknown; error?: unknown };
  if (r.error !== undefined) throw new Error(`${method} failed`);
  return r.result;
}

async function findEvm(url: string, confirmations: number): Promise<Found> {
  const head = Number(BigInt((await rpc(url, "eth_blockNumber", [])) as string));
  for (let n = head - confirmations - 100; n > head - confirmations - 160; n--) {
    const block = `0x${n.toString(16)}`;
    const logs = (await rpc(url, "eth_getLogs", [{ fromBlock: block, toBlock: block, topics: [`0x${TRANSFER_TOPIC}`] }])) as { address: string; topics: string[]; data: string; transactionHash: string }[];
    for (const l of logs) {
      if (l.topics.length !== 3 || !/^0x[0-9a-fA-F]{64}$/.test(l.data)) continue;
      const amount = BigInt(l.data);
      // a mint (from the zero address) has no real payer to compare
      if (amount === 0n || /^0x0{64}$/.test(l.topics[1] ?? "")) continue;
      // the server takes the first matching transfer in a transaction: skip transactions with two of the same
      const receipt = (await rpc(url, "eth_getTransactionReceipt", [l.transactionHash])) as { logs: { address: string; topics: string[]; data: string }[] };
      const same = receipt.logs.filter((x) => x.address.toLowerCase() === l.address.toLowerCase() && x.topics[0] === l.topics[0] && x.topics[2] === l.topics[2] && x.data === l.data);
      if (same.length !== 1) continue;
      const to = `0x${(l.topics[2] ?? "").slice(-40)}`;
      return { hash: l.transactionHash, expect: { token: l.address, to, amount }, sender: `0x${(l.topics[1] ?? "").slice(-40).toLowerCase()}` };
    }
  }
  throw new Error("no final token transfer found in the blocks looked at");
}

const targets: { name: string; network: PayNetwork; url: string; find: () => Promise<Found> }[] = [
  { name: "TRON Nile", network: "trc20", url: PAYER_ENDPOINTS.test.trc20, find: () => findTron(PAYER_ENDPOINTS.test.trc20, "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf") },
  { name: "TRON Shasta", network: "trc20", url: "https://api.shasta.trongrid.io", find: () => findTron("https://api.shasta.trongrid.io", "TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs") },
  { name: "BSC testnet", network: "bsc", url: PAYER_ENDPOINTS.test.bsc, find: () => findEvm(PAYER_ENDPOINTS.test.bsc, PAYER_CONFIRMATIONS.bsc) },
  { name: "Ethereum Sepolia", network: "eth", url: PAYER_ENDPOINTS.test.eth, find: () => findEvm(PAYER_ENDPOINTS.test.eth, PAYER_CONFIRMATIONS.eth) },
  { name: "Polygon Amoy", network: "polygon", url: PAYER_ENDPOINTS.test.polygon, find: () => findEvm(PAYER_ENDPOINTS.test.polygon, PAYER_CONFIRMATIONS.polygon) },
];

for (const t of targets) {
  const checker = new ChainPayerCheck({ fetch, net: "test", urls: { [t.network]: t.url } });
  let found: Found;
  try {
    found = await t.find();
  } catch (e) {
    report(`${t.name} find a transfer`, false, (e as Error).message);
    continue;
  }
  const real = await checker.check(t.network, found.hash, found.expect);
  report(`${t.name} real transfer`, real.status === "confirmed" && real.sender.toLowerCase() === found.sender.toLowerCase(), real.status === "confirmed" ? `confirmed, sender matches the chain (${real.sender.slice(0, 8)}...)` : show(real));
  const wrongAmount = await checker.check(t.network, found.hash, { ...found.expect, amount: found.expect.amount + 1n });
  report(`${t.name} wrong amount`, wrongAmount.status === "mismatch", show(wrongAmount));
  const wrongTo = await checker.check(t.network, found.hash, { ...found.expect, to: t.network === "trc20" ? OTHER_TRON : OTHER_EVM });
  report(`${t.name} wrong destination`, wrongTo.status === "mismatch", show(wrongTo));
  const made = await checker.check(t.network, t.network === "trc20" ? "ab".repeat(32) : `0x${"ab".repeat(32)}`, found.expect);
  report(`${t.name} made-up hash`, made.status === "not_found", show(made));
}

out(`${String(passed)} of ${String(total)} checks passed.`);
process.exit(passed === total ? 0 : 1);
