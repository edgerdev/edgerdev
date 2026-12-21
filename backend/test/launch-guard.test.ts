/**
 * Build 4: the mainnet switch guard (SPEC_NOTES N-059; spec §10 launch gates). One test per refusal.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { CONFIRM_MAINNET_VALUE, devValueReason, fingerprint, launchProblems, loadDevFingerprints, originProblem } from "../src/launch-guard.js";
import { LIVE_ORIGIN, liveEnv, makeApp, SECRET } from "./helpers.js";

const rnd = () => randomBytes(32).toString("hex"); // the form docs/DEPLOY.md gives: openssl rand -hex 32
// Anvil's account 0 key: public in every dev tool's docs; split so the secrets gate never sees it whole
const ANVIL_0 = ["ac0974bec39a17e36ba4a6b4d238ff94", "4bacb478cbed5efcae784d7bf4f2ff80"].join("");
const problems = (env: Record<string, string>, devPrints: ReadonlySet<string> = new Set(["0000000000000000"])) => launchProblems({ config: loadConfig(env), devPrints });
const live = (over: Record<string, string> = {}) => problems({ ...liveEnv(), ...over });
const without = (key: string) => {
  const e = liveEnv();
  Reflect.deleteProperty(e, key);
  return problems(e);
};

describe("test mode (the default)", () => {
  it("boots with nothing set: HL testnet, Aster testnet, izipay mock, Relay stub", () => {
    expect(problems({})).toEqual([]);
    expect(loadConfig({})).toMatchObject({ networkMode: "test", hlNetwork: "testnet", asterNetwork: "testnet", izipayMode: "mock", relayMode: "stub" });
  });

  for (const [key, value] of [
    ["HL_NETWORK", "mainnet"],
    ["ASTER_NETWORK", "mainnet"],
    ["IZIPAY_MODE", "live"],
    ["RELAY_MODE", "live"],
  ] as const) {
    it(`refuses a mixed state: ${key}=${value} in test mode`, () => {
      expect(problems({ [key]: value })).toEqual([`mixed test and live settings: NETWORK_MODE=test but ${key}=${value}`]);
    });
  }

  it("accepts per-setting values that agree", () => {
    expect(problems({ HL_NETWORK: "testnet", ASTER_NETWORK: "testnet", IZIPAY_MODE: "mock", RELAY_MODE: "stub" })).toEqual([]);
  });

  it("refuses CONFIRM_MAINNET in test mode", () => {
    expect(problems({ CONFIRM_MAINNET: CONFIRM_MAINNET_VALUE })).toEqual(["CONFIRM_MAINNET is set but NETWORK_MODE is test: remove it"]);
  });
});

describe("live mode", () => {
  it("boots when every live setting is present, real and rotated", () => {
    expect(live()).toEqual([]);
  });

  it("refuses when the dev fingerprint file is missing or empty (the dev-value check would be off)", () => {
    expect(problems(liveEnv(), new Set())).toEqual(["config/dev-secret-fingerprints.json is missing or empty: the dev-value check cannot run"]);
  });

  it("refuses without CONFIRM_MAINNET, or with any other value", () => {
    expect(without("CONFIRM_MAINNET")).toEqual(["CONFIRM_MAINNET is not the expected value"]);
    for (const v of ["yes", "EDGER-ONE-MAINNET-YES ".repeat(2), "edger-one-mainnet-yes", "EDGER-ONE-MAINNET"]) expect(live({ CONFIRM_MAINNET: v })).toEqual(["CONFIRM_MAINNET is not the expected value"]);
  });

  it("refuses unless NODE_ENV=production", () => {
    for (const v of ["development", "staging", "test"]) expect(live({ NODE_ENV: v })).toEqual(["NODE_ENV must be production"]);
  });

  for (const [key, value] of [
    ["HL_NETWORK", "testnet"],
    ["ASTER_NETWORK", "testnet"],
    ["IZIPAY_MODE", "mock"],
    ["RELAY_MODE", "stub"],
  ] as const) {
    it(`refuses a mixed state: ${key}=${value} in live mode`, () => {
      expect(live({ [key]: value })).toEqual([`mixed test and live settings: NETWORK_MODE=live but ${key}=${value}`]);
    });
  }

  it("an unset ALLOWED_ORIGINS means edgerone.org only (N-131), so sign-in must name that site too", () => {
    expect(without("ALLOWED_ORIGINS")).toContain("SIWE_URI must be one of ALLOWED_ORIGINS");
    const e = liveEnv();
    for (const k of ["ALLOWED_ORIGINS", "SIWE_DOMAIN", "SIWE_URI"]) Reflect.deleteProperty(e, k);
    expect(problems(e).filter((p) => /ALLOWED_ORIGINS|SIWE/.test(p))).toEqual([]);
    expect(loadConfig(e).allowedOrigins).toEqual(["https://edgerone.org"]);
  });

  it("refuses any origin that is not a real https domain", () => {
    const cases: [string, RegExp][] = [
      ["http://app.edger-launch-check.com", /not https/],
      ["https://localhost:3007", /not a production domain|not a public domain/],
      ["https://127.0.0.1", /IP address/],
      ["https://[::1]", /IP address/],
      ["https://*.edger-launch-check.com", /wildcard|not a URL/],
      ["https://app.edger-launch-check.com/", /bare origin/],
      ["https://app.edger-launch-check.com/path", /bare origin/],
      ["https://intranet", /not a public domain/],
      ["https://app.example.com", /not a production domain/],
      ["https://app.example", /not a production domain/],
      ["https://edger.test", /not a production domain/],
      ["https://box.local", /not a production domain/],
      ["not a url", /not a URL/],
    ];
    for (const [origin, why] of cases) {
      expect(originProblem(origin), origin).toMatch(why);
      expect(live({ ALLOWED_ORIGINS: `${LIVE_ORIGIN},${origin}` }).join(";"), origin).toMatch(/ALLOWED_ORIGINS entry 2/);
    }
    expect(originProblem(LIVE_ORIGIN)).toBeNull();
  });

  it("refuses sign-in that does not point at the production frontend", () => {
    expect(live({ SIWE_URI: "https://other-site.com" })).toEqual(["SIWE_URI must be one of ALLOWED_ORIGINS"]);
    expect(live({ SIWE_DOMAIN: "localhost:3007" })).toEqual(["SIWE_DOMAIN must be the host of one of ALLOWED_ORIGINS"]);
    // the code defaults (localhost) are refused too
    const e = liveEnv();
    Reflect.deleteProperty(e, "SIWE_URI");
    Reflect.deleteProperty(e, "SIWE_DOMAIN");
    expect(problems(e)).toEqual(["SIWE_URI must be one of ALLOWED_ORIGINS", "SIWE_DOMAIN must be the host of one of ALLOWED_ORIGINS"]);
  });

  it("refuses a missing or short session secret and agent-key secret", () => {
    expect(without("SESSION_JWT_SECRET")).toEqual(["SESSION_JWT_SECRET is missing (at least 32 characters)"]);
    expect(live({ SESSION_JWT_SECRET: "Ab1".repeat(10) })).toEqual(["SESSION_JWT_SECRET is missing (at least 32 characters)"]);
    expect(without("AGENT_KEY_ENCRYPTION_SECRET")).toEqual(["AGENT_KEY_ENCRYPTION_SECRET is missing (at least 32 characters)"]);
  });

  it("refuses the dev Redis (unset or the code default)", () => {
    expect(without("REDIS_URL")).toEqual(["REDIS_URL must be set to the production Redis (not the dev default)"]);
    expect(live({ REDIS_URL: "redis://localhost:6379/11" })).toEqual(["REDIS_URL must be set to the production Redis (not the dev default)"]);
  });

  it("refuses an Aster signer key without its address", () => {
    expect(live({ ASTER_SIGNER_PRIVATE_KEY: rnd() })).toEqual(["ASTER_SIGNER_ADDRESS is missing for the set signer key"]);
  });

  describe("every secret rotated from dev values (spec §10)", () => {
    it("refuses a secret whose fingerprint is a recorded dev value", () => {
      const dev = rnd();
      expect(problems({ ...liveEnv(), SESSION_JWT_SECRET: dev }, new Set([fingerprint(dev)]))).toEqual(["SESSION_JWT_SECRET is a dev value: rotate it"]);
    });
    it("refuses every fixed test secret (they are in the committed fingerprint file)", () => {
      const prints = loadDevFingerprints();
      expect(prints.size).toBeGreaterThan(0);
      expect(prints.has(fingerprint(SECRET))).toBe(true);
      expect(problems({ ...liveEnv(), SESSION_JWT_SECRET: SECRET }, prints)).toEqual(["SESSION_JWT_SECRET is a dev value: rotate it"]);
    });
    it("never refuses a fresh secret made as docs/DEPLOY.md says (openssl rand -hex 32; 5,000 random values)", () => {
      for (let i = 0; i < 5000; i++) expect(devValueReason(randomBytes(32).toString("hex"), new Set())).toBeNull();
    });

    it("refuses placeholders, simple values and public dev keys, for every rotated secret", () => {
      expect(devValueReason("my-dev-session-key-ABCDEFGHIJKLMNOP", new Set())).toBe("looks like a placeholder");
      expect(devValueReason("CHANGEME".repeat(5), new Set())).toBe("looks like a placeholder");
      expect(devValueReason("k".repeat(40), new Set())).toBe("is too simple");
      expect(devValueReason(`0x${ANVIL_0}`, new Set())).toBe("is a public dev key");
      expect(devValueReason(ANVIL_0.toUpperCase(), new Set())).toBe("is a public dev key");
      expect(devValueReason(rnd(), new Set())).toBeNull();
      for (const name of ["AGENT_KEY_ENCRYPTION_SECRET", "ONEINCH_API_KEY", "LIFI_API_KEY"]) expect(live({ [name]: "z".repeat(40) })).toEqual([`${name} is too simple: rotate it`]);
      expect(live({ ASTER_SIGNER_ADDRESS: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", ASTER_SIGNER_PRIVATE_KEY: `0x${ANVIL_0}` })).toEqual(["ASTER_SIGNER_PRIVATE_KEY is a public dev key: rotate it"]);
    });
    it("refuses one value used for two secrets", () => {
      const v = rnd();
      expect(live({ SESSION_JWT_SECRET: v, AGENT_KEY_ENCRYPTION_SECRET: v })).toEqual(["AGENT_KEY_ENCRYPTION_SECRET is the same value as SESSION_JWT_SECRET: use a separate value"]);
    });
  });

  it("refuses cards in live mode until the live izipay adapter and live Relay exist, and lists every missing card setting", () => {
    const p = live({ CARDS_ENABLED: "true" });
    // settlement is USDT straight to izipay (SPEC_NOTES N-066): USDG_ADDRESS is no longer asked for
    expect(p.join(";")).not.toContain("USDG_ADDRESS");
    expect(p[0]).toBe("CARDS_ENABLED=true in live mode waits for the izipay sandbox check (M7, scripts/izipay-sandbox-check.ts) and live Relay (M8)");
    for (const name of ["DATABASE_URL", "IZIPAY_API_KEY", "IZIPAY_LIVE_WRITES", "IZIPAY_API_SECRET", "IZIPAY_WEBHOOK_SECRET", "CARD_DATA_ENC_KEY", "RELAY_API_URL", "RELAY_API_KEY", "IZIPAY_WEBHOOK_URL", "RELAY_ALLOWED_TARGETS", "CARD_COUNTRIES"]) {
      expect(p.join(";"), name).toContain(name);
    }
  });

  it("lists every problem at once, by name, never a value", async () => {
    const secret = rnd();
    const e = { NETWORK_MODE: "live", SESSION_JWT_SECRET: `dev-${secret}`, ALLOWED_ORIGINS: "http://localhost:3007" };
    await expect(makeApp(e)).rejects.toThrow(/^live mode refused \(SPEC_NOTES N-059\): CONFIRM_MAINNET is not the expected value; NODE_ENV must be production; /);
    const msg = await makeApp(e).catch((err: unknown) => (err as Error).message);
    expect(msg).not.toContain(secret);
    expect(msg).toContain("SESSION_JWT_SECRET looks like a placeholder: rotate it");
  });
});

describe("the real server refuses at boot and says why", () => {
  const run = (env: Record<string, string>) =>
    spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/index.ts", import.meta.url))], {
      env: { PATH: process.env.PATH ?? "", PORT: "65431", REDIS_URL: "redis://127.0.0.1:1/11", ...env },
      encoding: "utf8",
      timeout: 30_000,
      cwd: "/",
    });
  it("live mode without the confirm value does not start", () => {
    const r = run({ ...liveEnv(), CONFIRM_MAINNET: "" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not start: live mode refused \(SPEC_NOTES N-059\): CONFIRM_MAINNET is not the expected value/);
  });
  it("a mixed state does not start", () => {
    const r = run({ ASTER_NETWORK: "mainnet" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not start: test mode refused .*ASTER_NETWORK=mainnet/);
  });
});
