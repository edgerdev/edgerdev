/**
 * izipay sandbox webhook (Build 7, SPEC_NOTES N-081): registers our inbox with izipay using the sandbox key.
 *
 *   npm run izipay:webhook -- register https://<name>.trycloudflare.com   (Terminal window 1, in backend/)
 *   npm run izipay:webhook -- list
 *   npm run izipay:webhook -- disable-all
 *
 * register: disables our older webhooks (a quick tunnel gets a new address on every start; the sandbox allows 3
 * webhooks), registers `<address>/v1/webhooks/izipay` for card and top-up events, and saves izipay's signing
 * secret as IZIPAY_WEBHOOK_SECRET (and the address as IZIPAY_WEBHOOK_URL) in backend/.env. The secret is shown by
 * izipay only once and is never printed here. Sandbox keys only (izpk_test_): a live webhook is a launch step.
 */
import "dotenv/config";
import { IZIPAY_BASE_URL } from "../src/card/izipay-api.js";
import { IzipayClient } from "../src/card/izipay-client.js";
import { IZIPAY_WEBHOOK_PATH } from "../src/card/plane.js";
import { saveEnv } from "./lib/env-file.js";

/** The events our inbox handles (spec §8 allowlist plus N-067); izipay's masks. */
const WEBHOOK_EVENTS = ["card.*", "topup.*"] as const;

const [cmd, arg] = process.argv.slice(2);
const key = (process.env.IZIPAY_API_KEY ?? "").trim();
const secret = (process.env.IZIPAY_API_SECRET ?? "").trim();
function stop(msg: string): never {
  process.stderr.write(`STOP: ${msg}\n`);
  process.exit(2);
}
if (!key.startsWith("izpk_test_")) stop("IZIPAY_API_KEY in backend/.env is not a sandbox key (izpk_test_).");
const client = new IzipayClient({ mode: "sandbox", baseUrl: IZIPAY_BASE_URL, apiKey: key, ...(secret ? { apiSecret: secret } : {}), fetch: (u, i) => fetch(u, i), now: Date.now, timeoutMs: 20_000 });
const ours = (url: string) => url.endsWith(IZIPAY_WEBHOOK_PATH);

if (cmd === "list") {
  const list = await client.listWebhooks();
  for (const w of list) process.stdout.write(`${w.id}  ${w.active ? "active  " : "disabled"}  ${w.url}  ${w.events.join(",")}\n`);
  process.stdout.write(`${String(list.length)} webhook(s)\n`);
} else if (cmd === "disable-all") {
  let n = 0;
  for (const w of await client.listWebhooks())
    if (w.active && ours(w.url)) {
      await client.disableWebhook(w.id);
      n++;
    }
  process.stdout.write(`disabled ${String(n)} webhook(s)\n`);
} else if (cmd === "register") {
  let base: URL;
  try {
    base = new URL((arg ?? "").replace(/\/+$/, ""));
  } catch {
    stop("give the tunnel address, e.g. https://example-name.trycloudflare.com");
  }
  if (base.protocol !== "https:" || base.search || base.hash || (base.pathname !== "/" && base.pathname !== IZIPAY_WEBHOOK_PATH)) stop("the address must be https with no path, query or #");
  const url = `${base.origin}${IZIPAY_WEBHOOK_PATH}`;
  const health = await fetch(`${base.origin}/health`, { signal: AbortSignal.timeout(15_000) }).then((r) => r.status).catch(() => 0);
  if (health !== 200) process.stdout.write(`note: ${base.origin}/health did not answer 200 (the backend is not running yet); registering anyway\n`);
  let off = 0;
  for (const w of await client.listWebhooks())
    if (w.active && ours(w.url)) {
      await client.disableWebhook(w.id);
      off++;
    }
  const r = await client.registerWebhook(url, WEBHOOK_EVENTS);
  saveEnv(".env", { IZIPAY_WEBHOOK_SECRET: r.signingSecret, IZIPAY_WEBHOOK_URL: url });
  const short = r.signingSecret.length < 32;
  process.stdout.write(`registered webhook ${r.id} for ${url} (events ${WEBHOOK_EVENTS.join(", ")}); disabled ${String(off)} older\n`);
  process.stdout.write(`saved in backend/.env: IZIPAY_WEBHOOK_SECRET (not shown), IZIPAY_WEBHOOK_URL\n`);
  if (short) process.stdout.write("WARNING: izipay's signing secret is shorter than 32 characters; the server would ignore it. Tell the dev.\n");
  process.stdout.write("Restart the backend so it reads the new secret.\n");
} else {
  stop("usage: npm run izipay:webhook -- register <https tunnel address> | list | disable-all");
}
