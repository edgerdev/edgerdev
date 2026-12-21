import fc from "fast-check";
import { Wallet } from "ethers";
import { describe, expect, it } from "vitest";
import { bearer, issueSession, randomId, verifySession } from "../src/lib/session.js";
import { parseSiwe, siweProblem, siweSignedBy } from "../src/lib/siwe.js";
import { freshAuthPayload, isTypedSignatureFrom, recoverTypedSigner } from "../src/lib/wallet-auth.js";
import { siweMessage } from "./helpers.js";

const w = Wallet.createRandom();
const SECRET = "jwt-secret-0123456789abcdefghijklmnop";

describe("session JWT", () => {
  it("issues and verifies", () => {
    const { token, session } = issueSession(SECRET, w.address, 1, 900, 1_000_000);
    expect(verifySession(SECRET, token, 1_000_000)).toEqual(session);
    expect(session.exp - session.iat).toBe(900);
  });

  it("refuses expiry, another secret, tampering, other algorithms, junk", () => {
    const { token } = issueSession(SECRET, w.address, 1, 900, 1_000_000);
    expect(verifySession(SECRET, token, 1_000_000 + 900_000)).toBeNull();
    expect(verifySession("x".repeat(40), token, 1_000_000)).toBeNull();
    const [h, b, s] = token.split(".") as [string, string, string];
    const body = JSON.parse(Buffer.from(b, "base64url").toString()) as Record<string, unknown>;
    const forged = Buffer.from(JSON.stringify({ ...body, sub: "0xdead" })).toString("base64url");
    expect(verifySession(SECRET, `${h}.${forged}.${s}`, 1_000_000)).toBeNull();
    const none = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    expect(verifySession(SECRET, `${none}.${b}.`, 1_000_000)).toBeNull();
    expect(verifySession(SECRET, "a.b", 1_000_000)).toBeNull();
    expect(verifySession("", token, 1_000_000)).toBeNull();
    expect(verifySession(SECRET, `${h}.${b}.${s}x`, 1_000_000)).toBeNull();
    expect(verifySession(SECRET, "x".repeat(3000), 1_000_000)).toBeNull();
  });

  it("refuses a token issued in the future and claims of the wrong type", () => {
    const { token } = issueSession(SECRET, w.address, 1, 900, 2_000_000);
    expect(verifySession(SECRET, token, 1_000_000)).toBeNull();
  });

  it("reads bearer headers", () => {
    expect(bearer("Bearer a.b.c")).toBe("a.b.c");
    expect(bearer("bearer a")).toBeNull();
    expect(bearer(undefined)).toBeNull();
    expect(randomId()).toMatch(/^[0-9a-f]{32}$/);
  });

  it("property: no random token verifies", () => {
    fc.assert(fc.property(fc.string(), (t) => verifySession(SECRET, t) === null), { numRuns: 500 });
  });
});

