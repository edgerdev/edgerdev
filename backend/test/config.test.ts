import { describe, expect, it } from "vitest";
import { AUTH_TTL, CACHE_TTL, loadConfig, PRODUCTION_ORIGIN, REDIS_KEY_PREFIX } from "../src/config.js";

describe("loadConfig", () => {
  it("starts with every optional value empty", () => {
    const c = loadConfig({});
    expect(c).toMatchObject({ port: 3011, nodeEnv: "development", allowedOrigins: [], redisUrl: "redis://localhost:6379/11", rateLimitMax: 200, rateLimitWindowMs: 60_000, oneinchApiKey: "", lifiApiKey: "", asterNetwork: "testnet", agentKeyEncryptionSecret: "", sessionJwtSecret: "" });
  });

  it("live mode defaults origins and sign-in to edgerone.org; test mode stays local; settings still win (N-131)", () => {
    expect(PRODUCTION_ORIGIN).toBe("https://edgerone.org");
    expect(loadConfig({ NETWORK_MODE: "live" })).toMatchObject({ allowedOrigins: ["https://edgerone.org"], siweDomain: "edgerone.org", siweUri: "https://edgerone.org" });
    expect(loadConfig({})).toMatchObject({ allowedOrigins: [], siweDomain: "localhost:3007", siweUri: "http://localhost:3007" });
    expect(loadConfig({ NETWORK_MODE: "test" })).toMatchObject({ allowedOrigins: [], siweDomain: "localhost:3007" });
    expect(loadConfig({ NETWORK_MODE: "live", ALLOWED_ORIGINS: "https://app.edgerone.org", SIWE_DOMAIN: "app.edgerone.org", SIWE_URI: "https://app.edgerone.org" })).toMatchObject({ allowedOrigins: ["https://app.edgerone.org"], siweDomain: "app.edgerone.org" });
  });

  it("treats blank values as unset and splits ALLOWED_ORIGINS", () => {
    expect(loadConfig({ PORT: "  " }).port).toBe(3011);
    expect(loadConfig({ ALLOWED_ORIGINS: "https://a.example, https://b.example,," }).allowedOrigins).toEqual(["https://a.example", "https://b.example"]);
  });

  it("refuses malformed numbers and networks", () => {
    expect(() => loadConfig({ PORT: "abc" })).toThrow(/PORT/);
    expect(() => loadConfig({ PORT: "70000" })).toThrow(/PORT/);
    expect(() => loadConfig({ RATE_LIMIT_MAX: "-1" })).toThrow(/RATE_LIMIT_MAX/);
    expect(() => loadConfig({ ASTER_NETWORK: "prod" })).toThrow(/ASTER_NETWORK/);
    expect(() => loadConfig({ NETWORK_MODE: "mainnet" })).toThrow(/NETWORK_MODE/);
    // a per-setting value that disagrees with NETWORK_MODE is kept as a conflict (the boot refuses it, N-059)
    expect(loadConfig({ ASTER_NETWORK: "mainnet" })).toMatchObject({ asterNetwork: "testnet", modeConflicts: ["ASTER_NETWORK=mainnet"] });
    expect(loadConfig({ NETWORK_MODE: "live" })).toMatchObject({ hlNetwork: "mainnet", asterNetwork: "mainnet", izipayMode: "live", relayMode: "live", modeConflicts: [] });
  });

  it("treats secrets shorter than 32 characters as missing (spec §12)", () => {
    expect(loadConfig({ AGENT_KEY_ENCRYPTION_SECRET: "short" }).agentKeyEncryptionSecret).toBe("");
    expect(loadConfig({ SESSION_JWT_SECRET: "x".repeat(31) }).sessionJwtSecret).toBe("");
    expect(loadConfig({ SESSION_JWT_SECRET: "x".repeat(32) }).sessionJwtSecret).toHaveLength(32);
  });

  it("reads SIWE_CHAIN_IDS and refuses a bad entry", () => {
    expect(loadConfig({}).siweChainIds).toEqual([1, 42161, 421614]);
    expect(loadConfig({ SIWE_CHAIN_IDS: "56, 1" }).siweChainIds).toEqual([56, 1]);
    expect(() => loadConfig({ SIWE_CHAIN_IDS: "1,abc" })).toThrow(/SIWE_CHAIN_IDS/);
    expect(() => loadConfig({ SIWE_CHAIN_IDS: "0" })).toThrow(/SIWE_CHAIN_IDS/);
  });

  it("has the spec values: news 300 s, session 15 min, prefix edger:", () => {
    expect(CACHE_TTL.news).toBe(300);
    expect(AUTH_TTL.sessionSec).toBe(900);
    expect(REDIS_KEY_PREFIX).toBe("edger:");
    expect(Object.isFrozen(loadConfig({}))).toBe(true);
  });
});
