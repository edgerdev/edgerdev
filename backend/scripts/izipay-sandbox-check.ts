/**
 * izipay sandbox check (Build 5, SPEC_NOTES N-065): one run against izipay's sandbox with the keys in backend/.env.
 *
 *   npm run izipay:sandbox-check            uses IZIPAY_API_KEY (must be izpk_test_), IZIPAY_API_SECRET if set
 *   npm run izipay:sandbox-check -- --mock  the same steps against the in-process simulator (no keys, no network)
 *
 * Steps: health, pricing, issue a test card (paid by /sandbox/confirm), top it up $5 (confirmed the same way),
 * read it, freeze, unfreeze, a sandbox purchase, read transactions, arm the phone wallet (the sandbox answers 403
 * SANDBOX_NOT_AVAILABLE, then a wallet_provision code is sent with /sandbox/otp), return the balance. Each run uses one of the
 * sandbox's 10 test cards and about 25 of its 60 requests a minute.
 *
 * Card type: IZIPAY_CARD_TYPE (default mastercard_online, SPEC_NOTES N-079). To see whether izipay reopened the Apple
 * Pay type, run it with IZIPAY_CARD_TYPE=mastercard_applepay: a 403 CARD_TYPE_UNAVAILABLE is BLOCKED on izipay and the
 * check goes on with mastercard_online.
 *
 * Every step ends PASS, BLOCKED (izipay: the account or the sandbox does not offer it; izipay's code is shown) or
 * FAIL (our side). The run fails only on a FAIL.
 *
 * Read-only output: step names, statuses, counts and amounts. Never prints a key, a secret, a card number, a CVV,
 * a code or a response body. Refuses a live key. Registers no webhook. Moves no real money: sandbox only.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { ProviderRefused } from "../src/card/adapter.js";
import { DEFAULT_CARD_TYPE, IZIPAY_BASE_URL, MASTERCARD_TYPES, PHONE_WALLET_CARD_TYPE, centsToUsd, type IzipayCardType } from "../src/card/izipay-api.js";
import { IzipayClient } from "../src/card/izipay-client.js";
import { MOCK_API_KEY, MOCK_API_SECRET, MockIzipay } from "../src/card/mock-provider.js";

const mock = process.argv.includes("--mock");
const key = mock ? MOCK_API_KEY : (process.env.IZIPAY_API_KEY ?? "").trim();
const secret = mock ? MOCK_API_SECRET : (process.env.IZIPAY_API_SECRET ?? "").trim();

if (!mock) {
  if (!key) fatal("IZIPAY_API_KEY is empty in backend/.env. Save the keys first (docs/TESTNET.md, izipay sandbox box).");
  if (!key.startsWith("izpk_test_")) fatal("IZIPAY_API_KEY is not a sandbox key (izpk_test_). This check only runs on the sandbox.");
  if (secret && !secret.startsWith("izps_")) fatal("IZIPAY_API_SECRET does not look like an izipay signing secret (izps_).");
  const base = process.env.IZIPAY_BASE_URL?.trim();
  if (base && base !== IZIPAY_BASE_URL) fatal(`IZIPAY_BASE_URL must be ${IZIPAY_BASE_URL} (or empty).`);
}
const typeEnv = (process.env.IZIPAY_CARD_TYPE ?? "").trim();
if (typeEnv && !(MASTERCARD_TYPES as readonly string[]).includes(typeEnv)) fatal(`IZIPAY_CARD_TYPE must be one of ${MASTERCARD_TYPES.join(", ")}`);
/** izipay error codes that mean "not offered by izipay here", not a fault on our side. */
const BLOCKED_CODES = new Set(["CARD_TYPE_UNAVAILABLE", "SANDBOX_NOT_AVAILABLE"]);

function fatal(msg: string): never {
  process.stderr.write(`STOP: ${msg}\n`);
  process.exit(2);
}