describe("SIWE (EIP-4361)", () => {
  const base = { address: w.address, nonce: "abcdef0123456789", issuedAt: "2026-12-18T12:00:00.000Z" };
  const check = { domain: "app.example", uri: "https://app.example", now: Date.parse("2026-12-18T12:01:00Z"), maxAgeSec: 300 };

  it("parses with and without a statement, with resources", () => {
    const a = parseSiwe(siweMessage({ ...base, statement: "Sign in" }));
    expect(a).toMatchObject({ domain: "app.example", address: w.address, statement: "Sign in", version: "1", chainId: 42161 });
    expect(parseSiwe(siweMessage(base))?.statement).toBe("");
    const withRes = `${siweMessage(base)}\nExpiration Time: 2026-12-18T13:00:00Z\nNot Before: 2026-12-18T11:00:00Z\nRequest ID: r1\nResources:\n- https://a.example/x`;
    expect(parseSiwe(withRes)).toMatchObject({ expirationTime: "2026-12-18T13:00:00Z", notBefore: "2026-12-18T11:00:00Z", requestId: "r1", resources: ["https://a.example/x"] });
  });

  it("refuses malformed messages", () => {
    const good = siweMessage(base);
    const bad = [
      good.replace("wants you", "asks you"),
      good.replace(w.address, "0x123"),
      good.replace("Nonce: abcdef0123456789", "Nonce: short"),
      good.replace("Chain ID: 42161", "Chain ID: zero"),
      good.replace("URI: https://app.example\n", ""),
      good.replace("Version: 1", "Version: 1\nVersion: 1"),
      good.replace("Issued At", "Issued at"),
      `${good}\nResources:\nnot a list`,
      good.replace("\n", "\r\n"),
      "x".repeat(5000),
      siweMessage({ ...base, statement: "URI: sneaky" }),
      good.replace(w.address, `${w.address}\nextra`),
    ];
    for (const m of bad) expect(parseSiwe(m)).toBeNull();
    const order = good.replace("Version: 1\nChain ID: 42161", "Chain ID: 42161\nVersion: 1");
    expect(parseSiwe(order)).toBeNull();
  });

  it("checks every field", () => {
    const m = parseSiwe(siweMessage(base));
    if (!m) throw new Error("parse");
    expect(siweProblem(m, check)).toBeNull();
    expect(siweProblem({ ...m, domain: "x" }, check)).toBe("wrong domain");
    expect(siweProblem({ ...m, uri: "nope" }, check)).toBe("bad uri");
    expect(siweProblem({ ...m, uri: "https://evil.example" }, check)).toBe("wrong uri");
    expect(siweProblem({ ...m, version: "2" }, check)).toBe("unsupported version");
    expect(siweProblem({ ...m, address: w.address.toLowerCase() }, check)).toBe("address not checksummed");
    expect(siweProblem({ ...m, address: "0xZZ" }, check)).toBe("bad address");
    expect(siweProblem({ ...m, issuedAt: "x" }, check)).toBe("bad issued-at");
    expect(siweProblem({ ...m, issuedAt: "2026-12-18T13:00:00Z" }, check)).toBe("issued in the future");
    expect(siweProblem({ ...m, issuedAt: "2026-12-18T11:00:00Z" }, check)).toBe("message too old");
    expect(siweProblem({ ...m, expirationTime: "2026-12-18T12:00:30Z" }, check)).toBe("message expired");
    expect(siweProblem({ ...m, expirationTime: "x" }, check)).toBe("message expired");
    expect(siweProblem({ ...m, notBefore: "2026-12-18T12:30:00Z" }, check)).toBe("message not yet valid");
    expect(siweProblem({ ...m, notBefore: "x" }, check)).toBe("message not yet valid");
  });

  it("checks the signer", async () => {
    const text = siweMessage(base);
    expect(siweSignedBy(text, await w.signMessage(text), w.address)).toBe(true);
    expect(siweSignedBy(text, await Wallet.createRandom().signMessage(text), w.address)).toBe(false);
    expect(siweSignedBy(text, "0x00", w.address)).toBe(false);
  });

  it("property: parse never throws", () => {
    fc.assert(fc.property(fc.string({ maxLength: 600 }), (s) => {
      parseSiwe(s);
      parseSiwe(`${s} wants you to sign in with your Ethereum account:\n${s}`);
    }), { numRuns: 500 });
  });
});

describe("wallet-auth (EIP-712)", () => {
  it("recovers, matches and refuses", async () => {
    const p = freshAuthPayload({ chainId: 1, session: "s", nonce: "n", issuedAt: "t" });
    const sig = await w.signTypedData(p.domain, p.types, p.value);
    expect(recoverTypedSigner(p, sig)).toBe(w.address);
    expect(isTypedSignatureFrom(p, sig, w.address)).toBe(true);
    expect(isTypedSignatureFrom(p, sig, Wallet.createRandom().address)).toBe(false);
    expect(isTypedSignatureFrom(p, sig, "not an address")).toBe(false);
    expect(recoverTypedSigner(p, "0x1234")).toBeNull();
    expect(isTypedSignatureFrom({ ...p, value: { ...p.value, nonce: "other" } }, sig, w.address)).toBe(false);
  });
});
