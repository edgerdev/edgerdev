/**
 * Request signing for Aster's v3 API (spec §4.1 aster-auth; SPEC_NOTES N-021).
 * Aster v3 signs with an API wallet ("signer", the per-user agent key): the request parameters plus `user`,
 * `signer` and `nonce` are URL-encoded into one string, that string is signed as EIP-712 typed data
 * (domain "AsterSignTransaction", primary type Message { msg: string }), and `signature` is appended.
 * Source: https://github.com/asterdex/api-docs (V3 futures API, "Signature").
 */
import { getAddress, type BaseWallet, type TypedDataField } from "ethers";
import type { AsterNetwork } from "../config.js";

/** EIP-712 chain ids Aster documents for request signing: 1666 production, 714 testnet. */
export const ASTER_SIGN_CHAIN_ID: Record<AsterNetwork, number> = { mainnet: 1666, testnet: 714 };

/** EIP-712 types of an Aster V3 request: one string field `msg`. */
export const ASTER_TYPES: Record<string, TypedDataField[]> = { Message: [{ name: "msg", type: "string" }] };

/** The EIP-712 domain Aster checks request signatures against. */
export function asterDomain(network: AsterNetwork) {
  return { name: "AsterSignTransaction", version: "1", chainId: ASTER_SIGN_CHAIN_ID[network], verifyingContract: "0x0000000000000000000000000000000000000000" };
}

let lastNonce = 0;
/** Microsecond nonce, strictly increasing within this process (Aster keeps recent nonces per signer). */
export function nextNonce(nowMs: number = Date.now()): string {
  const n = Math.max(nowMs * 1000, lastNonce + 1);
  lastNonce = n;
  return String(n);
}

export type SignInput = {
  /** Business parameters, already strings. `user`, `signer`, `nonce` and `signature` are refused here. */
  params: Record<string, string>;
  /** The trader's main wallet address. */
  user: string;
  /** The agent key that signs. */
  signer: BaseWallet;
  network: AsterNetwork;
  nonce?: string;
};

/** Parameters only the signer sets; a caller who sends one gets 400 (routes/aster.ts). */
export const RESERVED = new Set(["user", "signer", "nonce", "signature"]);

/** Gives the signed parameter string: `<params>&user=..&signer=..&nonce=..&signature=0x..`. */
export async function signAsterRequest(input: SignInput): Promise<string> {
  for (const k of Object.keys(input.params)) if (RESERVED.has(k)) throw new Error(`parameter "${k}" is set by the signer`);
  const qs = new URLSearchParams(input.params);
  qs.set("user", getAddress(input.user));
  qs.set("signer", input.signer.address);
  qs.set("nonce", input.nonce ?? nextNonce());
  const msg = qs.toString();
  const signature = await input.signer.signTypedData(asterDomain(input.network), ASTER_TYPES, { msg });
  return `${msg}&signature=${signature}`;
}
