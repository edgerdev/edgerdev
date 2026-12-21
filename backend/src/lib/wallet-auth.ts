/**
 * EIP-712 verification helpers (spec §4.1 wallet-auth) and the fresh-auth challenge (spec §4.2, §8).
 * Verification only: this module never holds a key.
 */
import { getAddress, verifyTypedData, type TypedDataDomain, type TypedDataField } from "ethers";

export type TypedPayload = {
  domain: TypedDataDomain;
  types: Record<string, TypedDataField[]>;
  value: Record<string, unknown>;
};

/** The address that signed `payload`, or null when the signature is malformed. */
export function recoverTypedSigner(payload: TypedPayload, signature: string): string | null {
  try {
    return getAddress(verifyTypedData(payload.domain, payload.types, payload.value, signature));
  } catch {
    return null;
  }
}

/** True only when `signature` over `payload` was made by `expected`. */
export function isTypedSignatureFrom(payload: TypedPayload, signature: string, expected: string): boolean {
  const who = recoverTypedSigner(payload, signature);
  try {
    return who !== null && who === getAddress(expected);
  } catch {
    return false;
  }
}

/** EIP-712 types of the fresh-auth challenge. */
export const FRESH_AUTH_TYPES: Record<string, TypedDataField[]> = {
  FreshAuth: [
    { name: "purpose", type: "string" },
    { name: "session", type: "string" },
    { name: "nonce", type: "string" },
    { name: "issuedAt", type: "string" },
  ],
};

/** Text the wallet shows in the fresh-auth challenge. */
export const FRESH_AUTH_PURPOSE = "Confirm a sensitive action on EDGER ONE";

/** The typed data a wallet signs to prove a fresh presence for one session. */
export function freshAuthPayload(input: { chainId: number; session: string; nonce: string; issuedAt: string }): TypedPayload {
  return {
    domain: { name: "EDGER ONE", version: "1", chainId: input.chainId },
    types: FRESH_AUTH_TYPES,
    value: { purpose: FRESH_AUTH_PURPOSE, session: input.session, nonce: input.nonce, issuedAt: input.issuedAt },
  };
}
