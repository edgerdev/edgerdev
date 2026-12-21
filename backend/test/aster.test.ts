import { Wallet, verifyTypedData } from "ethers";
import { describe, expect, it } from "vitest";
import { ASTER_TYPES, asterDomain } from "../src/lib/aster-auth.js";
import { ASTER_HOSTS, envSigner } from "../src/routes/aster.js";
import { loadConfig } from "../src/config.js";
import { memoryStore, type Store } from "../src/lib/store.js";
import { fakeFetch, fixture, freshAuth, json, liveEnv, makeApp, signIn, type Call } from "./helpers.js";

const user = Wallet.createRandom();
const T = ASTER_HOSTS.testnet;
const now = () => new Date().toISOString();
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

const venue = (approveCode = 200) =>
  fakeFetch((c: Call) => {
    if (c.url.includes("/ticker/price")) return json(JSON.parse(fixture("aster-ticker.json")));
    if (c.url.includes("/depth")) return json(JSON.parse(fixture("aster-depth.json")));
    if (c.url.endsWith("/registerAndApproveAgent")) return json({ code: approveCode, msg: approveCode === 200 ? "success" : "bad" });
    return json({ ok: true });
  });

/** Recovers the signer from a forwarded v3 request string. */
function signerOf(signed: string): string {
  const i = signed.indexOf("&signature=");
  return verifyTypedData(asterDomain("testnet"), ASTER_TYPES, { msg: signed.slice(0, i) }, signed.slice(i + 11));
}

async function withAgent(f = venue()) {
  const t = await makeApp({}, { fetch: f });
  const token = await signIn(t.app, user, now());
  const created = await t.app.inject({ method: "POST", url: "/api/aster-agent", headers: auth(token) });
  const agentAddress = created.json<{ agentAddress: string }>().agentAddress;
  const approve = { agentName: "edger", agentAddress, expired: "1900000000000", nonce: "1", signatureChainId: "56", signature: `0x${"ab".repeat(65)}`, canSpotTrade: false, canPerpTrade: true, canWithdraw: false };
  const r = await t.app.inject({ method: "POST", url: "/api/aster-agent/approve", headers: auth(token), payload: approve });
  return { ...t, f, token, agentAddress, approveRes: r, approve };
}

describe("aster market data", () => {
  it("proxies allowed market endpoints with the spec headers, cached", async () => {
    const f = venue();
    const { app } = await makeApp({}, { fetch: f });
    for (let i = 0; i < 2; i++) {
      const r = await app.inject({ method: "GET", url: "/api/aster-fapi/fapi/v3/ticker/price?symbol=BTCUSDT" });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ symbol: "BTCUSDT" });
    }
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toBe(`${T.fapi}/fapi/v3/ticker/price?symbol=BTCUSDT`);
    expect(f.calls[0]?.headers).toMatchObject({ referer: `${T.site}/`, origin: T.site });
    expect(f.calls[0]?.headers["user-agent"]).toMatch(/Mozilla/);
    expect((await app.inject({ method: "GET", url: "/api/aster-fapi/fapi/v1/exchangeInfo" })).statusCode).toBe(200);
    // the open-position total is public market data (the frontend's Trade header reads it)
    expect((await app.inject({ method: "GET", url: "/api/aster-fapi/fapi/v1/openInterest?symbol=BTCUSDT" })).statusCode).toBe(200);
  });

  it("refuses private or unknown paths", async () => {
    const f = venue();
    const { app } = await makeApp({}, { fetch: f });
    for (const p of ["fapi/v3/order", "fapi/v3/account", "fapi/v3/../v3/order", "api/v3/time", "fapi/v2/ticker/price", "fapi/v3//time"]) {
      expect((await app.inject({ method: "GET", url: `/api/aster-fapi/${p}` })).statusCode).toBe(404);
    }
    expect((await app.inject({ method: "GET", url: `/api/aster-fapi/fapi/v3/time?${"a".repeat(3000)}` })).statusCode).toBe(404);
    expect(f.calls).toHaveLength(0);
  });

  it("uses mainnet hosts only in live mode (NETWORK_MODE=live; ASTER_NETWORK=mainnet alone is a refused mix)", async () => {
    await expect(makeApp({ ASTER_NETWORK: "mainnet" })).rejects.toThrow(/mixed test and live settings/);
    const f = venue();
    const { app } = await makeApp(liveEnv(), { fetch: f });
    await app.inject({ method: "GET", url: "/api/aster-fapi/fapi/v3/time" });
    expect(f.calls[0]?.url.startsWith(ASTER_HOSTS.mainnet.fapi)).toBe(true);
  });
});

