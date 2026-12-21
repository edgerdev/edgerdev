import { describe, expect, it } from "vitest";
import { parseAllow, scanText } from "../banned-words.ts";
import { secretFindings } from "../lib/secrets.ts";
import { problems, AUTHOR_EMAIL, AUTHOR_NAME, type Commit } from "../history-check.ts";
import { advisories, check } from "../deps-check.ts";
import { excluded, excludes, fixtureFindings, PUBLIC_README } from "../../scripts/publish.ts";
import { inList, readmeFindings, slug } from "../lib/readme.ts";
import { repoFiles, ROOT } from "../lib/repo.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Banned words are assembled from fragments so this test file never flags itself.
const f = (...p: string[]) => p.join("");
const RULES_FILE = f("CLA", "UDE.md");

describe("banned words", () => {
  it("flags the shared list, the spec list and tool names", () => {
    expect(scanText("a.md", f("Great ", "yi", "eld here")).map((h) => h.word)).toContain(f("yi", "eld"));
    expect(scanText("a.md", f("not a ", "ba", "nk")).length).toBe(1);
    expect(scanText("a.md", f("written by ", "Cla", "ude")).length).toBe(1);
    expect(scanText("a.md", f("Co-Auth", "ored-By: x")).length).toBe(1);
    expect(scanText("a.md", f("Dev", "Goody")).length).toBe(1);
  });
  it("leaves plain text alone", () => {
    expect(scanText("a.md", "two venues, one terminal, signs in your own wallet")).toEqual([]);
    expect(scanText("a.md", "said they are fine")).toEqual([]);
  });
  it("respects the allow file by path and word", () => {
    const allow = parseAllow(f("docs/spec/ *  # boss text\nx.md ", "ba", "nk  # reason"));
    expect(scanText("docs/spec/a.md", f("ba", "nk"), allow)).toEqual([]);
    expect(scanText("x.md", f("ba", "nk"), allow)).toEqual([]);
    expect(scanText("x.md", f("yi", "eld"), allow).length).toBe(1);
  });
  it("refuses an allow line without a reason", () => {
    expect(() => parseAllow("docs/ *")).toThrow(/reason/);
  });
});

describe("secrets", () => {
  it("flags env files but not .env.example", () => {
    expect(secretFindings("backend/.env", "")).toHaveLength(1);
    expect(secretFindings("backend/.env.local", "")).toHaveLength(1);
    expect(secretFindings("backend/.env.example", "ONEINCH_API_KEY=\n")).toEqual([]);
  });
  it("flags keys and filled secret settings", () => {
    expect(secretFindings("a.txt", f("-----BEGIN OPENSSH ", "PRIVATE KEY-----"))).not.toEqual([]);
    expect(secretFindings("a.txt", f("PRIVATE", "_KEY=0x", "ab".repeat(32)))).not.toEqual([]);
    expect(secretFindings("a.txt", f("ONEINCH_API", "_KEY=abc123"))).not.toEqual([]);
    expect(secretFindings("a.txt", f("gh", "p_", "a".repeat(36)))).not.toEqual([]);
  });
});

describe("history", () => {
  const ok: Commit = { sha: "a".repeat(40), an: AUTHOR_NAME, ae: AUTHOR_EMAIL, cn: AUTHOR_NAME, ce: AUTHOR_EMAIL, body: "Setup: repo layout" };
  it("passes the project author", () => expect(problems(ok)).toEqual([]));
  it("refuses another author or committer", () => {
    expect(problems({ ...ok, an: "someone" })).toHaveLength(1);
    expect(problems({ ...ok, ce: "x@example.com" })).toHaveLength(1);
  });
  it("refuses attribution lines", () => {
    expect(problems({ ...ok, body: f("x\n\nCo-Auth", "ored-By: y") })).not.toEqual([]);
  });
});

describe("audit gate", () => {
  const found = advisories({ vulnerabilities: { fastify: { via: [{ url: "https://github.com/advisories/GHSA-x", severity: "high", title: "t" }, "find-my-way"] } } });
  it("reads advisories", () => expect(found).toEqual([{ id: "GHSA-x", package: "fastify", severity: "high", title: "t" }]));
  it("refuses unlisted ones", () => expect(check(found, [], "2026-12-17")).toHaveLength(1));
  it("accepts listed ones until their review date", () => {
    const allow = [{ id: "GHSA-x", package: "fastify", reason: "r", review_by: "2027-01-31" }];
    expect(check(found, allow, "2026-12-17")).toEqual([]);
    expect(check(found, allow, "2027-02-01")).toHaveLength(1);
  });
});