const out = (line: string) => process.stdout.write(`${line}\n`);
// the simulator closes the Apple Pay type as izipay did, so --mock shows the same blocked step
const sim = mock ? new MockIzipay({ webhookSecret: "sandbox-check-local-only", deliver: () => Promise.resolve(), now: Date.now, closedCardTypes: ["mastercard_applepay"] }) : null;
const makeClient = (cardType: IzipayCardType) =>
  new IzipayClient({
    mode: mock ? "mock" : "sandbox",
    baseUrl: IZIPAY_BASE_URL,
    apiKey: key,
    ...(secret ? { apiSecret: secret } : {}),
    fetch: sim ? sim.fetch : (url, init) => fetch(url, init),
    now: Date.now,
    timeoutMs: 20_000,
    cardType,
  });
let client = makeClient((typeEnv || DEFAULT_CARD_TYPE) as IzipayCardType);

type Outcome = "PASS" | "BLOCKED" | "FAIL";
const results: { step: string; outcome: Outcome; detail: string }[] = [];
class Blocked extends Error {}
const runId = randomBytes(4).toString("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One step; an error prints only its class and izipay's error code, never a body. */
async function step(name: string, fn: () => Promise<string>): Promise<Outcome> {
  let outcome: Outcome = "PASS";
  let detail: string;
  try {
    detail = await fn();
  } catch (e) {
    const code = e instanceof ProviderRefused ? e.code : "";
    if (e instanceof Blocked) {
      outcome = "BLOCKED";
      detail = e.message;
    } else if (BLOCKED_CODES.has(code)) {
      outcome = "BLOCKED";
      detail = `izipay ${(e as Error).message.replace(/^izipay /, "")}`;
    } else {
      outcome = "FAIL";
      detail = `${(e as Error).name}${code ? ` ${code}` : ""}: ${(e as Error).message.replace(/izp[ks]_\w+/g, "[key]")}`;
    }
  }
  results.push({ step: name, outcome, detail });
  out(`${outcome.padEnd(7)} ${name}: ${detail}`);
  return outcome;
}

/** Waits for `check` to be true, up to `ms` (izipay's sandbox confirms within seconds). */
async function until(check: () => Promise<boolean>, ms = 60_000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await sleep(mock ? 10 : 3000);
  }
}

out(`izipay ${mock ? "simulator (no network)" : "sandbox"} check, run ${runId}, request signing ${secret ? "on" : "off"}`);

let cardId = "";
await step("health", async () => ((await client.health()) ? "ok" : "not ok"));
await step("pricing (GET /balance)", async () => {
  const p = await client.getPricing();
  const fee = p.topupFee;
  const nets = Object.entries(fee?.networkFeeUsdCents ?? {}).map(([n, c]) => `${n} $${centsToUsd(c)}`);
  return `${client.cardType} card $${centsToUsd(p.products[0]?.issueFeeUsdCents ?? 0)}, top-up ${fee?.commissionPct ?? "?"}% + network fee (${nets.join(", ")})`;
});

const issueStep = () => step(`issue a test card (${client.cardType}, paid in USDT TRC-20)`, async () => {
  const r = await client.createCard({ holderRef: `sandbox-check-${runId}`, product: "mastercard", email: `sandbox-check-${runId}@example.com`, cardholderName: "Sandbox Check", finish: "black" }, `sandbox-check-issue-${runId}`);
  cardId = r.providerCardId;
  await client.sandboxConfirm(r.invoice.paymentId);
  const ok = await until(async () => (await client.cardStatus(cardId)).issueStatus === "issued");
  if (!ok) throw new Error("the card was not issued within 60 seconds");
  return `issued, payment of ${r.invoice.payAmount} ${r.invoice.payCurrency} confirmed by /sandbox/confirm`;
});
let issueOutcome = await issueStep();
if (issueOutcome === "BLOCKED" && client.cardType !== "mastercard_online") {
  // the spec says Mastercard (§3): go on with the plain virtual Mastercard, never Visa (SPEC_NOTES N-079)
  client = makeClient("mastercard_online");
  issueOutcome = await issueStep();
}
const issued = issueOutcome === "PASS";