describe("aster signed endpoints", () => {
  it("need a session", async () => {
    const { app } = await makeApp({}, { fetch: venue() });
    for (const [method, url] of [["GET", "/api/aster-signed/fapi/v3/account"], ["POST", "/api/aster-withdraw"], ["GET", "/api/aster-deposit-address?network=BSC"], ["POST", "/api/aster-agent"], ["GET", "/api/aster-agent"], ["POST", "/api/aster-agent/approve"]] as const) {
      expect((await app.inject({ method, url })).statusCode).toBe(401);
    }
  });

  it("need an approved agent (409)", async () => {
    const { app } = await makeApp({}, { fetch: venue() });
    const token = await signIn(app, user, now());
    expect((await app.inject({ method: "GET", url: "/api/aster-agent", headers: auth(token) })).json()).toEqual({ agent: null, status: "none" });
    await app.inject({ method: "POST", url: "/api/aster-agent", headers: auth(token) });
    const r = await app.inject({ method: "GET", url: "/api/aster-signed/fapi/v3/account", headers: auth(token) });
    expect(r.statusCode).toBe(409);
  });

  it("agent approval forwards the user's signed fields and activates the agent", async () => {
    const { f, approveRes, agentAddress, app, token } = await withAgent();
    expect(approveRes.statusCode).toBe(200);
    const call = f.calls.find((c) => c.url.endsWith("/registerAndApproveAgent"));
    const body = new URLSearchParams(call?.body);
    expect(body.get("user")).toBe(user.address);
    expect(body.get("agentAddress")).toBe(agentAddress);
    expect(body.get("signatureChainId")).toBe("56");
    // Aster rebuilds the signed text in arrival order, so the documented order is kept (signature after the fields)
    const keys = [...body.keys()].filter((k) => k !== "ipWhitelist" && k !== "agentCode");
    expect(keys).toEqual(["user", "nonce", "agentName", "agentAddress", "expired", "signatureChainId", "canSpotTrade", "canPerpTrade", "canWithdraw", "signature"]);
    expect((await app.inject({ method: "GET", url: "/api/aster-agent", headers: auth(token) })).json()).toEqual({ agent: agentAddress, status: "active" });
  });

  it("a refused approval leaves the agent pending", async () => {
    const { app, token } = await withAgent(venue(-1000));
    expect((await app.inject({ method: "GET", url: "/api/aster-agent", headers: auth(token) })).json()).toMatchObject({ status: "pending" });
  });

  it("approval refuses another agent, missing fields and a bad signature", async () => {
    const { app, token, approve } = await withAgent();
    expect((await app.inject({ method: "POST", url: "/api/aster-agent/approve", headers: auth(token), payload: { ...approve, agentAddress: Wallet.createRandom().address } })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/api/aster-agent/approve", headers: auth(token), payload: { ...approve, expired: undefined } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/aster-agent/approve", headers: auth(token), payload: { ...approve, signature: "0x12" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/aster-agent/approve", headers: auth(token), payload: { ...approve, nonce: { a: 1 } } })).statusCode).toBe(400);
    const r = await app.inject({ method: "POST", url: "/api/aster-agent/approve", headers: auth(token), payload: { ...approve, canWithdraw: true } });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: "the agent cannot be given withdraw rights" });
  });

  it("signs as the session's wallet with its own agent, never as a caller-chosen user", async () => {
    const { app, token, f, agentAddress } = await withAgent();
    const r = await app.inject({ method: "POST", url: "/api/aster-signed/fapi/v3/order", headers: auth(token), payload: { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "0.001" } });
    expect(r.statusCode).toBe(200);
    const call = f.calls.at(-1);
    expect(call?.method).toBe("POST");
    expect(call?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    const q = new URLSearchParams(call?.body);
    expect(q.get("user")).toBe(user.address);
    expect(q.get("signer")).toBe(agentAddress);
    expect(signerOf(call?.body ?? "")).toBe(agentAddress);
    const g = await app.inject({ method: "GET", url: "/api/aster-signed/fapi/v3/positionRisk?symbol=BTCUSDT", headers: auth(token) });
    expect(g.statusCode).toBe(200);
    expect(f.calls.at(-1)?.url).toMatch(/positionRisk\?symbol=BTCUSDT&user=.*&signature=0x/);
    const d = await app.inject({ method: "DELETE", url: "/api/aster-signed/fapi/v3/order?symbol=BTCUSDT&orderId=1", headers: auth(token) });
    expect(d.statusCode).toBe(200);
    for (const bad of [{ user: Wallet.createRandom().address }, { signer: "x" }, { nested: { a: 1 } }]) {
      expect((await app.inject({ method: "POST", url: "/api/aster-signed/fapi/v3/order", headers: auth(token), payload: bad })).statusCode).toBeGreaterThanOrEqual(400);
    }
  });

  it("signed calls are never cached and never retried", async () => {
    const f = venue();
    const { app, token } = await withAgent(f);
    const before = f.calls.length;
    for (let i = 0; i < 2; i++) await app.inject({ method: "GET", url: "/api/aster-signed/fapi/v3/account", headers: auth(token) });
    expect(f.calls.length - before).toBe(2);
  });

  it("a caller-supplied user, signer, nonce or signature is a 400, never signed and never a 500", async () => {
    const f = venue();
    const { app, token } = await withAgent(f);
    const before = f.calls.length;
    for (const k of ["user", "signer", "nonce", "signature"]) {
      expect((await app.inject({ method: "GET", url: `/api/aster-signed/fapi/v3/account?${k}=0x1`, headers: auth(token) })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: "/api/aster-signed/fapi/v3/order", headers: auth(token), payload: { symbol: "BTCUSDT", [k]: "0x1" } })).statusCode).toBe(400);
    }
    expect(f.calls.length - before).toBe(0);
  });

  it("refuses transfers, withdrawals and unknown paths on /aster-signed", async () => {
    const { app, token } = await withAgent();
    for (const p of ["fapi/v3/asset/wallet/transfer", "fapi/v3/aster/user-withdraw", "fapi/v3/registerAndApproveAgent", "fapi/v1/order", "fapi/v3/subAccountTransfer"]) {
      expect((await app.inject({ method: "POST", url: `/api/aster-signed/${p}`, headers: auth(token), payload: {} })).statusCode).toBe(404);
    }
    expect((await app.inject({ method: "POST", url: "/api/aster-signed/fapi/v3/order", headers: auth(token), payload: { ["a".repeat(50)]: "x" } })).statusCode).toBe(400);
  });

  it("withdraw: validates and forwards the user-signed fields with an agent request signature", async () => {
    const { app, token, f, agentAddress } = await withAgent();
    const good = { chainId: 56, asset: "USDT", amount: "10.5", fee: "0.5", receiver: user.address, userNonce: "1797550000000000", userSignature: `0x${"cd".repeat(65)}` };
    const r = await app.inject({ method: "POST", url: "/api/aster-withdraw", headers: auth(token), payload: good });
    expect(r.statusCode).toBe(200);
    const call = f.calls.at(-1);
    expect(call?.url).toBe(`${T.fapi}/fapi/v3/aster/user-withdraw`);
    expect(signerOf(call?.body ?? "")).toBe(agentAddress);
    expect(new URLSearchParams(call?.body).get("userSignature")).toBe(good.userSignature);
    for (const bad of [{ ...good, amount: "-1" }, { ...good, receiver: "0x12" }, { ...good, userSignature: "0x" }, { ...good, asset: "usdt!" }]) {
      expect((await app.inject({ method: "POST", url: "/api/aster-withdraw", headers: auth(token), payload: bad })).statusCode).toBe(400);
    }
    await app.inject({ method: "POST", url: "/api/aster-withdraw", headers: auth(token), payload: { ...good, signatureType: "EIP712" } });
    expect(new URLSearchParams(f.calls.at(-1)?.body).get("signatureType")).toBe("EIP712");
  });

  it("deposit address: signed GET on the spot host", async () => {
    const { app, token, f } = await withAgent();
    expect((await app.inject({ method: "GET", url: "/api/aster-deposit-address?network=BSC", headers: auth(token) })).statusCode).toBe(200);
    expect(f.calls.at(-1)?.url).toMatch(new RegExp(`^${T.sapi}/api/v3/aster/user-deposit-address\\?network=BSC&user=`));
    expect((await app.inject({ method: "GET", url: "/api/aster-deposit-address?network=bsc;", headers: auth(token) })).statusCode).toBe(400);
  });

  it("answers 503 when agent storage is unavailable and no operator signer exists", async () => {
    const down: Store = { ...memoryStore(), available: () => false };
    const { app } = await makeApp({}, { fetch: venue(), store: down });
    const token = await signIn(app, user, now());
    expect((await app.inject({ method: "GET", url: "/api/aster-signed/fapi/v3/account", headers: auth(token) })).statusCode).toBe(503);
    expect((await app.inject({ method: "POST", url: "/api/aster-agent", headers: auth(token) })).statusCode).toBe(503);
    expect((await app.inject({ method: "GET", url: "/api/aster-agent", headers: auth(token) })).statusCode).toBe(503);
    expect((await app.inject({ method: "POST", url: "/api/aster-agent/approve", headers: auth(token), payload: { agentName: "a", agentAddress: user.address, expired: "1", nonce: "1", signatureChainId: "56", signature: `0x${"ab".repeat(65)}`, canSpotTrade: false, canPerpTrade: true, canWithdraw: false } })).statusCode).toBe(503);
  });

  it("falls back to a matching operator signer (ASTER_SIGNER_*), and ignores a mismatched one", async () => {
    const op = Wallet.createRandom();
    expect(envSigner(loadConfig({ ASTER_SIGNER_ADDRESS: op.address, ASTER_SIGNER_PRIVATE_KEY: op.privateKey }))?.address).toBe(op.address);
    expect(envSigner(loadConfig({ ASTER_SIGNER_ADDRESS: user.address, ASTER_SIGNER_PRIVATE_KEY: op.privateKey }))).toBeNull();
    expect(envSigner(loadConfig({ ASTER_SIGNER_ADDRESS: op.address, ASTER_SIGNER_PRIVATE_KEY: "nope" }))).toBeNull();
    expect(envSigner(loadConfig({}))).toBeNull();
    const f = venue();
    const down: Store = { ...memoryStore(), available: () => false };
    const { app } = await makeApp({ ASTER_SIGNER_ADDRESS: op.address, ASTER_SIGNER_PRIVATE_KEY: op.privateKey }, { fetch: f, store: down });
    const token = await signIn(app, user, now());
    expect((await app.inject({ method: "GET", url: "/api/aster-signed/fapi/v3/account", headers: auth(token) })).statusCode).toBe(200);
    expect(new URLSearchParams(f.calls.at(-1)?.url.split("?")[1]).get("signer")).toBe(op.address);
    await makeApp({ ASTER_SIGNER_ADDRESS: user.address, ASTER_SIGNER_PRIVATE_KEY: op.privateKey }, { fetch: f });
  });

  it("replacing an existing agent needs a fresh wallet signature (R-6 closed)", async () => {
    const { app, token, agentAddress } = await withAgent();
    const r = await app.inject({ method: "POST", url: "/api/aster-agent", headers: auth(token) });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ freshAuth: "required" });
    expect((await app.inject({ method: "GET", url: "/api/aster-agent", headers: auth(token) })).json()).toEqual({ agent: agentAddress, status: "active" });
    await freshAuth(app, user, token);
    const ok = await app.inject({ method: "POST", url: "/api/aster-agent", headers: auth(token) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ agentAddress: string }>().agentAddress).not.toBe(agentAddress);
  });

  it("TP/SL watch is a stub", async () => {
    const { app } = await makeApp({}, { fetch: venue() });
    expect((await app.inject({ method: "POST", url: "/api/aster-tpsl-watch" })).statusCode).toBe(501);
  });
});
