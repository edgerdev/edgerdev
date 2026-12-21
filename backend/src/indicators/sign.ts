/**
 * STTMA Official preset signatures (spec §4.3.8): Ed25519 over a canonical JSON of the version, the publish time, the
 * payload and the changelog. The frontend rebuilds the same bytes and checks them with the public key it has baked
 * in, so a changed mirror or a man in the middle cannot push a preset. Keys are never logged or returned, except the
 * public key.
 */
import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from "node:crypto";

/** Prefix of every signed message, so the signature cannot be replayed as anything else. */
export const SIGN_DOMAIN = "edger-one/sttma-official/1\n";

/** JSON with object keys sorted at every level and no spaces. Numbers and strings as JSON.stringify writes them. */
export function canonicalJson(value: unknown): string {
  if (value === undefined || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") throw new Error("not representable in JSON");
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

export type OfficialBody = { version: number; publishedAt: string; payload: unknown; changelog: string | null };

/** The exact bytes that are signed. */
export const signedMessage = (b: OfficialBody): Buffer =>
  Buffer.from(SIGN_DOMAIN + canonicalJson({ version: b.version, publishedAt: b.publishedAt, payload: b.payload, changelog: b.changelog }), "utf8");

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function readPrivate(v: string): KeyObject {
  const text = v.replace(/\\n/g, "\n").trim();
  const key = text.startsWith("-----") ? createPrivateKey(text) : createPrivateKey({ key: Buffer.from(text, "base64"), format: "der", type: "pkcs8" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("not an Ed25519 key");
  return key;
}

function readPublic(v: string): KeyObject {
  const text = v.replace(/\\n/g, "\n").trim();
  let key: KeyObject;
  if (text.startsWith("-----")) key = createPublicKey(text);
  else {
    const der = Buffer.from(text, "base64");
    key = createPublicKey({ key: der.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, der]) : der, format: "der", type: "spki" });
  }
  if (key.asymmetricKeyType !== "ed25519") throw new Error("not an Ed25519 key");
  return key;
}

/** The raw 32-byte public key, base64 (what the frontend bakes in and imports with WebCrypto "raw"). */
export const rawPublic = (k: KeyObject): string => k.export({ format: "der", type: "spki" }).subarray(ED25519_SPKI_PREFIX.length).toString("base64");

export type SigningKeys = { privateKey: KeyObject; publicKey: KeyObject; publicRaw: string };

/** Both keys, checked to be one Ed25519 pair; or the reason they cannot be used (names only, never values). */
export function loadSigningKeys(privateValue: string, publicValue: string): SigningKeys | { problem: string } {
  if (!privateValue || !publicValue) return { problem: "INDICATOR_SIGNING_PRIVATE_KEY or INDICATOR_SIGNING_PUBLIC_KEY is missing" };
  let privateKey: KeyObject, publicKey: KeyObject;
  try {
    privateKey = readPrivate(privateValue);
  } catch {
    return { problem: "INDICATOR_SIGNING_PRIVATE_KEY is not an Ed25519 private key" };
  }
  try {
    publicKey = readPublic(publicValue);
  } catch {
    return { problem: "INDICATOR_SIGNING_PUBLIC_KEY is not an Ed25519 public key" };
  }
  if (rawPublic(createPublicKey(privateKey)) !== rawPublic(publicKey)) return { problem: "INDICATOR_SIGNING_PUBLIC_KEY does not belong to INDICATOR_SIGNING_PRIVATE_KEY" };
  return { privateKey, publicKey, publicRaw: rawPublic(publicKey) };
}

export const signOfficial = (b: OfficialBody, k: KeyObject): Buffer => edSign(null, signedMessage(b), k);
export const verifyOfficial = (b: OfficialBody, signature: Buffer, k: KeyObject): boolean => {
  try {
    return edVerify(null, signedMessage(b), k, signature);
  } catch {
    return false;
  }
};
