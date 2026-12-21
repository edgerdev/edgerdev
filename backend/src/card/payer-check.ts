/**
 * On-chain payer check for direct USDT payments to izipay (spec §9 screening of deposit sources; SPEC_NOTES N-075).
 *
 * izipay accepts a transfer from any wallet, so the address a user names is not proof of who paid. This module reads
 * the reported transaction on its chain and gives the real sending address (the token holder in the Transfer event)
 * and the signer, after checking that it sent the invoice's exact USDT, on the expected token contract, to izipay's
 * deposit address, and that it is final.
 *
 * Free sources only, no account needed: TronGrid's public HTTP API for TRON (an optional free TronGrid key raises its
 * rate limit) and public JSON-RPC endpoints for BSC, Ethereum and Polygon. Read-only: nothing is ever signed or sent.
 */
import type { FetchLike } from "../lib/fetcher.js";
import { base58check, tronAddressBytes } from "./pay-direct.js";
import type { PayNetwork } from "./izipay-api.js";

/** What the transfer must be: token contract, destination and amount in base units (from the stored invoice). */
export type PayerExpect = { token: string; to: string; amount: bigint; /** the sender the user named (simulated chain only) */ claimedSender?: string };
export type PayerResult =
  /**
   * final, pays the invoice exactly; sender = token holder that paid, signer = account that signed the transaction,
   * others = any other holder that sent this token to the deposit address in the same transaction (screened too)
   */
  | { status: "confirmed"; sender: string; signer: string; others?: string[] }
  /** in a block and pays the invoice exactly, but not final yet (a mempool-only transaction is not_found) */
  | { status: "pending" }
  | { status: "not_found" }
  /** exists but does not pay this invoice (failed, other token, other destination, other amount) */
  | { status: "mismatch"; reason: string }
  /** the chain source did not answer usably */
  | { status: "unavailable" };

export interface PayerCheck {
  check(network: PayNetwork, txHash: string, expect: PayerExpect): Promise<PayerResult>;
}

/** keccak256("Transfer(address,address,uint256)"): the ERC-20 / TRC-20 Transfer event. */
export const TRANSFER_TOPIC = "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Free public endpoints, no key. Test = TRON Nile, BSC testnet, Sepolia, Polygon Amoy. */
export const PAYER_ENDPOINTS = Object.freeze({
  live: { trc20: "https://api.trongrid.io", bsc: "https://bsc-rpc.publicnode.com", eth: "https://ethereum-rpc.publicnode.com", polygon: "https://polygon-bor-rpc.publicnode.com" },
  test: { trc20: "https://nile.trongrid.io", bsc: "https://bsc-testnet-rpc.publicnode.com", eth: "https://ethereum-sepolia-rpc.publicnode.com", polygon: "https://polygon-amoy-bor-rpc.publicnode.com" },
});
/** The chain id each EVM endpoint must answer, so a wrong endpoint can never "confirm" a payment. */
export const PAYER_CHAIN_IDS = Object.freeze({ live: { bsc: 56, eth: 1, polygon: 137 }, test: { bsc: 97, eth: 11155111, polygon: 80002 } });
/** Blocks on top of the transfer's block before it counts as final (TRON: the solidified block, about 19 blocks). */
export const PAYER_CONFIRMATIONS = Object.freeze({ bsc: 15, eth: 12, polygon: 64 });

export type ChainPayerOptions = {
  fetch: FetchLike;
  net: "live" | "test";
  urls?: Partial<Record<PayNetwork, string>>;
  tronApiKey?: string;
  timeoutMs?: number;
};

const MAX_BODY = 2_000_000;
const hex40 = (topic: string) => topic.replace(/^0x/, "").slice(-40).toLowerCase();
const strip = (h: string) => h.replace(/^0x/i, "").toLowerCase();
function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function str(o: Record<string, unknown> | null, k: string): string | null {
  const v = o?.[k];
  return typeof v === "string" ? v : null;
}
function bigFromHex(h: string): bigint | null {
  const s = strip(h);
  if (s.length === 0 || s.length > 64 || !/^[0-9a-f]+$/.test(s)) return null;
  return BigInt(`0x${s}`);
}

