import { Wallet } from "ethers";
import { describe, expect, it } from "vitest";
import { createAgentKeystore, deriveKey, KeystoreUnavailable, open, seal } from "../src/lib/agent-keystore.js";
import { memoryStore, type Store } from "../src/lib/store.js";

const SECRET = "keystore-secret-0123456789abcdefghij";
const owner = Wallet.createRandom().address;
const someoneElse = Wallet.createRandom().address;

describe("agent keystore (AES-256-GCM)", () => {
  const key = deriveKey(SECRET);
  const pk = Wallet.createRandom().privateKey;

  it("round-trips for the owner", () => {
    expect(open(key, owner, seal(key, owner, pk))).toBe(pk);
  });

  it("does not open for another owner, a changed blob, or another secret", () => {
    const s = seal(key, owner, pk);
    expect(() => open(key, someoneElse, s)).toThrow();
    const ct = Buffer.from(s.ct, "base64");
    ct[0] = (ct[0] ?? 0) ^ 1;
    expect(() => open(key, owner, { ...s, ct: ct.toString("base64") })).toThrow();
    expect(() => open(deriveKey("another-secret-0123456789abcdefghijk"), owner, s)).toThrow();
  });

  it("uses a fresh IV each time", () => {
    expect(seal(key, owner, pk).iv).not.toBe(seal(key, owner, pk).iv);
  });

  it("create → pending (no signer) → activate → signer", async () => {
    const store = memoryStore();
    const ks = createAgentKeystore(store, SECRET);
    const agent = await ks.create(owner);
    expect(await ks.info(owner)).toEqual({ agent, status: "pending" });
    expect(await ks.signer(owner)).toBeNull();
    expect(await ks.activate(owner, Wallet.createRandom().address)).toBe(false);
    expect(await ks.activate(owner, agent)).toBe(true);
    expect((await ks.signer(owner))?.address).toBe(agent);
    expect(await ks.info(someoneElse)).toBeNull();
    expect(await ks.activate(someoneElse, agent)).toBe(false);
  });

  it("never stores the private key in plain text", async () => {
    const seen: string[] = [];
    const store = memoryStore();
    const spy: Store = { ...store, set: (k, v, t) => (seen.push(v), store.set(k, v, t)) };
    const ks = createAgentKeystore(spy, SECRET);
    const agent = await ks.create(owner);
    await ks.activate(owner, agent);
    const w = await ks.signer(owner);
    for (const v of seen) {
      expect(v).not.toContain(w?.privateKey.slice(2) ?? "unreachable");
    }
  });

  it("a creation replaces the earlier agent", async () => {
    const ks = createAgentKeystore(memoryStore(), SECRET);
    const a = await ks.create(owner);
    await ks.activate(owner, a);
    const b = await ks.create(owner);
    expect(b).not.toBe(a);
    expect(await ks.signer(owner)).toBeNull();
  });

  it("is unavailable without a secret or with the store down", async () => {
    await expect(createAgentKeystore(memoryStore(), "").create(owner)).rejects.toBeInstanceOf(KeystoreUnavailable);
    const down: Store = { ...memoryStore(), available: () => false };
    await expect(createAgentKeystore(down, SECRET).info(owner)).rejects.toBeInstanceOf(KeystoreUnavailable);
  });

  it("refuses a stored agent that does not match its key", async () => {
    const store = memoryStore();
    const ks = createAgentKeystore(store, SECRET);
    const agent = await ks.create(owner);
    await ks.activate(owner, agent);
    const slot = `aster:agent:${owner.toLowerCase()}`;
    const raw = JSON.parse((await store.get(slot)) ?? "{}") as Record<string, unknown>;
    await store.set(slot, JSON.stringify({ ...raw, agent: Wallet.createRandom().address }));
    await expect(ks.signer(owner)).rejects.toThrow("does not match");
  });
});

describe("keystore tag length", () => {
  it("refuses a truncated GCM tag", () => {
    const key = deriveKey("tag-secret-0123456789abcdefghijklmnopq");
    const s = seal(key, owner, "0xabc");
    const short = Buffer.from(s.tag, "base64").subarray(0, 4).toString("base64");
    expect(() => open(key, owner, { ...s, tag: short })).toThrow();
  });
});
