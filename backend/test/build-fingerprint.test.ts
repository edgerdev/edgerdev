import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareFiles, compareSite, cspFromHeaders, hashTree, parseShaList, sha256, siteIsLocal, sitePath } from "../scripts/lib/fingerprint.js";

// The build fingerprint: built files hashed at deploy time, served files compared after it.
// The site build is the frontend's committed out/ folder. The public copy has no frontend (publish-exclude.txt), so
// there the same checks run against a small sample site with the same CSP shape, written here.
const REAL = join(import.meta.dirname, "../../apps/web/out");
const OUT = existsSync(join(REAL, "_headers")) ? REAL : sampleSite();

function sampleSite(): string {
  const d = mkdtempSync(join(tmpdir(), "fp-site-"));
  const csp = "default-src 'self'; script-src 'self' 'sha256-" + "A".repeat(43) + "='; connect-src 'self' http://127.0.0.1:3011 ws://127.0.0.1:3011; frame-ancestors 'none'";
  mkdirSync(join(d, "card"));
  mkdirSync(join(d, "_next"));
  writeFileSync(join(d, "_headers"), `/*\n  Content-Security-Policy: ${csp}\n`);
  writeFileSync(join(d, "index.html"), "<!doctype html><title>home</title>");
  writeFileSync(join(d, "card", "index.html"), "<!doctype html><title>card</title>");
  writeFileSync(join(d, "404.html"), "<!doctype html><title>not found</title>");
  writeFileSync(join(d, "_next", "app.js"), "console.log(1)");
  return d;
}

describe("build fingerprint", () => {
  it("hashes every file with forward-slash paths and maps folder pages to their URL", () => {
    const d = mkdtempSync(join(tmpdir(), "fp-"));
    mkdirSync(join(d, "card"));
    writeFileSync(join(d, "index.html"), "home");
    writeFileSync(join(d, "card", "index.html"), "card");
    expect(hashTree(d)).toEqual({ "card/index.html": sha256("card"), "index.html": sha256("home") });
    expect([sitePath("index.html"), sitePath("card/index.html"), sitePath("404.html"), sitePath("_next/a.js")]).toEqual(["/", "/card/", "/404.html", "/_next/a.js"]);
  });

  it("reads the CSP of _headers and tells a local build from a production one", () => {
    const csp = cspFromHeaders(readFileSync(join(OUT, "_headers"), "utf8"));
    expect(csp).toMatch(/^default-src 'self'; script-src 'self' 'sha256-/);
    expect(siteIsLocal(csp)).toBe(true); // the committed build targets the local backend (N-132)
    expect(siteIsLocal(csp.replaceAll("http://127.0.0.1:3011", "https://api.edgerone.org").replaceAll("ws://127.0.0.1:3011", "wss://api.edgerone.org"))).toBe(false);
  });

  it("compares dist/ listings: missing, extra and changed files", () => {
    const listed = parseShaList(`${"a".repeat(64)}  dist/src/server.js\n${"c".repeat(64)}  dist/extra.js\n`, "dist/");
    expect(listed).toEqual({ "src/server.js": "a".repeat(64), "extra.js": "c".repeat(64) });
    expect(compareFiles({ "src/server.js": "a".repeat(64) }, { "src/server.js": "a".repeat(64) })).toEqual([]);
    expect(compareFiles({ "src/server.js": "b".repeat(64), "src/app.js": "d".repeat(64) }, listed)).toEqual(["extra.js: not in the build", "src/app.js: missing", "src/server.js: different content"]);
  });

  describe("against the site build (or the sample) served like a static host", () => {
    const files = hashTree(OUT);
    const csp = cspFromHeaders(readFileSync(join(OUT, "_headers"), "utf8"));
    const site = { files, csp };
    let server: Server;
    let base = "";
    let tamper: (path: string, body: Buffer) => Buffer = (_p, b) => b;
    let headerCsp = csp;
    beforeAll(async () => {
      server = createServer((req, res) => {
        const path = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
        const file = path.endsWith("/") ? `${path}index.html` : path;
        try {
          const body = tamper(file, readFileSync(join(OUT, file)));
          res.writeHead(200, { "content-security-policy": headerCsp });
          res.end(body);
        } catch {
          res.writeHead(404).end();
        }
      });
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
      const a = server.address();
      base = `http://127.0.0.1:${String(typeof a === "object" && a ? a.port : 0)}`;
    });
    afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

    it("matches when every file is served unchanged", async () => {
      expect(Object.keys(files).length).toBeGreaterThan(OUT === REAL ? 100 : 4); // the real build, or the sample
      expect(await compareSite(base, site)).toEqual([]);
    });

    it("finds one changed byte, a missing file and a different CSP header", async () => {
      tamper = (p, b) => (p === "/index.html" ? Buffer.concat([b, Buffer.from(" ")]) : b);
      expect(await compareSite(base, site)).toEqual(["index.html: different content"]);
      tamper = (_p, b) => b;
      expect(await compareSite(base, { ...site, files: { ...files, "gone.js": "0".repeat(64) } })).toEqual(["gone.js: HTTP 404"]);
      headerCsp = `${csp}; script-src *`;
      expect(await compareSite(base, site)).toEqual(["Content-Security-Policy header differs from out/_headers"]);
      headerCsp = "";
      expect(await compareSite(base, { ...site, csp: "" })).toEqual(["Content-Security-Policy header differs from out/_headers"]); // no CSP on either side never matches
      headerCsp = csp;
    });
  });
});
