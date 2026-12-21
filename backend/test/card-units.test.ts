/** Card-plane pure parts: status rule (fuzzed, full table), lossless JSON, input rules, crypto, isolation, client. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assertCardIsolation, LiveWritesOff, ProviderBusy, ProviderRefused, ProviderUnavailable, providerClient, type CardProvider } from "../src/card/adapter.js";
import { cardCrypto } from "../src/card/crypto.js";
import { OP_STATUSES, type OpStatus } from "../src/card/db.js";
import { cleanCardholderName, cleanEmail, isAllowedInvoiceUrl } from "../src/card/input.js";
import { asDecimalString, field, JsonNumber, parseLossless, strField } from "../src/card/lossless-json.js";
import { IzipayClient, type HttpFetch } from "../src/card/izipay-client.js";
import { IZIPAY_BASE_URL } from "../src/card/izipay-api.js";
import { MOCK_API_KEY, MOCK_API_SECRET, MockIzipay } from "../src/card/mock-provider.js";
import { RELAY_ORIGINS, targetAllowed, TRON_CHAIN_ID, validSender, validTxHash } from "../src/card/relay-client.js";
import { compareDecimal } from "../src/card/service.js";
import { canAdvance, TERMINAL } from "../src/card/status.js";
import { CARD_TIMERS, loadConfig } from "../src/config.js";

const EARLY: OpStatus[] = ["created", "submitting", "awaiting_payment", "expired"];

describe("status advancement (spec §5), every pair and fuzzed", () => {
  it("matches the spec rule on all 8 x 8 x 2 inputs", () => {
    for (const from of OP_STATUSES)
      for (const to of OP_STATUSES)
        for (const auth of [true, false]) {
          let expected: boolean;
          if (from === to) expected = false;
          else if (from === "completed") expected = false;
          else if (from === "failed") expected = to === "processing" && auth;
          else if ((from === "processing" || from === "review") && EARLY.includes(to)) expected = false;
          else expected = true;
          expect(canAdvance(from, to, auth), `${from} -> ${to} (${String(auth)})`).toBe(expected);
        }
  });

  it("random walks: completed is sticky, failed leaves only to processing on authoritative progress, processing/review never regress", () => {
    const status = fc.constantFrom(...OP_STATUSES);
    fc.assert(
      fc.property(status, fc.array(fc.tuple(status, fc.boolean()), { maxLength: 60 }), (start, steps) => {
        let cur = start;
        let reachedProcessingOrReview = cur === "processing" || cur === "review";
        for (const [to, auth] of steps) {
          const before = cur;
          if (canAdvance(cur, to, auth)) cur = to;
          if (before === "completed") expect(cur).toBe("completed");
          if (before === "failed" && cur !== "failed") {
            expect(cur).toBe("processing");
            expect(auth).toBe(true);
          }
          if ((before === "processing" || before === "review") && cur !== before) expect(EARLY).not.toContain(cur);
          if (cur === "processing" || cur === "review") reachedProcessingOrReview = true;
          if (reachedProcessingOrReview && before !== "failed") expect(EARLY.includes(cur) && (before === "processing" || before === "review")).toBe(false);
        }
      }),
      { numRuns: 5000 },
    );
  });

  it("terminal set is completed, failed, expired", () => {
    expect([...TERMINAL].sort()).toEqual(["completed", "expired", "failed"]);
  });
});

describe("lossless JSON (spec §7 step 3)", () => {
  it("keeps every number's exact text", () => {
    const v = parseLossless('{"pay_amount": 12.345678901234567890123, "n": -0.5e-7, "big": 123456789012345678901234567890}');
    expect(field(v, "pay_amount")).toEqual(new JsonNumber("12.345678901234567890123"));
    expect(asDecimalString(field(v, "pay_amount"))).toBe("12.345678901234567890123");
    expect((field(v, "big") as JsonNumber).text).toBe("123456789012345678901234567890");
    expect(asDecimalString(field(v, "n"))).toBeNull();
    expect(JSON.stringify(v)).toContain('"12.345678901234567890123"');
  });

  it("agrees with JSON.parse on everything else and rejects what it rejects", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (j) => {
        const text = JSON.stringify(j);
        const plain = (x: unknown): unknown => (x instanceof JsonNumber ? Number(x.text) : Array.isArray(x) ? x.map(plain) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, plain(y)])) : x);
        expect(plain(parseLossless(text))).toEqual(JSON.parse(text));
      }),
      { numRuns: 500 },
    );
    for (const bad of ["", "{", '{"a":1,}', "[1 2]", "01", "1.", '"\\x"', '{"a":1,"a":2}', "nul", '"a\u0001"', "[1] x", "{1:2}", "-", "1e", '"\\u12G4"'])
      expect(() => parseLossless(bad), bad).toThrow(SyntaxError);
    expect(() => parseLossless("[".repeat(70) + "]".repeat(70))).toThrow(/deep/);
    expect(parseLossless('"\\u0041\\n\\t\\"\\\\\\/\\b\\f\\r"')).toBe('A\n\t"\\/\b\f\r');
    expect(parseLossless("[true,false,null,{}, []]")).toEqual([true, false, null, {}, []]);
    expect(strField(parseLossless('{"a":1}'), "a")).toBeUndefined();
    expect(field(null, "a")).toBeUndefined();
    expect(asDecimalString("10.50")).toBe("10.50");
  });

  it("compares decimal strings without floats", () => {
    expect(compareDecimal("10.000000000000000001", "10")).toBe(1);
    expect(compareDecimal("9.99", "10.00")).toBe(-1);
    expect(compareDecimal("010.10", "10.1")).toBe(0);
    expect(compareDecimal("100", "99.999")).toBe(1);
    expect(compareDecimal("1.5", "1.49")).toBe(1);
  });
});

describe("input rules (spec §8)", () => {
  it("invoice URLs: https only, no userinfo, izipay.me or nowpayments.io only", () => {
    for (const ok of ["https://izipay.me/i/1", "https://pay.izipay.me/x?y=1", "https://nowpayments.io/payment/?iid=5", "https://sub.nowpayments.io/a"]) expect(isAllowedInvoiceUrl(ok), ok).toBe(true);
    for (const bad of ["http://izipay.me/i", "https://user:pw@izipay.me/", "https://user@izipay.me/", "https://izipay.me.evil.com/", "https://evilizipay.me/", "https://izipay.me:8443/", "javascript:alert(1)", "https://nowpayments.io.example/", "//izipay.me/x", 5, "https://" + "a".repeat(2050)])
      expect(isAllowedInvoiceUrl(bad), String(bad)).toBe(false);
  });

  it("cardholder name and email are bounded and class-checked", () => {
    expect(cleanCardholderName("  Ada   Lovelace ")).toBe("Ada Lovelace");
    expect(cleanCardholderName("José O'Neil-Díaz")).toBe("José O'Neil-Díaz");
    for (const bad of ["", "A", "12", "Ada<script>", "Ada​L", "Ada\nL", "x".repeat(27), 7, "...."]) expect(cleanCardholderName(bad), String(bad)).toBeNull();
    expect(cleanEmail(" Ada@Example.COM ")).toBe("ada@example.com");
    for (const bad of ["a@b", "no-at.example.com", "a@@b.com", "a b@c.com", `${"a".repeat(65)}@b.com`, null]) expect(cleanEmail(bad), String(bad)).toBeNull();
  });

  it("Relay origins: USDT on TRON by default, USDT/USDC on EVM chains (N-019)", () => {
    expect(RELAY_ORIGINS[TRON_CHAIN_ID]).toEqual(["USDT"]);
    expect(RELAY_ORIGINS[42161]).toEqual(["USDT", "USDC"]);
    expect(validSender(TRON_CHAIN_ID, "TJYeasTPa6gpEEfYqP8qgEMmeU1vC8P3iJ")).toBe(true);
    expect(validSender(TRON_CHAIN_ID, "0x" + "1".repeat(40))).toBe(false);
    expect(validSender(1, "0x" + "a".repeat(40))).toBe(true);
    expect(validTxHash(1, "0x" + "a".repeat(64))).toBe(true);
    expect(validTxHash(1, "a".repeat(64))).toBe(false);
    expect(targetAllowed(["0xAbC0000000000000000000000000000000000001"], "0xabc0000000000000000000000000000000000001")).toBe(true);
    expect(targetAllowed(["TAbc"], "tabc")).toBe(false);
  });
});

describe("card data crypto", () => {
  it("seals with AES-GCM bound to its place", () => {
    const c = cardCrypto("k".repeat(32));
    const blob = c.seal("123456", "cards:applepay:code:s:1");
    expect(blob.toString("utf8")).not.toContain("123456");
    expect(c.open(blob, "cards:applepay:code:s:1").toString()).toBe("123456");
    expect(() => c.open(blob, "cards:applepay:code:s:2")).toThrow();
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    expect(() => c.open(tampered, "cards:applepay:code:s:1")).toThrow();
    expect(() => c.open(Buffer.alloc(10), "x")).toThrow(/sealed/);
    expect(() => cardCrypto("")).toThrow();
    expect(cardCrypto("k".repeat(32)).seal("a", "x").equals(c.seal("a", "x"))).toBe(false);
  });
});

describe("live/mock isolation at boot (spec §8)", () => {
  // IZIPAY_MODE follows NETWORK_MODE since Build 4 (N-059)
  const cfg = (env: Record<string, string>) => {
    const { IZIPAY_MODE, ...rest } = env;
    return loadConfig({ NODE_ENV: "test", ...rest, ...(IZIPAY_MODE === "live" ? { NETWORK_MODE: "live" } : {}) });
  };
  it("a live key only runs in live mode", () => {
    expect(() => assertCardIsolation(cfg({ IZIPAY_API_KEY: "izpk_live_abc" }))).toThrow(/live key/);
    expect(() => assertCardIsolation(cfg({ IZIPAY_MODE: "mock", IZIPAY_API_KEY: "izpk_live_abc" }))).toThrow(/live key/);
    expect(() => assertCardIsolation(cfg({ IZIPAY_MODE: "live", IZIPAY_API_KEY: "izpk_live_abc" }))).not.toThrow();
  });
  it("live mode refuses a non-live key; mock mode refuses IZIPAY_LIVE_WRITES", () => {
    expect(() => assertCardIsolation(cfg({ IZIPAY_MODE: "live", IZIPAY_API_KEY: "izpk_test_abc" }))).toThrow(/not a live key/);
    expect(() => assertCardIsolation(cfg({ IZIPAY_LIVE_WRITES: "true" }))).toThrow(/mock/);
    expect(() => assertCardIsolation(cfg({}))).not.toThrow();
  });
  it("the server refuses to boot on a bad mix", async () => {
    const { makeApp } = await import("./helpers.js");
    await expect(makeApp({ IZIPAY_API_KEY: "izpk_live_abc" })).rejects.toThrow(/refusing to start/);
  });
  it("the mock has no network code at all, so mock mode cannot reach a real provider", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/card/mock-provider.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\bfetch\(|node:https?|node:net|undici|axios|XMLHttpRequest|WebSocket/);
  });
  it("defaults are the spec's timer values", () => {
    expect(CARD_TIMERS).toMatchObject({ reconcileIntervalMs: 10_000, txVisibleWaitMs: 60_000, submittedTimeoutMs: 600_000, processingGraceMs: 1_800_000, applePayWindowSec: 600, otpTtlSec: 600 });
  });
});

describe("provider client: idempotency, retries, budget, live-write guard (spec §4.2, §8, §9)", () => {
  const base = () => {
    const sim = new MockIzipay({ webhookSecret: "s".repeat(32), deliver: () => Promise.resolve(), now: Date.now, ratePerMin: 1000 });
    return new IzipayClient({ mode: "mock", baseUrl: IZIPAY_BASE_URL, apiKey: MOCK_API_KEY, apiSecret: MOCK_API_SECRET, fetch: sim.fetch, now: Date.now });
  };
  const opts = { mode: "mock" as const, liveWrites: false, budgetPerMin: 5, now: Date.now, sleep: () => Promise.resolve(), backoffMs: 1 };

  it("the same idempotency key gives the same card, never a second one", async () => {
    const m = base();
    const c = providerClient(m, opts);
    const input = { holderRef: "h", product: "mastercard", email: "a@b.co", cardholderName: "Ada", finish: "titanium" };
    const a = await c.createCard(input, "op-1");
    const b = await c.createCard(input, "op-1");
    expect(b.providerCardId).toBe(a.providerCardId);
    expect((await c.createCard(input, "op-2")).providerCardId).not.toBe(a.providerCardId);
    await expect(m.createCard(input, "")).rejects.toBeInstanceOf(ProviderRefused);
  });

  it("retries an unavailable provider with backoff, then gives up; refusals are not retried", async () => {
    let calls = 0;
    const waits: number[] = [];
    const flaky = Object.assign(Object.create(base()) as CardProvider, {
      getPricing: () => {
        calls++;
        return calls < 3 ? Promise.reject(new ProviderUnavailable("down")) : Promise.resolve({ products: [], minTopupUsdCents: 1, maxTopupUsdCents: 2, maxCardBalanceUsdCents: 3 });
      },
      getCardBalance: () => {
        calls++;
        return Promise.reject(new ProviderRefused("no"));
      },
    });
    const c = providerClient(flaky, { ...opts, budgetPerMin: 100, sleep: (ms) => (waits.push(ms), Promise.resolve()) });
    await expect(c.getPricing()).resolves.toBeTruthy();
    expect(waits).toEqual([1, 2]);
    calls = 0;
    await expect(c.getCardBalance("x")).rejects.toBeInstanceOf(ProviderRefused);
    expect(calls).toBe(1);
    const dead = Object.assign(Object.create(base()) as CardProvider, { getPricing: () => Promise.reject(new ProviderUnavailable("down")) });
    await expect(providerClient(dead, { ...opts, budgetPerMin: 100, retries: 2 }).getPricing()).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it("spends from the per-minute budget, keeps a reserve users cannot take, and refills after a minute", async () => {
    let t = 0;
    const c = providerClient(base(), { ...opts, budgetPerMin: 10, now: () => t });
    for (let i = 0; i < 7; i++) await c.getPricing();
    await expect(c.getPricing()).rejects.toBeInstanceOf(ProviderBusy); // users stop at 70%
    for (let i = 0; i < 3; i++) await c.system.getPricing(); // reconcile still has its 30%
    expect(c.budgetLeft()).toBe(0);
    await expect(c.system.getPricing()).rejects.toBeInstanceOf(ProviderBusy);
    t += 60_000;
    await expect(c.getPricing()).resolves.toBeTruthy();
  });

  it("live writes need IZIPAY_LIVE_WRITES=true; with them on, calls reach izipay", async () => {
    const seen: string[] = [];
    const net: HttpFetch = (url, init) => {
      seen.push(`${init.method} ${url}`);
      return Promise.resolve({ status: 401, headers: { get: () => null }, text: () => Promise.resolve(`{"success":false,"error":{"code":"UNAUTHORIZED","message":"bad key"}}`) });
    };
    const live = new IzipayClient({ mode: "live", baseUrl: IZIPAY_BASE_URL, apiKey: "izpk_live_example", fetch: net, now: Date.now });
    const c = providerClient(live, { ...opts, mode: "live", budgetPerMin: 100 });
    await expect(c.reloadCard("x", 500, "k")).rejects.toBeInstanceOf(LiveWritesOff);
    await expect(c.freezeCard("x")).rejects.toBeInstanceOf(LiveWritesOff);
    expect(seen).toEqual([]);
    await expect(c.getPricing()).rejects.toBeInstanceOf(ProviderRefused);
    const on = providerClient(live, { ...opts, mode: "live", liveWrites: true, budgetPerMin: 100 });
    await expect(on.reloadCard("x", 500, "k")).rejects.toBeInstanceOf(ProviderRefused);
    for (const m of ["getCardBalance", "unfreezeCard", "getCardSecrets", "listTransactions", "provisionAppleGoogleWallet"] as const)
      await expect((on[m] as (a: string, b?: null) => Promise<unknown>)("x", null)).rejects.toBeInstanceOf(ProviderRefused);
    await expect(on.refundUnused("x", "k")).rejects.toBeInstanceOf(ProviderRefused);
    await expect(on.sandboxConfirm("p")).rejects.toBeInstanceOf(ProviderRefused);
    await expect(on.createCard({ holderRef: "", product: "", email: "", cardholderName: "", finish: "" }, "k")).rejects.toBeInstanceOf(ProviderRefused);
    expect(seen.every((x) => x.includes(IZIPAY_BASE_URL))).toBe(true);
    expect(() => providerClient(base(), { ...opts, mode: "live" })).toThrow(/does not match/);
  });
});
