/**
 * A small HTTP and WebSocket client for the check scripts (deploy check, testnet end to end). Talks to a running
 * backend exactly like the frontend would. Never prints a token or a key.
 */
import type { BaseWallet } from "ethers";
import WebSocket from "ws";

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- a typed view of the parsed body
export type Res = { status: number; text: string; json: <T = Record<string, unknown>>() => T; headers: Headers };

export function client(base: string, extraHeaders: Record<string, string> = {}) {
  const call = async (method: string, path: string, o: { body?: unknown; token?: string; headers?: Record<string, string>; raw?: string } = {}): Promise<Res> => {
    const headers: Record<string, string> = { ...extraHeaders, ...o.headers };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    let body: string | undefined;
    if (o.raw !== undefined) body = o.raw;
    else if (o.body !== undefined) {
      body = JSON.stringify(o.body);
      headers["content-type"] = "application/json";
    }
    const r = await fetch(`${base}${path}`, { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(30_000) });
    const text = await r.text();
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- a typed view of the parsed body
    return { status: r.status, text, headers: r.headers, json: <T,>() => JSON.parse(text) as T };
  };

  /** Opens a WebSocket, sends `send`, resolves with the first message `want` accepts (or a failure after `ms`). */
  const ws = (path: string, send: unknown[], want: (m: Record<string, unknown>) => boolean, ms = 25_000): Promise<{ ok: boolean; detail: string }> =>
    new Promise((resolve) => {
      const s = new WebSocket(`${base.replace(/^http/, "ws")}${path}`, { headers: extraHeaders });
      const timer = setTimeout(() => {
        s.terminate();
        resolve({ ok: false, detail: `no data within ${String(ms / 1000)} s` });
      }, ms);
      s.on("open", () => {
        for (const m of send) s.send(JSON.stringify(m));
      });
      s.on("message", (d: Buffer) => {
        let m: Record<string, unknown>;
        try {
          m = JSON.parse(d.toString()) as Record<string, unknown>;
        } catch {
          return;
        }
        if (want(m)) {
          clearTimeout(timer);
          s.close();
          resolve({ ok: true, detail: `first data: ${JSON.stringify(m).slice(0, 70)}` });
        }
      });
      s.on("error", (e) => {
        clearTimeout(timer);
        resolve({ ok: false, detail: e.message });
      });
    });

  /** SIWE sign-in with `wallet`; gives the session token. */
  const signIn = async (wallet: BaseWallet, chainId = 42161): Promise<string> => {
    const n = await call("GET", "/api/auth/nonce");
    if (n.status !== 200) throw new Error(`nonce ${String(n.status)}`);
    const { nonce, domain, uri } = n.json<{ nonce: string; domain: string; uri: string }>();
    const message = `${domain} wants you to sign in with your Ethereum account:\n${wallet.address}\n\nSign in to EDGER ONE\n\nURI: ${uri}\nVersion: 1\nChain ID: ${String(chainId)}\nNonce: ${nonce}\nIssued At: ${new Date().toISOString()}`;
    const v = await call("POST", "/api/auth/verify", { body: { message, signature: await wallet.signMessage(message) } });
    if (v.status !== 200) throw new Error(`verify ${String(v.status)}: ${v.text.slice(0, 120)}`);
    return v.json<{ token: string }>().token;
  };

  /** Signs the fresh-auth challenge for this session. */
  const freshAuth = async (wallet: BaseWallet, token: string): Promise<number> => {
    const ch = (await call("POST", "/api/auth/fresh/challenge", { token })).json<{ domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; message: { nonce: string } & Record<string, unknown> }>();
    const signature = await wallet.signTypedData(ch.domain, ch.types, ch.message);
    return (await call("POST", "/api/auth/fresh", { token, body: { nonce: ch.message.nonce, signature } })).status;
  };

  return { call, ws, signIn, freshAuth, get: (p: string, token?: string) => call("GET", p, token ? { token } : {}) };
}

export type Check = { name: string; ok: boolean; detail: string; ms: number };

/** Runs named checks in order and records PASS/FAIL lines. */
export function recorder(print = true) {
  const checks: Check[] = [];
  const check = async (name: string, run: () => Promise<{ ok: boolean; detail: string }>): Promise<boolean> => {
    const t = Date.now();
    let r: { ok: boolean; detail: string };
    try {
      r = await run();
    } catch (e) {
      r = { ok: false, detail: (e as Error).message };
    }
    checks.push({ name, ...r, ms: Date.now() - t });
    if (print) process.stdout.write(`${r.ok ? "PASS" : "FAIL"}  ${name}: ${r.detail}\n`);
    return r.ok;
  };
  const skip = (name: string, why: string) => {
    checks.push({ name, ok: true, detail: `SKIPPED: ${why}`, ms: 0 });
    if (print) process.stdout.write(`SKIP  ${name}: ${why}\n`);
  };
  return { checks, check, skip, passed: () => checks.filter((c) => c.ok).length, failed: () => checks.filter((c) => !c.ok) };
}