describe("publish exclude list", () => {
  const rules = excludes(`# c\ndocs/spec/\n${RULES_FILE}\n`);
  it("matches folders and exact files", () => {
    expect(excluded("docs/spec/a.md", rules)).toBe(true);
    expect(excluded(RULES_FILE, rules)).toBe(true);
    expect(excluded("SECURITY.md", rules)).toBe(false);
    expect(excluded(`backend/${RULES_FILE}`, rules)).toBe(false);
  });
  it("keeps Dependabot in the private repo only and ships the workflows (N-146)", () => {
    const real = excludes(readFileSync(join(ROOT, "publish-exclude.txt"), "utf8"));
    expect(excluded(".github/dependabot.yml", real)).toBe(true);
    expect(excluded(".github/workflows/ci.yml", real)).toBe(false);
    expect(excluded(".github/workflows/security.yml", real)).toBe(false);
  });
});

describe("publish: news fixtures are synthetic (N-030)", () => {
  it("refuses a news fixture without the synthetic marker and accepts one with it", () => {
    expect(fixtureFindings("backend/test/fixtures/rss-ctnews.xml", "<rss><item>recorded</item></rss>")).toHaveLength(1);
    expect(fixtureFindings("backend/test/fixtures/rss-ctnews.xml", "<!-- synthetic sample: x --><rss/>")).toEqual([]);
    expect(fixtureFindings("backend/test/fixtures/binance-ticker.json", "{}")).toEqual([]);
  });
});

describe("README standard (playbook 03)", () => {
  const files = repoFiles();
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
  it("makes GitHub's anchors", () => {
    expect(slug("Getting started")).toBe("getting-started");
    expect(slug("1. Basic mode: Hyperliquid, signed in your wallet")).toBe("1-basic-mode-hyperliquid-signed-in-your-wallet");
  });
  it("finds a missing file, a wrong anchor, a missing workflow and a section left out of Contents", () => {
    const text = "## Contents\n\n- [A](#a)\n\n## A\n\n[x](docs/x.md) [y](#nope) [z](https://e.org)\n![b](https://x/actions/workflows/ci.yml/badge.svg)\n\n## B\n";
    const found = readmeFindings("R", text, inList(["docs/y.md"]));
    expect(found).toEqual([
      "R: link to docs/x.md, which is not in this copy",
      "R: anchor #nope matches no heading",
      "R: badge workflow .github/workflows/ci.yml does not exist",
      "R: section #b is missing from Contents",
    ]);
  });
  // In the private repo both READMEs are here; in the public copy README.md is the public one and its source is not.
  const isPrivate = files.includes(PUBLIC_README);
  it("README.md links only files in this copy", () => {
    expect(readmeFindings("README.md", read("README.md"), inList(files))).toEqual([]);
  });
  it.runIf(isPrivate)("the public README links only files in the public export", () => {
    const rules = excludes(read("publish-exclude.txt"));
    const exported = files.filter((f) => !excluded(f, rules));
    expect(exported).not.toContain(PUBLIC_README);
    expect(readmeFindings(PUBLIC_README, read(PUBLIC_README), inList(exported))).toEqual([]);
  });
  it("the public README names no private path", () => {
    const text = read(isPrivate ? PUBLIC_README : "README.md");
    for (const p of ["apps/", "marketing/", "vendor/", "docs/TESTNET", "docs/PROGRESS", "docs/SPEC_NOTES", "edgerdev-private"]) expect(text).not.toContain(p);
  });
});

describe("README site links (N-147)", () => {
  it("finds the project's own site links in every README copy, and only those", async () => {
    const { siteLinks } = await import("../readme-check.ts");
    const a = "[Site](https://edgerone.org) · [Status](https://api.edgerone.org/status) · [X](https://example.com)";
    const b = "[Site](https://edgerone.org)\n```\n[skip](https://edgerone.org/in-code)\n```\n[fake](https://edgerone.org.evil.test/)";
    expect(siteLinks([a, b])).toEqual(["https://api.edgerone.org/status", "https://edgerone.org"]);
  });
});
