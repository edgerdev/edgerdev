/** M5 done-when proofs (spec §11): valid session passes, expired fails, stale fresh-auth 401, replay and wrong domain fail. */
import { Wallet } from "ethers";
import { describe, expect, it } from "vitest";
import { clock, freshAuth, makeApp, signIn, siweMessage } from "./helpers.js";

const wallet = Wallet.createRandom();
const other = Wallet.createRandom();

async function setup() {
  const c = clock();
  const t = await makeApp({}, { now: c.now });
  return { ...t, c, iso: () => new Date(c.now()).toISOString() };
}
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe("M5 session and fresh-auth", () => {
  it("a valid session passes", async () => {
    const { app, iso } = await setup();
    const token = await signIn(app, wallet, iso());
    const res = await app.inject({ method: "GET", url: "/api/auth/session", headers: auth(token) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ address: wallet.address, chainId: 42161 });
  });

  it("the session lasts 15 minutes, then fails", async () => {
    const { app, c, iso } = await setup();
    const token = await signIn(app, wallet, iso());
    c.advance(14 * 60_000);
    expect((await app.inject({ method: "GET", url: "/api/auth/session", headers: auth(token) })).statusCode).toBe(200);
    c.advance(61_000);
    expect((await app.inject({ method: "GET", url: "/api/auth/session", headers: auth(token) })).statusCode).toBe(401);
  });

  it("the canaries need fresh-auth: none → 401, fresh → 200, stale → 401", async () => {
    const { app, c, iso } = await setup();
    const token = await signIn(app, wallet, iso());
    for (const url of ["/api/auth/canary/reveal", "/api/auth/canary/apple-pay"]) {
      const r = await app.inject({ method: "POST", url, headers: auth(token) });
      expect(r.statusCode).toBe(401);
      expect(r.json()).toMatchObject({ freshAuth: "required" });
    }
    await freshAuth(app, wallet, token);
    for (const url of ["/api/auth/canary/reveal", "/api/auth/canary/apple-pay"]) {
      const r = await app.inject({ method: "POST", url, headers: auth(token) });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ ok: true, address: wallet.address });
    }
    c.advance(5 * 60_000 + 1000);
    expect((await app.inject({ method: "POST", url: "/api/auth/canary/reveal", headers: auth(token) })).statusCode).toBe(401);
  });

  it("canaries refuse a missing or forged session", async () => {
    const { app } = await setup();
    expect((await app.inject({ method: "POST", url: "/api/auth/canary/reveal" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/auth/canary/reveal", headers: auth("a.b.c") })).statusCode).toBe(401);
  });

  it("a replayed sign-in message fails", async () => {
    const { app, iso } = await setup();
    const { nonce } = (await app.inject({ method: "GET", url: "/api/auth/nonce" })).json<{ nonce: string }>();
    const message = siweMessage({ address: wallet.address, nonce, issuedAt: iso() });
    const signature = await wallet.signMessage(message);
    expect((await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message, signature } })).statusCode).toBe(200);
    const again = await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message, signature } });
    expect(again.statusCode).toBe(401);
    expect(again.json()).toMatchObject({ error: "nonce unknown or already used" });
  });

  it("a wrong-domain or wrong-uri message fails", async () => {
    const { app, iso } = await setup();
    for (const o of [{ domain: "evil.example" }, { uri: "https://evil.example" }]) {
      const { nonce } = (await app.inject({ method: "GET", url: "/api/auth/nonce" })).json<{ nonce: string }>();
      const message = siweMessage({ address: wallet.address, nonce, issuedAt: iso(), ...o });
      const r = await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message, signature: await wallet.signMessage(message) } });
      expect(r.statusCode).toBe(401);
    }
  });

  it("a signature by another wallet, an unknown nonce, an old or expired message fail", async () => {
    const { app, iso, c } = await setup();
    const { nonce } = (await app.inject({ method: "GET", url: "/api/auth/nonce" })).json<{ nonce: string }>();
    const message = siweMessage({ address: wallet.address, nonce, issuedAt: iso() });
    expect((await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message, signature: await other.signMessage(message) } })).statusCode).toBe(401);
    const unknown = siweMessage({ address: wallet.address, nonce: "abcdef0123456789", issuedAt: iso() });
    expect((await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message: unknown, signature: await wallet.signMessage(unknown) } })).statusCode).toBe(401);
    const old = siweMessage({ address: wallet.address, nonce, issuedAt: new Date(c.now() - 10 * 60_000).toISOString() });
    expect((await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message: old, signature: await wallet.signMessage(old) } })).statusCode).toBe(401);
    const expired = siweMessage({ address: wallet.address, nonce, issuedAt: iso(), expirationTime: new Date(c.now() - 1000).toISOString() });
    expect((await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message: expired, signature: await wallet.signMessage(expired) } })).statusCode).toBe(401);
  });

  it("malformed sign-in input is refused with 400", async () => {
    const { app } = await setup();
    expect((await app.inject({ method: "POST", url: "/api/auth/verify", payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message: "hello", signature: `0x${"1".repeat(130)}` } })).statusCode).toBe(400);
  });

  it("a replayed or foreign fresh-auth signature fails", async () => {
    const { app, iso } = await setup();
    const token = await signIn(app, wallet, iso());
    const ch = (await app.inject({ method: "POST", url: "/api/auth/fresh/challenge", headers: auth(token) })).json<{ domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; message: { nonce: string } & Record<string, unknown> }>();
    const foreign = await other.signTypedData(ch.domain, ch.types, ch.message);
    expect((await app.inject({ method: "POST", url: "/api/auth/fresh", headers: auth(token), payload: { nonce: ch.message.nonce, signature: foreign } })).statusCode).toBe(401);
    const ch2 = (await app.inject({ method: "POST", url: "/api/auth/fresh/challenge", headers: auth(token) })).json<typeof ch>();
    const good = await wallet.signTypedData(ch2.domain, ch2.types, ch2.message);
    expect((await app.inject({ method: "POST", url: "/api/auth/fresh", headers: auth(token), payload: { nonce: ch2.message.nonce, signature: good } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/auth/fresh", headers: auth(token), payload: { nonce: ch2.message.nonce, signature: good } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/auth/fresh", headers: auth(token), payload: { nonce: "x", signature: good } })).statusCode).toBe(400);
  });

  it("a fresh-auth from one session does not unlock another session", async () => {
    const { app, iso } = await setup();
    const a = await signIn(app, wallet, iso());
    const b = await signIn(app, wallet, iso());
    await freshAuth(app, wallet, a);
    expect((await app.inject({ method: "POST", url: "/api/auth/canary/reveal", headers: auth(a) })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/auth/canary/reveal", headers: auth(b) })).statusCode).toBe(401);
  });

  it("answers 503 when sessions are not configured", async () => {
    const { app } = await makeApp({ SESSION_JWT_SECRET: "" });
    expect((await app.inject({ method: "GET", url: "/api/auth/nonce" })).statusCode).toBe(503);
    expect((await app.inject({ method: "POST", url: "/api/auth/verify", payload: {} })).statusCode).toBe(503);
    expect((await app.inject({ method: "POST", url: "/api/auth/canary/reveal" })).statusCode).toBe(503);
  });

  it("logout signs the session out at once; other sessions keep working", async () => {
    const { app, iso } = await setup();
    const a = await signIn(app, wallet, iso());
    const b = await signIn(app, wallet, iso());
    expect((await app.inject({ method: "POST", url: "/api/auth/logout", headers: auth(a) })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/auth/session", headers: auth(a) })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/auth/session", headers: auth(b) })).statusCode).toBe(200);
  });

  it("logout-all signs out every session of the wallet, not other wallets; a new sign-in works", async () => {
    const { app, iso, c } = await setup();
    const a = await signIn(app, wallet, iso());
    const b = await signIn(app, wallet, iso());
    const x = await signIn(app, other, iso());
    expect((await app.inject({ method: "POST", url: "/api/auth/logout-all", headers: auth(a) })).statusCode).toBe(200);
    for (const t of [a, b]) expect((await app.inject({ method: "GET", url: "/api/auth/session", headers: auth(t) })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/auth/session", headers: auth(x) })).statusCode).toBe(200);
    c.advance(1000);
    const fresh = await signIn(app, wallet, iso());
    expect((await app.inject({ method: "GET", url: "/api/auth/session", headers: auth(fresh) })).statusCode).toBe(200);
  });

  it("logout also drops the session's fresh-auth", async () => {
    const { app, iso } = await setup();
    const t = await signIn(app, wallet, iso());
    await freshAuth(app, wallet, t);
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: auth(t) });
    expect((await app.inject({ method: "POST", url: "/api/auth/canary/reveal", headers: auth(t) })).statusCode).toBe(401);
  });

  it("sign-in is refused for a chain outside SIWE_CHAIN_IDS", async () => {
    const { app, iso, c } = await setup();
    const { nonce } = (await app.inject({ method: "GET", url: "/api/auth/nonce" })).json<{ nonce: string }>();
    const message = siweMessage({ address: wallet.address, nonce, issuedAt: iso(), chainId: 56 });
    const r = await app.inject({ method: "POST", url: "/api/auth/verify", payload: { message, signature: await wallet.signMessage(message) } });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toEqual({ error: "chain not allowed for sign-in" });
    const only = (await makeApp({ SIWE_CHAIN_IDS: "56" }, { now: c.now })).app;
    const n2 = (await only.inject({ method: "GET", url: "/api/auth/nonce" })).json<{ nonce: string }>().nonce;
    const m2 = siweMessage({ address: wallet.address, nonce: n2, issuedAt: iso(), chainId: 56 });
    expect((await only.inject({ method: "POST", url: "/api/auth/verify", payload: { message: m2, signature: await wallet.signMessage(m2) } })).statusCode).toBe(200);
  });
});
