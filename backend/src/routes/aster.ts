/**
 * Aster (spec §4.1 aster): market data with the spec's Referer/Origin/User-Agent headers (SPEC_NOTES N-005),
 * signed endpoints (/aster-signed/*), /aster-withdraw, /aster-deposit-address, agent approval and the TP/SL watch
 * stub. Signed calls need a session: they always sign as the session's own wallet (`user`), with that wallet's
 * approved agent key (SPEC_NOTES N-021, N-025).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Wallet, getAddress, isAddress } from "ethers";
import { CACHE_TTL, type AsterNetwork, type Config } from "../config.js";
import type { Ctx } from "../context.js";
import { KeystoreUnavailable } from "../lib/agent-keystore.js";
import { RESERVED, signAsterRequest } from "../lib/aster-auth.js";
import { cachedGetProxy, callUpstream, sendUpstream } from "../lib/cached-proxy.js";
import { makeGuards } from "../lib/guards.js";

/** Aster hosts per network. The testnet is documented by Aster: https://github.com/asterdex/api-docs (SPEC_NOTES N-016). */
export const ASTER_HOSTS: Record<AsterNetwork, { fapi: string; sapi: string; ws: string; site: string }> = {
  mainnet: { fapi: "https://fapi.asterdex.com", sapi: "https://sapi.asterdex.com", ws: "wss://fstream.asterdex.com", site: "https://www.asterdex.com" },
  testnet: { fapi: "https://fapi.asterdex-testnet.com", sapi: "https://sapi.asterdex-testnet.com", ws: "wss://fstream.asterdex-testnet.com", site: "https://www.asterdex-testnet.com" },
};

/** Browser User-Agent the spec has the Aster proxy send (R-2). */
export const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** The spec's browser-like headers for Aster (spec §1, §4.1; accepted risk R-2 in SECURITY.md). */
export function asterHeaders(network: AsterNetwork): Record<string, string> {
  const site = ASTER_HOSTS[network].site;
  return { referer: `${site}/`, origin: site, "user-agent": BROWSER_UA };
}

/** Public market-data endpoints the proxy serves (v1 and v3). */
const MARKET = new Set(["ping", "time", "exchangeInfo", "depth", "trades", "aggTrades", "klines", "markPriceKlines", "indexPriceKlines", "premiumIndex", "fundingRate", "fundingInfo", "ticker/24hr", "ticker/price", "ticker/bookTicker", "openInterest"]);

/** Signed v3 trading and account endpoints /aster-signed/* may reach. Transfers, withdrawals and agent changes are not here. */
export const SIGNED = new Set([
  "order", "batchOrders", "openOrder", "openOrders", "allOpenOrders", "allOrders", "countdownCancelAll",
  "leverage", "marginType", "positionMargin", "positionSide/dual", "multiAssetsMargin",
  "balance", "account", "positionRisk", "userTrades", "income", "leverageBracket", "commissionRate", "adlQuantile", "forceOrders", "listenKey",
]);

const DECIMAL = /^\d{1,30}(\.\d{1,30})?$/;
const SIG = /^0x[0-9a-fA-F]{130}$/;

/** The operator signer from ASTER_SIGNER_* (only when both are set and the key matches the address). */
export function envSigner(config: Config): Wallet | null {
  if (!config.asterSignerAddress || !config.asterSignerPrivateKey) return null;
  try {
    const w = new Wallet(config.asterSignerPrivateKey);
    return isAddress(config.asterSignerAddress) && w.address === getAddress(config.asterSignerAddress) ? w : null;
  } catch {
    return null;
  }
}

