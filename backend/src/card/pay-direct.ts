/**
 * Direct USDT payment to izipay (SPEC_NOTES N-066): when the user already holds USDT on the invoice's network, the
 * payment is one token transfer to the invoice's deposit address, built here so the destination and amount come
 * from the stored invoice only (spec §8: nothing can redirect it). The wallet only signs.
 *
 * Also: TRON base58check addresses (encode, decode, checksum), used to validate TRON deposit addresses and to put a
 * TRON address into transfer calldata.
 */
import { createHash } from "node:crypto";
import type { RelayStep } from "./db.js";
import { NETWORKS, toBaseUnits, TRON_CHAIN_ID, type PayNetwork } from "./izipay-api.js";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest();

/** Base58check encodes a payload (TRON: 0x41 + 20-byte address). */
export function base58check(payload: Buffer): string {
  const full = Buffer.concat([payload, sha256(sha256(payload)).subarray(0, 4)]);
  let n = BigInt(`0x${full.toString("hex")}`);
  let out = "";
  while (n > 0n) {
    out = (ALPHABET[Number(n % 58n)] ?? "") + out;
    n /= 58n;
  }
  for (const byte of full) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** Decodes a TRON base58check address to its 20-byte body, or null (bad characters, length, prefix or checksum). */
export function tronAddressBytes(address: string): Buffer | null {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) return null;
  let n = 0n;
  for (const ch of address) n = n * 58n + BigInt(ALPHABET.indexOf(ch));
  const hex = n.toString(16).padStart(50, "0");
  const full = Buffer.from(hex, "hex");
  if (full.length !== 25 || full[0] !== 0x41) return null;
  const body = full.subarray(0, 21);
  if (!sha256(sha256(body)).subarray(0, 4).equals(full.subarray(21))) return null;
  return body.subarray(1);
}

/** True for a deposit address in the network's format (TRON checksum checked). */
export function validDepositAddress(network: PayNetwork, address: string): boolean {
  return network === "trc20" ? tronAddressBytes(address) !== null : /^0x[0-9a-fA-F]{40}$/.test(address);
}

/** ERC-20 / TRC-20 `transfer(address,uint256)` calldata. */
function transferData(to20: Buffer, amount: bigint): string {
  return `0xa9059cbb${to20.toString("hex").padStart(64, "0")}${amount.toString(16).padStart(64, "0")}`;
}

/**
 * The one step of a direct payment: USDT `transfer(depositAddress, payAmount)` on the invoice's network. `token` is
 * the USDT contract in live mode and a stub contract in test modes, so a test invoice can never be paid with real
 * money. Null when the amount or address cannot be encoded exactly.
 */
export function directPaymentStep(network: PayNetwork, depositAddress: string, payAmount: string, token: string): RelayStep | null {
  const info = NETWORKS[network];
  const amount = toBaseUnits(payAmount, info.decimals);
  if (amount === null || amount <= 0n) return null;
  const to20 = network === "trc20" ? tronAddressBytes(depositAddress) : /^0x[0-9a-fA-F]{40}$/.test(depositAddress) ? Buffer.from(depositAddress.slice(2), "hex") : null;
  if (!to20) return null;
  return { id: "deposit", chainId: info.chainId, to: token, data: transferData(to20, amount), value: "0" };
}

/** The chain id of a network (TRON uses Relay's id). */
export const chainOf = (network: PayNetwork): number => NETWORKS[network].chainId;
export { TRON_CHAIN_ID };
