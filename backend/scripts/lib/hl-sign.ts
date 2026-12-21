/**
 * Hyperliquid L1 action signing, as the user's wallet does it in the browser (the backend never signs HL orders,
 * SPEC_NOTES N-007). Used only by the testnet end-to-end script with a throwaway wallet. Follows Hyperliquid's
 * documented scheme: keccak256(msgpack(action) + nonce (8 bytes) + vault flag), wrapped in an EIP-712 "Agent"
 * message whose source is "a" on mainnet and "b" on testnet.
 */
import { getBytes, keccak256, Signature, type BaseWallet } from "ethers";

type Msg = null | boolean | number | string | Msg[] | { [k: string]: Msg };

/** A minimal MessagePack encoder (maps keep insertion order, as Hyperliquid's own SDK does). */
export function msgpack(v: Msg): Uint8Array {
  const out: number[] = [];
  const u = (n: number, bytes: number) => {
    for (let i = bytes - 1; i >= 0; i--) out.push(Number((BigInt(n) >> BigInt(i * 8)) & 0xffn));
  };
  const head = (tag: number, n: number, bytes: number) => {
    out.push(tag);
    u(n, bytes);
  };
  const enc = (x: Msg): void => {
    if (x === null) out.push(0xc0);
    else if (typeof x === "boolean") out.push(x ? 0xc3 : 0xc2);
    else if (typeof x === "number") {
      if (!Number.isInteger(x) || x < 0) throw new Error("only unsigned integers are used here");
      if (x < 0x80) out.push(x);
      else if (x < 0x100) out.push(0xcc, x);
      else if (x < 0x10000) head(0xcd, x, 2);
      else if (x < 0x100000000) head(0xce, x, 4);
      else head(0xcf, x, 8);
    } else if (typeof x === "string") {
      const b = new TextEncoder().encode(x);
      if (b.length < 32) out.push(0xa0 | b.length);
      else if (b.length < 0x100) out.push(0xd9, b.length);
      else head(0xda, b.length, 2);
      out.push(...b);
    } else if (Array.isArray(x)) {
      if (x.length < 16) out.push(0x90 | x.length);
      else head(0xdc, x.length, 2);
      for (const i of x) enc(i);
    } else {
      const keys = Object.keys(x);
      if (keys.length < 16) out.push(0x80 | keys.length);
      else head(0xde, keys.length, 2);
      for (const k of keys) {
        enc(k);
        enc(x[k] ?? null);
      }
    }
  };
  enc(v);
  return Uint8Array.from(out);
}

/** The action hash Hyperliquid signs over (no vault, no expiry). */
export function actionHash(action: Msg, nonce: number): string {
  const body = msgpack(action);
  const n = new Uint8Array(8);
  new DataView(n.buffer).setBigUint64(0, BigInt(nonce));
  return keccak256(new Uint8Array([...body, ...n, 0]));
}

/** Signs an L1 action; gives the request body for /exchange. */
export async function signL1(wallet: BaseWallet, action: Msg, nonce: number, mainnet: boolean) {
  const domain = { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" };
  const types = { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] };
  const sig = Signature.from(await wallet.signTypedData(domain, types, { source: mainnet ? "a" : "b", connectionId: getBytes(actionHash(action, nonce)) }));
  return { action, nonce, signature: { r: sig.r, s: sig.s, v: sig.v }, vaultAddress: null };
}