if (issued) {
  // izipay's sandbox charges top-ups to the account's test balance (free test dollars, SPEC_NOTES N-081)
  await step("add $20 of test USD to the sandbox balance (POST /sandbox/fund)", async () => {
    const r = await client.sandboxPost("/sandbox/fund", { amount_usd: 20 });
    return `test balance now $${r.balance_usd ?? "?"}`;
  });
  await step("top up $5 (USDT TRC-20)", async () => {
    const t = await client.reloadCard(cardId, 500, `sandbox-check-topup-${runId}`, "trc20");
    let how: string;
    if (t.invoice === null) how = "izipay's sandbox took it from the test balance (it gives no USDT invoice for top-ups)";
    else {
      if (t.invoice.paymentId === t.providerRef) throw new Error("izipay gave no payment_id for the top-up (question for izipay)");
      await client.sandboxConfirm(t.invoice.paymentId);
      how = "payment confirmed by /sandbox/confirm";
    }
    const ok = await until(async () => (await client.topupStatus(t.providerRef)) === "credited");
    if (!ok) throw new Error(`top-up status stayed ${await client.topupStatus(t.providerRef)}`);
    return `credited; ${how}`;
  });
  await step("read the card (no number or CVV read)", async () => {
    const s = await client.cardStatus(cardId);
    return `status ${s.issueStatus}, ends ${s.last4 ?? "?"}, balance $${centsToUsd(s.balanceUsdCents ?? 0)}, frozen ${String(s.frozen)}`;
  });
  await step("freeze", async () => {
    await client.freezeCard(cardId);
    return `done, frozen now ${String((await client.cardStatus(cardId)).frozen)} (izipay's sandbox may leave this unchanged)`;
  });
  await step("unfreeze", async () => {
    await client.unfreezeCard(cardId);
    return `done, frozen now ${String((await client.cardStatus(cardId)).frozen)}`;
  });
  await step("a $1 sandbox purchase (POST /sandbox/transaction)", async () => {
    const r = await client.sandboxPost("/sandbox/transaction", { card_id: cardId, amount: 1, merchant: "Sandbox check" });
    return `status ${r.status ?? "?"}${r.decline_reason ? `, declined: ${r.decline_reason}` : ""}`;
  });
  await step("read transactions", async () => {
    const list = await client.listTransactions(cardId, null);
    return `${String(list.length)} transaction(s): ${list.map((x) => `${x.direction} $${centsToUsd(x.amountCents)} ${x.status}`).join(", ") || "none yet"}`;
  });
  await step("arm the phone wallet (POST /cards/{id}/apple-pay-code)", async () => {
    if (client.cardType !== PHONE_WALLET_CARD_TYPE) throw new Blocked(`needs card type ${PHONE_WALLET_CARD_TYPE}, which izipay closed (403 CARD_TYPE_UNAVAILABLE); not asked for this ${client.cardType} card`);
    await client.provisionAppleGoogleWallet(cardId);
    return "armed for 10 minutes";
  });
  await step("send a wallet code (POST /sandbox/otp, kind wallet_provision)", async () => {
    const r = await client.sandboxPost("/sandbox/otp", { card_id: cardId, kind: "wallet_provision" });
    return `${r.status ?? "sent"} (izipay sends the code to the registered webhook, if one is registered)`;
  });
  await step("return the balance (POST /cards/{id}/return, then freeze)", async () => {
    const r = await client.refundUnused(cardId, `sandbox-check-return-${runId}`);
    return `${r.amountReturnedCents === null ? "amount not given" : `$${centsToUsd(r.amountReturnedCents)}`} back in the izipay account balance${r.pendingReview ? " (held for review)" : ""}`;
  });
}

const count = (o: Outcome) => results.filter((r) => r.outcome === o).length;
out(`\n${String(count("PASS"))} of ${String(results.length)} steps passed; ${String(count("BLOCKED"))} blocked on izipay; ${String(count("FAIL"))} failed on our side.`);
process.exit(count("FAIL") ? 1 : 0);
