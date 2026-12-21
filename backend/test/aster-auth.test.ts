import { Wallet, verifyTypedData } from "ethers";
import { describe, expect, it } from "vitest";
import { ASTER_SIGN_CHAIN_ID, ASTER_TYPES, asterDomain, nextNonce, signAsterRequest } from "../src/lib/aster-auth.js";

const user = Wallet.createRandom().address;
const signer = Wallet.createRandom();

describe("aster-auth (v3 EIP-712)", () => {
  it.each(["testnet", "mainnet"] as const)("signs a request the signer can be recovered from (%s)", async (network) => {
    const signed = await signAsterRequest({ params: { symbol: "BTCUSDT", side: "BUY", quantity: "0.01" }, user, signer, network, nonce: "1797550000000000" });
    const q = new URLSearchParams(signed);
    expect([...q.keys()]).toEqual(["symbol", "side", "quantity", "user", "signer", "nonce", "signature"]);
    expect(q.get("user")).toBe(user);
    expect(q.get("signer")).toBe(signer.address);
    const msg = signed.slice(0, signed.indexOf("&signature="));
    expect(verifyTypedData(asterDomain(network), ASTER_TYPES, { msg }, q.get("signature") ?? "")).toBe(signer.address);
    expect(asterDomain(network).chainId).toBe(ASTER_SIGN_CHAIN_ID[network]);
  });

  it("uses chain ids 714 (testnet) and 1666 (mainnet)", () => {
    expect(ASTER_SIGN_CHAIN_ID).toEqual({ testnet: 714, mainnet: 1666 });
  });

  it.each(["user", "signer", "nonce", "signature"])("refuses a caller-supplied %s", async (k) => {
    await expect(signAsterRequest({ params: { [k]: "x" }, user, signer, network: "testnet" })).rejects.toThrow("set by the signer");
  });

  it("nonces are microseconds and strictly increasing", () => {
    const a = Number(nextNonce(1_000));
    const b = Number(nextNonce(1_000));
    const c = Number(nextNonce(5_000_000));
    expect(b).toBeGreaterThan(a);
    expect(c).toBe(5_000_000_000);
  });
});
