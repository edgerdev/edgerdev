/**
 * Sign-In with Ethereum message parsing and checking (EIP-4361; spec §4.2 session). Strict: the message must
 * follow the EIP-4361 layout line by line, the address must be EIP-55 checksummed, and only Version 1 is accepted.
 * Smart-contract wallets (EIP-1271) are not supported yet (SPEC_NOTES N-024).
 */
import { getAddress, verifyMessage } from "ethers";

export type SiweMessage = {
  domain: string;
  address: string;
  statement: string;
  uri: string;
  version: string;
  chainId: number;
  nonce: string;
  issuedAt: string;
  expirationTime?: string;
  notBefore?: string;
  requestId?: string;
  resources: string[];
};

const HEADER = / wants you to sign in with your Ethereum account:$/;
const FIELD = /^([A-Za-z ]+): (.+)$/;

/** Parses an EIP-4361 message; gives null on any deviation from the format. */
export function parseSiwe(text: string): SiweMessage | null {
  if (text.length > 4096 || text.includes("\r")) return null;
  const lines = text.split("\n");
  const head = lines[0] ?? "";
  if (!HEADER.test(head)) return null;
  const domain = head.replace(HEADER, "");
  const address = lines[1] ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || (lines[2] ?? "x") !== "") return null;
  // EIP-4361: "address\n\nstatement\n\nURI: …", or with no statement "address\n\n\nURI: …".
  let i: number;
  let statement = "";
  if (lines[3] === "") i = 4;
  else {
    statement = lines[3] ?? "";
    if (statement === "" || FIELD.test(statement) || lines[4] !== "") return null;
    i = 5;
  }
  const fields = new Map<string, string>();
  const order = ["URI", "Version", "Chain ID", "Nonce", "Issued At", "Expiration Time", "Not Before", "Request ID"];
  let pos = 0;
  const resources: string[] = [];
  for (; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line === "Resources:") {
      for (i++; i < lines.length; i++) {
        const r = /^- (\S+)$/.exec(lines[i] ?? "");
        if (!r?.[1]) return null;
        resources.push(r[1]);
      }
      break;
    }
    const m = FIELD.exec(line);
    if (!m?.[1] || m[2] === undefined) return null;
    const idx = order.indexOf(m[1]);
    if (idx < pos || fields.has(m[1])) return null;
    pos = idx;
    fields.set(m[1], m[2]);
  }
  for (const k of ["URI", "Version", "Chain ID", "Nonce", "Issued At"]) if (!fields.has(k)) return null;
  const chainId = Number(fields.get("Chain ID"));
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return null;
  const nonce = fields.get("Nonce") ?? "";
  if (!/^[A-Za-z0-9]{8,}$/.test(nonce)) return null;
  const out: SiweMessage = {
    domain,
    address,
    statement,
    uri: fields.get("URI") ?? "",
    version: fields.get("Version") ?? "",
    chainId,
    nonce,
    issuedAt: fields.get("Issued At") ?? "",
    resources,
  };
  const exp = fields.get("Expiration Time");
  const nbf = fields.get("Not Before");
  const rid = fields.get("Request ID");
  if (exp !== undefined) out.expirationTime = exp;
  if (nbf !== undefined) out.notBefore = nbf;
  if (rid !== undefined) out.requestId = rid;
  return out;
}

export type SiweCheck = { domain: string; uri: string; now: number; maxAgeSec: number };

/** Why a parsed message is refused, or null when its fields are acceptable (the nonce is checked by the caller). */
export function siweProblem(m: SiweMessage, c: SiweCheck): string | null {
  if (m.domain !== c.domain) return "wrong domain";
  let origin: string;
  try {
    origin = new URL(m.uri).origin;
  } catch {
    return "bad uri";
  }
  if (origin !== new URL(c.uri).origin) return "wrong uri";
  if (m.version !== "1") return "unsupported version";
  try {
    if (getAddress(m.address) !== m.address) return "address not checksummed";
  } catch {
    return "bad address";
  }
  const issued = Date.parse(m.issuedAt);
  if (Number.isNaN(issued)) return "bad issued-at";
  if (issued > c.now + 60_000) return "issued in the future";
  if (c.now - issued > c.maxAgeSec * 1000) return "message too old";
  if (m.expirationTime !== undefined) {
    const e = Date.parse(m.expirationTime);
    if (Number.isNaN(e) || e <= c.now) return "message expired";
  }
  if (m.notBefore !== undefined) {
    const n = Date.parse(m.notBefore);
    if (Number.isNaN(n) || n > c.now) return "message not yet valid";
  }
  return null;
}

/** True when `signature` is the EIP-191 signature of `text` by `address`. */
export function siweSignedBy(text: string, signature: string, address: string): boolean {
  try {
    return getAddress(verifyMessage(text, signature)) === getAddress(address);
  } catch {
    return false;
  }
}