type Log = { address: string; topics: string[]; data: string };
function readLogs(v: unknown): Log[] {
  if (!Array.isArray(v)) return [];
  const out: Log[] = [];
  for (const raw of v) {
    const o = asObj(raw);
    if (!o || o.removed === true) continue;
    const topics = Array.isArray(o.topics) ? o.topics.filter((t): t is string => typeof t === "string") : [];
    const address = str(o, "address");
    const data = str(o, "data");
    if (address && data !== null) out.push({ address, topics, data });
  }
  return out;
}

/**
 * Finds the Transfer of `amount` from token `token20` to `to20` (all 20-byte lowercase hex) in the logs.
 * Gives the token holder that paid (20-byte hex) or the reason it does not pay the invoice.
 */
export function matchTransfer(logs: Log[], token20: string, to20: string, amount: bigint): { from20: string; others20: string[] } | { reason: string } {
  let match: string | null = null;
  const senders = new Set<string>();
  for (const l of logs) {
    if (hex40(l.address) !== token20 || strip(l.topics[0] ?? "") !== TRANSFER_TOPIC || l.topics.length < 3) continue;
    if (hex40(l.topics[2] ?? "") !== to20) continue;
    const from = hex40(l.topics[1] ?? "");
    senders.add(from);
    if (match === null && bigFromHex(l.data) === amount) match = from;
  }
  if (match === null) return { reason: senders.size ? "the amount is not the invoice amount" : "no USDT transfer to the invoice's deposit address" };
  senders.delete(match);
  return { from20: match, others20: [...senders] };
}

/** TRON hex address (41 + 20 bytes, or the 20-byte body) to base58check. */
export function tronBase58(hex: string): string {
  const body = strip(hex).slice(-40);
  return base58check(Buffer.from(`41${body}`, "hex"));
}

export class ChainPayerCheck implements PayerCheck {
  private readonly verifiedChain = new Set<PayNetwork>();
  constructor(private readonly o: ChainPayerOptions) {}

  private url(network: PayNetwork): string {
    return this.o.urls?.[network] ?? PAYER_ENDPOINTS[this.o.net][network];
  }

  private async post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<unknown> {
    const res = await this.o.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new Error(`answered ${String(res.status)}`);
    const text = await res.text();
    if (text.length > MAX_BODY) throw new Error("answer too large");
    return JSON.parse(text) as unknown;
  }

  async check(network: PayNetwork, txHash: string, expect: PayerExpect): Promise<PayerResult> {
    try {
      return network === "trc20" ? await this.tron(txHash, expect) : await this.evm(network, txHash, expect);
    } catch {
      return { status: "unavailable" };
    }
  }

  // ---- TRON (TronGrid public HTTP API) -------------------------------------------------------------------------
  private async tron(txHash: string, e: PayerExpect): Promise<PayerResult> {
    const token = tronAddressBytes(e.token);
    const to = tronAddressBytes(e.to);
    if (!token || !to) return { status: "mismatch", reason: "the invoice address or token is not a TRON address" };
    const base = this.url("trc20");
    const headers: Record<string, string> = this.o.tronApiKey ? { "TRON-PRO-API-KEY": this.o.tronApiKey } : {};
    const value = strip(txHash);
    // the solidity node only answers for transactions in a solidified (final) block; the full node also for a
    // transaction in a newer block. Either way its contents are checked before it counts, so nobody can claim
    // another payment's transaction while it is not final yet.
    const solid = asObj(await this.post(`${base}/walletsolidity/gettransactioninfobyid`, { value }, headers));
    const info = str(solid, "id") ? solid : asObj(await this.post(`${base}/wallet/gettransactioninfobyid`, { value }, headers));
    if (!str(info, "id")) return { status: "not_found" };
    const receipt = asObj(info?.receipt);
    if (str(receipt, "result") !== "SUCCESS") return { status: "mismatch", reason: "the transaction failed on chain" };
    const m = matchTransfer(readLogs(info?.log), token.toString("hex"), to.toString("hex"), e.amount);
    if ("reason" in m) return { status: "mismatch", reason: m.reason };
    if (!str(solid, "id")) return { status: "pending" };
    const txn = asObj(await this.post(`${base}/walletsolidity/gettransactionbyid`, { value }, headers));
    const raw = asObj(txn?.raw_data);
    const contract = Array.isArray(raw?.contract) ? asObj(raw.contract[0]) : null;
    const owner = str(asObj(asObj(contract?.parameter)?.value), "owner_address");
    if (!owner || !/^41[0-9a-fA-F]{40}$/.test(owner)) return { status: "unavailable" };
    return { status: "confirmed", sender: tronBase58(m.from20), signer: tronBase58(owner), others: m.others20.map(tronBase58) };
  }

