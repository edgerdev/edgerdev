/**
 * Encrypted per-user Aster agent-key storage (spec §2, §4.1). Each agent private key is sealed with AES-256-GCM
 * under a key derived from AGENT_KEY_ENCRYPTION_SECRET (scrypt), with the owner's address as associated data,
 * so a blob copied to another user's slot does not open. The plaintext key never leaves this module except as an
 * ethers Wallet used to sign; it is never logged or returned to a client.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { Wallet, getAddress } from "ethers";
import type { Store } from "./store.js";

export type AgentStatus = "pending" | "active";

type Sealed = { v: 1; iv: string; tag: string; ct: string; agent: string; status: AgentStatus; createdAt: number };

const SALT = "edger-one/aster-agent-keystore/v1";

/** Thrown when agent keys cannot be used: no encryption secret, or the store is down. */
export class KeystoreUnavailable extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "KeystoreUnavailable";
  }
}

/** Derives the 32-byte AES key. Exported for tests only. */
export const deriveKey = (secret: string): Buffer => scryptSync(secret, SALT, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

/** Encrypts a private key for `owner`. */
export function seal(key: Buffer, owner: string, privateKey: string): { iv: string; tag: string; ct: string } {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  c.setAAD(Buffer.from(getAddress(owner).toLowerCase()));
  const ct = Buffer.concat([c.update(privateKey, "utf8"), c.final()]);
  return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") };
}

/** Decrypts; throws if the blob was changed or belongs to another owner. */
export function open(key: Buffer, owner: string, s: { iv: string; tag: string; ct: string }): string {
  // the tag length is pinned to 16 bytes so a truncated (forgeable) tag is refused
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(s.iv, "base64"), { authTagLength: 16 });
  d.setAAD(Buffer.from(getAddress(owner).toLowerCase()));
  d.setAuthTag(Buffer.from(s.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(s.ct, "base64")), d.final()]).toString("utf8");
}

export type AgentKeystore = {
  /** Creates a new agent key for `owner` in "pending" state (replacing any earlier one) and gives its address. */
  create(owner: string): Promise<string>;
  /** The stored agent's address and status, or null. */
  info(owner: string): Promise<{ agent: string; status: AgentStatus } | null>;
  /** Marks the stored agent active, only if its address is `agent`. Gives false otherwise. */
  activate(owner: string, agent: string): Promise<boolean>;
  /** The active agent as a signing wallet, or null when none is active. */
  signer(owner: string): Promise<Wallet | null>;
};

/** A keystore over `store`. Throws KeystoreUnavailable (→ 503) when the secret is missing or the store is down. */
export function createAgentKeystore(store: Store, secret: string, now: () => number = Date.now): AgentKeystore {
  let key: Buffer | null = null;
  const ready = () => {
    if (!secret) throw new KeystoreUnavailable("AGENT_KEY_ENCRYPTION_SECRET is not set");
    if (!store.available()) throw new KeystoreUnavailable("agent key storage is unavailable");
    key ??= deriveKey(secret);
    return key;
  };
  const slot = (owner: string) => `aster:agent:${getAddress(owner).toLowerCase()}`;
  const read = async (owner: string): Promise<Sealed | null> => {
    const raw = await store.get(slot(owner));
    return raw === null ? null : (JSON.parse(raw) as Sealed);
  };
  return {
    async create(owner) {
      const k = ready();
      const w = Wallet.createRandom();
      const sealed: Sealed = { v: 1, ...seal(k, owner, w.privateKey), agent: w.address, status: "pending", createdAt: now() };
      await store.set(slot(owner), JSON.stringify(sealed));
      return w.address;
    },
    async info(owner) {
      ready();
      const s = await read(owner);
      return s ? { agent: s.agent, status: s.status } : null;
    },
    async activate(owner, agent) {
      ready();
      const s = await read(owner);
      if (!s || getAddress(s.agent) !== getAddress(agent)) return false;
      await store.set(slot(owner), JSON.stringify({ ...s, status: "active" }));
      return true;
    },
    async signer(owner) {
      const k = ready();
      const s = await read(owner);
      if (s?.status !== "active") return null;
      const w = new Wallet(open(k, owner, s));
      if (w.address !== getAddress(s.agent)) throw new Error("stored agent does not match its address");
      return w;
    },
  };
}
