/**
 * Relay client (spec §4.2 relay-client, §7 reload flow), now used only to convert (SPEC_NOTES N-066): izipay takes
 * USDT on TRC-20, BSC, Ethereum or Polygon straight to its deposit address. A user who already holds USDT on the
 * invoice's network pays directly (pay-direct.ts, no Relay). Relay is asked only when the user pays with another
 * token or from another chain (for example USDC on Arbitrum): it delivers the invoice's exact USDT amount to the
 * invoice's deposit address on the invoice's network.
 *
 * In stub mode (RELAY_MODE=stub) nothing leaves the server and no money moves: the stub quotes, "sees" reported
 * transactions and delivers to the recipient after the deposit, which pays the mock provider. Live mode is built at
 * M8 (Relay testnet: SPEC_NOTES N-040). Every step target must be on RELAY_ALLOWED_TARGETS, or the quote is refused.
 */
import { randomBytes } from "node:crypto";
import type { RelayStep } from "./db.js";
import { TRON_CHAIN_ID } from "./izipay-api.js";

export { TRON_CHAIN_ID };

/** Allowed origin chains and the currencies each may send (N-019; USDT on TRON is the default origin, spec §7). */
export const RELAY_ORIGINS: Readonly<Record<number, readonly ("USDT" | "USDC")[]>> = Object.freeze({
  [TRON_CHAIN_ID]: ["USDT"],
  1: ["USDT", "USDC"],
  42161: ["USDT", "USDC"],
  8453: ["USDC"],
  10: ["USDT", "USDC"],
  137: ["USDT", "USDC"],
  56: ["USDT", "USDC"],
});

/** A conversion into the invoice's USDT: exactly `payAmount` USDT must arrive at `recipient` on `recipientChainId`. */
export type QuoteInput = { originChainId: number; currency: "USDT" | "USDC"; sender: string; recipient: string; recipientChainId: number; recipientCurrency: "USDT"; payAmount: string; amountUsdCents: number };
export type Quote = { providerOrderId: string; steps: RelayStep[]; expiresAt: number };
export type OrderState = "pending" | "delivered" | "failed";

export interface RelayClient {
  readonly mode: "stub" | "live";
  quote(q: QuoteInput): Promise<Quote>;
  /** True once a reported transaction can be seen on its chain. */
  isTxVisible(chainId: number, txHash: string, providerOrderId: string, step: "approve" | "deposit"): Promise<boolean>;
  orderState(providerOrderId: string): Promise<OrderState>;
  /** Sends a blocked order's money back to the sender (spec §9: a screening hit refunds at the deadline). */
  refund(providerOrderId: string): Promise<void>;
}

/** True for an address that matches the chain's format (TRON base58 or EVM hex). */
export function validSender(chainId: number, address: string): boolean {
  return chainId === TRON_CHAIN_ID ? /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address) : /^0x[0-9a-fA-F]{40}$/.test(address);
}

/** True for a transaction hash in the chain's format. */
export function validTxHash(chainId: number, hash: string): boolean {
  return chainId === TRON_CHAIN_ID ? /^(0x)?[0-9a-fA-F]{64}$/.test(hash) : /^0x[0-9a-fA-F]{64}$/.test(hash);
}

/** Compares a step target with the allowlist: EVM addresses case-insensitively, TRON (base58) exactly. */
export function targetAllowed(allow: readonly string[], to: string): boolean {
  const norm = (a: string) => (a.startsWith("0x") ? a.toLowerCase() : a);
  return allow.some((a) => norm(a) === norm(to));
}

/**
 * Stub contract addresses (clearly not real); dev and tests put these on RELAY_ALLOWED_TARGETS. Direct payments in
 * test modes use the token addresses, so a test invoice can never be paid with a real token.
 */
export const STUB_TARGETS = Object.freeze({
  evmToken: "0x5745b00000000000000000000000000000000001",
  evmReceiver: "0x5745b00000000000000000000000000000000002",
  tronToken: "TStubTokenxxxxxxxxxxxxxxxxxxxxxxxx",
  tronReceiver: "TStubReceiverxxxxxxxxxxxxxxxxxxxxx",
});

type StubOrder = { input: Quote & QuoteInput; depositAt: number | null; state: OrderState; delivered: boolean };