  // ---- EVM (public JSON-RPC) -----------------------------------------------------------------------------------
  private async rpc(network: PayNetwork, method: string, params: unknown[]): Promise<unknown> {
    const r = asObj(await this.post(this.url(network), { jsonrpc: "2.0", id: 1, method, params }));
    if (!r || r.error !== undefined || !("result" in r)) throw new Error(`${method} failed`);
    return r.result;
  }

  private async evm(network: Exclude<PayNetwork, "trc20">, txHash: string, e: PayerExpect): Promise<PayerResult> {
    if (!/^0x[0-9a-fA-F]{40}$/.test(e.token) || !/^0x[0-9a-fA-F]{40}$/.test(e.to)) return { status: "mismatch", reason: "the invoice address or token is not an EVM address" };
    if (!this.verifiedChain.has(network)) {
      const id = await this.rpc(network, "eth_chainId", []);
      if (typeof id !== "string" || Number(BigInt(id)) !== PAYER_CHAIN_IDS[this.o.net][network]) return { status: "unavailable" };
      this.verifiedChain.add(network);
    }
    // a mempool-only transaction has no receipt: its result is unknown, so it is not visible yet (never "pending",
    // which would let someone claim another payment's transaction before it is mined)
    const receipt = asObj(await this.rpc(network, "eth_getTransactionReceipt", [txHash]));
    if (!receipt) return { status: "not_found" };
    if (str(receipt, "status") !== "0x1") return { status: "mismatch", reason: "the transaction failed on chain" };
    const m = matchTransfer(readLogs(receipt.logs), strip(e.token), strip(e.to), e.amount);
    if ("reason" in m) return { status: "mismatch", reason: m.reason };
    const block = bigFromHex(str(receipt, "blockNumber") ?? "");
    const head = await this.rpc(network, "eth_blockNumber", []);
    const headN = typeof head === "string" ? bigFromHex(head) : null;
    const signer = str(receipt, "from");
    if (block === null || headN === null || !signer || !/^0x[0-9a-fA-F]{40}$/.test(signer)) return { status: "unavailable" };
    if (headN - block + 1n < BigInt(PAYER_CONFIRMATIONS[network])) return { status: "pending" };
    return { status: "confirmed", sender: `0x${m.from20}`, signer: signer.toLowerCase(), others: m.others20.map((x) => `0x${x}`) };
  }
}

/**
 * Test modes (mock and izipay's sandbox, where no real chain payment exists): a stand-in chain. A reported hash pays
 * the invoice from the sender the user named, unless a test placed a different transfer, a pending one or a failure.
 */
export class SimulatedChain implements PayerCheck {
  private readonly placed = new Map<string, PayerResult | { from: string; signer?: string; to?: string; amount?: bigint; token?: string }>();

  /** Places a transfer (or a fixed answer) for a hash. */
  place(txHash: string, t: PayerResult | { from: string; signer?: string; to?: string; amount?: bigint; token?: string }): void {
    this.placed.set(txHash.toLowerCase(), t);
  }

  check(_network: PayNetwork, txHash: string, e: PayerExpect): Promise<PayerResult> {
    const p = this.placed.get(txHash.toLowerCase());
    if (p && "status" in p) return Promise.resolve(p);
    if (p) {
      if (p.token !== undefined && p.token.toLowerCase() !== e.token.toLowerCase()) return Promise.resolve({ status: "mismatch", reason: "no USDT transfer to the invoice's deposit address" });
      if (p.to !== undefined && p.to.toLowerCase() !== e.to.toLowerCase()) return Promise.resolve({ status: "mismatch", reason: "no USDT transfer to the invoice's deposit address" });
      if (p.amount !== undefined && p.amount !== e.amount) return Promise.resolve({ status: "mismatch", reason: "the amount is not the invoice amount" });
      return Promise.resolve({ status: "confirmed", sender: p.from, signer: p.signer ?? p.from });
    }
    const named = e.claimedSender ?? "";
    return Promise.resolve({ status: "confirmed", sender: named, signer: named });
  }
}
