/**
 * Writes the build fingerprint (scripts/lib/fingerprint.ts) for a deploy. Called by scripts/deploy.sh; reads files
 * only, never a secret (the site build and dist/ hold none; .env files are not part of either).
 *
 *   npx tsx scripts/build-fingerprint.ts --out <file.json> [--site ../apps/web/out] [--image <docker tag>] [--dist dist]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cspFromHeaders, hashTree, siteIsLocal, type Fingerprint } from "./lib/fingerprint.js";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const out = flag("out");
if (!out) {
  process.stderr.write("usage: build-fingerprint.ts --out <file.json> [--site <dir>] [--image <docker tag>] [--dist <dir>]\n");
  process.exit(2);
}

const fp: Fingerprint = { commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), createdAt: new Date().toISOString() };
const site = flag("site");
if (site) {
  if (!existsSync(join(site, "index.html")) || !existsSync(join(site, "_headers"))) throw new Error(`${site} is not a site build (index.html and _headers expected)`);
  const csp = cspFromHeaders(readFileSync(join(site, "_headers"), "utf8"));
  if (!csp) throw new Error(`${site}/_headers has no Content-Security-Policy line: rebuild the site (npm run build runs csp.mjs)`);
  fp.site = { files: hashTree(site), csp };
}
const image = flag("image");
const dist = flag("dist");
if (image || dist) {
  fp.backend = {};
  if (image) fp.backend.image = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], { encoding: "utf8" }).trim();
  if (dist) fp.backend.files = hashTree(dist);
}
writeFileSync(out, `${JSON.stringify(fp, null, 1)}\n`);
const parts = [
  fp.site ? `site ${String(Object.keys(fp.site.files).length)} files${siteIsLocal(fp.site.csp) ? " (built for the local backend: test only)" : ""}` : "",
  fp.backend?.image ? `image ${fp.backend.image.slice(0, 19)}` : "",
  fp.backend?.files ? `dist ${String(Object.keys(fp.backend.files).length)} files` : "",
].filter(Boolean);
process.stdout.write(`build fingerprint ${out}: ${parts.join(", ") || "nothing"}\n`);