export type StubOptions = { now: () => number; onDelivered: (recipient: string, amountUsdCents: number) => void; quoteTtlMs?: number; deliverAfterMs?: number };

/** The stub Relay. Tests use `hide`, `fail` and `stall` to drive the unhappy paths. */
export class StubRelay implements RelayClient {
  readonly mode = "stub" as const;
  private readonly orders = new Map<string, StubOrder>();
  private readonly hidden = new Set<string>();
  private readonly stalled = new Set<string>();
  private down = false;

  constructor(private readonly o: StubOptions) {}

  quote(q: QuoteInput): Promise<Quote> {
    if (this.down) return Promise.reject(new Error("relay stub is down"));
    const tron = q.originChainId === TRON_CHAIN_ID;
    const steps: RelayStep[] = [
      { id: "approve", chainId: q.originChainId, to: tron ? STUB_TARGETS.tronToken : STUB_TARGETS.evmToken, data: "0x", value: "0" },
      { id: "deposit", chainId: q.originChainId, to: tron ? STUB_TARGETS.tronReceiver : STUB_TARGETS.evmReceiver, data: "0x", value: "0" },
    ];
    const quote: Quote = { providerOrderId: `stub_${randomBytes(8).toString("hex")}`, steps, expiresAt: this.o.now() + (this.o.quoteTtlMs ?? 15 * 60_000) };
    this.orders.set(quote.providerOrderId, { input: { ...quote, ...q }, depositAt: null, state: "pending", delivered: false });
    return Promise.resolve(quote);
  }

  isTxVisible(_chainId: number, txHash: string, providerOrderId: string, step: "approve" | "deposit"): Promise<boolean> {
    if (this.down) return Promise.reject(new Error("relay stub is down"));
    if (this.hidden.has(txHash.toLowerCase())) return Promise.resolve(false);
    const o = this.orders.get(providerOrderId);
    if (o && step === "deposit" && o.depositAt === null) o.depositAt = this.o.now();
    return Promise.resolve(o !== undefined);
  }

  orderState(providerOrderId: string): Promise<OrderState> {
    if (this.down) return Promise.reject(new Error("relay stub is down"));
    const o = this.orders.get(providerOrderId);
    if (!o) return Promise.resolve("failed");
    if (o.state === "pending" && o.depositAt !== null && !this.stalled.has(providerOrderId) && this.o.now() - o.depositAt >= (this.o.deliverAfterMs ?? 0)) {
      o.state = "delivered";
    }
    if (o.state === "delivered" && !o.delivered) {
      o.delivered = true;
      this.o.onDelivered(o.input.recipient, o.input.amountUsdCents);
    }
    return Promise.resolve(o.state);
  }

  /** Refunds a blocked order to its sender. The stub records it; tests read `refunded`. */
  readonly refunded = new Set<string>();
  refund(providerOrderId: string): Promise<void> {
    if (this.down) return Promise.reject(new Error("relay stub is down"));
    if (!this.orders.has(providerOrderId)) return Promise.reject(new Error("unknown relay order"));
    const o = this.orders.get(providerOrderId);
    if (o) o.state = "failed";
    this.refunded.add(providerOrderId);
    return Promise.resolve();
  }
  /** A transaction that never shows up on chain. */
  hide(txHash: string): void {
    this.hidden.add(txHash.toLowerCase());
  }
  /** Relay fails the order. */
  fail(providerOrderId: string): void {
    const o = this.orders.get(providerOrderId);
    if (o) o.state = "failed";
  }
  /** The deposit never arrives (expiry path). */
  stall(providerOrderId: string): void {
    this.stalled.add(providerOrderId);
  }
  kill(): void {
    this.down = true;
  }
  revive(): void {
    this.down = false;
  }
}

/** Live Relay is built at M8; until then quotes are refused. */
export class LiveRelayNotBuilt implements RelayClient {
  readonly mode = "live" as const;
  quote(): Promise<Quote> {
    return Promise.reject(new Error("live Relay is built at M8 (spec §11)"));
  }
  isTxVisible(): Promise<boolean> {
    return Promise.reject(new Error("live Relay is built at M8 (spec §11)"));
  }
  orderState(): Promise<OrderState> {
    return Promise.reject(new Error("live Relay is built at M8 (spec §11)"));
  }
  refund(): Promise<void> {
    return Promise.reject(new Error("live Relay is built at M8 (spec §11)"));
  }
}