/** Request parameters as strings: query for GET/DELETE, JSON object body for POST/PUT. Null when malformed. */
export function signedParams(req: FastifyRequest): Record<string, string> | null {
  const out: Record<string, string> = {};
  if (req.method === "GET" || req.method === "DELETE") {
    const i = req.url.indexOf("?");
    const q = new URLSearchParams(i === -1 ? "" : req.url.slice(i + 1));
    for (const [k, v] of q) out[k] = v;
  } else {
    const b = req.body ?? {};
    if (typeof b !== "object" || Array.isArray(b)) return null;
    for (const [k, v] of Object.entries(b as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = String(v);
      else return null;
    }
  }
  const keys = Object.keys(out);
  if (keys.length > 30 || keys.some((k) => !/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(k)) || Object.values(out).some((v) => v.length > 2000)) return null;
  return out;
}

/** Registers the Aster market, signed, withdraw, top-up address and agent routes. */
export function asterRoutes(ctx: Ctx) {
  return (app: FastifyInstance, _o: unknown, done: (e?: Error) => void): void => {
    const net = ctx.config.asterNetwork;
    const host = ASTER_HOSTS[net];
    const { requireSession, hasFreshAuth } = makeGuards(ctx);
    const operator = envSigner(ctx.config);
    if ((ctx.config.asterSignerAddress || ctx.config.asterSignerPrivateKey) && !operator) app.log.warn("ASTER_SIGNER_ADDRESS and ASTER_SIGNER_PRIVATE_KEY do not match: operator signer disabled");

    // Market data: GET /api/aster-fapi/fapi/v{1,3}/<endpoint>
    cachedGetProxy(app, {
      prefix: "/aster-fapi",
      base: host.fapi,
      name: `aster:${net}`,
      allow: (p) => {
        const m = /^fapi\/v[13]\/(.+)$/.exec(p);
        return m?.[1] !== undefined && MARKET.has(m[1]);
      },
      ttl: (p) => (p.endsWith("exchangeInfo") ? CACHE_TTL.asterExchangeInfo : CACHE_TTL.asterMarket),
      headers: () => asterHeaders(net),
      fetch: ctx.fetch,
      cache: ctx.cache,
    });

    /** The agent that signs for `user`: the user's approved agent, else the operator signer, else null. */
    const signerFor = async (user: string): Promise<Wallet | null> => (await ctx.keystore.signer(user)) ?? operator;

    const signedCall = async (reply: FastifyReply, user: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, params: Record<string, string>) => {
      let signer: Wallet | null;
      try {
        signer = await signerFor(user);
      } catch (e) {
        if (e instanceof KeystoreUnavailable) {
          if (!operator) return reply.code(503).send({ error: "Aster trading is not available right now" });
          signer = operator;
        } else throw e;
      }
      if (!signer) return reply.code(409).send({ error: "approve an Aster agent first", agent: "required" });
      const taken = Object.keys(params).find((k) => RESERVED.has(k));
      if (taken) return reply.code(400).send({ error: `parameter "${taken}" is set by the signer` });
      const signed = await signAsterRequest({ params, user, signer, network: net });
      const headers = { ...asterHeaders(net), accept: "application/json" };
      // Signed calls are sent once and never cached (spec §2).
      const up =
        method === "GET" || method === "DELETE"
          ? await callUpstream(ctx.fetch, `${url}?${signed}`, { method, headers }, { retries: 0 })
          : await callUpstream(ctx.fetch, url, { method, headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: signed }, { retries: 0 });
      return sendUpstream(reply, up);
    };

    /** /api/aster-signed/fapi/v3/<endpoint>: signed as the session's wallet with its agent key. */
    const signedHandler = async (req: FastifyRequest, reply: FastifyReply) => {
      const user = req.session?.sub;
      if (!user) return reply.code(401).send({ error: "sign in again" });
      const m = /^fapi\/v3\/(.+)$/.exec((req.params as { "*": string })["*"]);
      if (!m?.[1] || !SIGNED.has(m[1])) return reply.code(404).send({ error: "not found" });
      const params = signedParams(req);
      if (!params) return reply.code(400).send({ error: "parameters must be simple values" });
      return signedCall(reply, user, req.method as "GET", `${host.fapi}/fapi/v3/${m[1]}`, params);
    };
    for (const method of ["GET", "POST", "PUT", "DELETE"] as const) app.route({ method, url: "/aster-signed/*", preHandler: requireSession, handler: signedHandler });

    /** POST /api/aster-withdraw: forwards a withdrawal the user signed in their own wallet (userSignature). */
    app.post("/aster-withdraw", { preHandler: requireSession }, async (req, reply) => {
      const user = req.session?.sub;
      if (!user) return reply.code(401).send({ error: "sign in again" });
      const b = (req.body ?? {}) as Record<string, unknown>;
      const s = (k: string) => (typeof b[k] === "string" || typeof b[k] === "number" ? String(b[k]) : "");
      const p = { chainId: s("chainId"), asset: s("asset"), amount: s("amount"), fee: s("fee"), receiver: s("receiver"), userNonce: s("userNonce"), userSignature: s("userSignature") };
      if (!/^\d{1,10}$/.test(p.chainId) || !/^[A-Z0-9]{2,12}$/.test(p.asset) || !DECIMAL.test(p.amount) || !DECIMAL.test(p.fee) || !isAddress(p.receiver) || !/^\d{1,25}$/.test(p.userNonce) || !SIG.test(p.userSignature)) {
        return reply.code(400).send({ error: "withdrawal fields are missing or malformed" });
      }
      const params: Record<string, string> = { ...p };
      if (s("signatureType")) params.signatureType = s("signatureType");
      return signedCall(reply, user, "POST", `${host.fapi}/fapi/v3/aster/user-withdraw`, params);
    });

    /** GET /api/aster-deposit-address?network=: the session wallet's Aster deposit address. */
    app.get("/aster-deposit-address", { preHandler: requireSession }, async (req, reply) => {
      const user = req.session?.sub;
      if (!user) return reply.code(401).send({ error: "sign in again" });
      const network = (req.query as { network?: unknown }).network;
      if (typeof network !== "string" || !/^[A-Z0-9]{2,12}$/.test(network)) return reply.code(400).send({ error: "network is required" });
      return signedCall(reply, user, "GET", `${host.sapi}/api/v3/aster/user-deposit-address`, { network });
    });

    /**
     * POST /api/aster-agent: creates a new agent key for the session wallet (pending until approved). Replacing an
     * agent that already exists needs a fresh wallet signature as well (closes SECURITY.md R-6).
     */
    app.post("/aster-agent", { preHandler: requireSession }, async (req, reply) => {
      const user = req.session?.sub;
      if (!user) return reply.code(401).send({ error: "sign in again" });
      let replacing: boolean;
      let agentAddress: string;
      try {
        replacing = (await ctx.keystore.info(user)) !== null;
        if (replacing && !(await hasFreshAuth(req))) return await reply.code(401).send({ error: "confirm with your wallet to replace your agent", freshAuth: "required" });
        agentAddress = await ctx.keystore.create(user);
      } catch (e) {
        if (e instanceof KeystoreUnavailable) return reply.code(503).send({ error: "agent storage is not available right now" });
        throw e;
      }
      return { agentAddress, status: "pending" };
    });

    /** GET /api/aster-agent: the session wallet's agent address and status. */
    app.get("/aster-agent", { preHandler: requireSession }, async (req, reply) => {
      const user = req.session?.sub;
      if (!user) return reply.code(401).send({ error: "sign in again" });
      try {
        return (await ctx.keystore.info(user)) ?? { agent: null, status: "none" };
      } catch (e) {
        if (e instanceof KeystoreUnavailable) return reply.code(503).send({ error: "agent storage is not available right now" });
        throw e;
      }
    });

    /**
     * POST /api/aster-agent/approve: forwards the user's one-time EIP-712 approval of their pending agent to Aster
     * (registerAndApproveAgent). The user's signature covers every field, so nothing here can change them.
     */
    app.post("/aster-agent/approve", { preHandler: requireSession }, async (req, reply) => {
      const user = req.session?.sub;
      if (!user) return reply.code(401).send({ error: "sign in again" });
      const b = (req.body ?? {}) as Record<string, unknown>;
      // Aster rebuilds the signed text from the form fields in the order they arrive, so they go in the documented
      // order: user, nonce, agentName, agentAddress, expired, signatureChainId, canSpotTrade, canPerpTrade,
      // canWithdraw, ipWhitelist (checked on Aster's testnet; any other order fails the signature check).
      const order = ["nonce", "agentName", "agentAddress", "expired", "signatureChainId", "canSpotTrade", "canPerpTrade", "canWithdraw", "ipWhitelist", "signature", "agentCode"];
      const optional = ["ipWhitelist", "agentCode"];
      const params: Record<string, string> = { user };
      for (const k of order) {
        const v = b[k];
        if (v === undefined && optional.includes(k)) continue;
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") return reply.code(400).send({ error: `${k} is required` });
        params[k] = String(v);
      }
      if (!isAddress(params.agentAddress) || !SIG.test(params.signature ?? "")) return reply.code(400).send({ error: "agentAddress and signature are required" });
      // the server holds this key, so it may trade but never withdraw (SECURITY.md R-3)
      if (params.canWithdraw !== "false") return reply.code(400).send({ error: "the agent cannot be given withdraw rights" });
      let info;
      try {
        info = await ctx.keystore.info(user);
      } catch (e) {
        if (e instanceof KeystoreUnavailable) return reply.code(503).send({ error: "agent storage is not available right now" });
        throw e;
      }
      if (!info || getAddress(info.agent) !== getAddress(params.agentAddress)) return reply.code(409).send({ error: "that agent was not created for this wallet" });
      const up = await callUpstream(ctx.fetch, `${host.fapi}/fapi/v3/registerAndApproveAgent`, {
        method: "POST",
        headers: { ...asterHeaders(net), accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params).toString(),
      }, { retries: 0 });
      let ok = up.status >= 200 && up.status < 300;
      if (ok) {
        try {
          const j = JSON.parse(up.body) as { code?: unknown };
          if (typeof j.code === "number" && j.code !== 200 && j.code !== 0) ok = false;
        } catch {
          ok = false;
        }
      }
      if (ok) await ctx.keystore.activate(user, params.agentAddress);
      return sendUpstream(reply, up);
    });

    /** POST /api/aster-tpsl-watch: stub (spec §4.1, §14). The TP/SL watcher runs in the browser today. */
    app.post("/aster-tpsl-watch", (_req, reply) => reply.code(501).send({ error: "not built yet: TP/SL watching runs in the browser tab (spec §14)" }));

    done();
  };
}
