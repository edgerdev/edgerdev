/**
 * Build fingerprint (docs/DEPLOY.md §9, SPEC_NOTES N-137): the SHA-256 of every built file, written by
 * scripts/deploy.sh at deploy time and compared by scripts/deploy-check.ts against what the servers really serve.
 * /health is unchanged (its fields are fixed by the spec, N-036).
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type Fingerprint = {
  commit: string;
  createdAt: string;
  /** The static site (apps/web/out): path -> sha256, and the Content-Security-Policy from its _headers file. */
  site?: { files: Record<string, string>; csp: string };
  /** The backend: the Docker image id, or path -> sha256 of the built dist/ folder (PM2). */
  backend?: { image?: string; files?: Record<string, string> };
};

export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** Every file under dir, sorted, as forward-slash paths relative to dir, with its sha256. */
export function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p).split(sep).join("/")] = sha256(readFileSync(p));
    }
  };
  walk(dir);
  return out;
}

/** The Content-Security-Policy line of a Netlify/Cloudflare style _headers file. */
export function cspFromHeaders(text: string): string {
  return /^\s*Content-Security-Policy:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? "";
}

/** The site files a browser can ask for (the host reads _headers itself and never serves it). */
export const servedSiteFiles = (files: Record<string, string>) => Object.keys(files).filter((p) => p !== "_headers");

/** The URL path a static host serves a file at: a folder's index.html is asked for as the folder. */
export const sitePath = (p: string) => (p === "index.html" ? "/" : p.endsWith("/index.html") ? `/${p.slice(0, -"index.html".length)}` : `/${p}`);

type Fetch = (url: string) => Promise<{ status: number; body: Buffer; csp: string | null }>;

export const defaultFetch: Fetch = async (url) => {
  const r = await fetch(url, { redirect: "follow", headers: { "cache-control": "no-cache" } });
  return { status: r.status, body: Buffer.from(await r.arrayBuffer()), csp: r.headers.get("content-security-policy") };
};

/**
 * Compares the live site with the fingerprint: every file must be served byte for byte, and the home page must carry
 * the expected CSP header. Gives the differences (empty when everything matches).
 */
export async function compareSite(base: string, site: NonNullable<Fingerprint["site"]>, get: Fetch = defaultFetch, limit = 8): Promise<string[]> {
  const root = base.replace(/\/$/, "");
  const diffs: string[] = [];
  const paths = servedSiteFiles(site.files);
  for (let i = 0; i < paths.length; i += limit) {
    await Promise.all(
      paths.slice(i, i + limit).map(async (p) => {
        try {
          const r = await get(root + sitePath(p));
          if (r.status !== 200) diffs.push(`${p}: HTTP ${String(r.status)}`);
          else if (sha256(r.body) !== site.files[p]) diffs.push(`${p}: different content`);
        } catch {
          diffs.push(`${p}: no answer`);
        }
      }),
    );
  }
  const home = await get(`${root}/`).catch(() => null);
  if (!site.csp || !home?.csp || home.csp.trim() !== site.csp) diffs.push("Content-Security-Policy header differs from out/_headers");
  return diffs.sort();
}

/** Differences between two path -> sha256 maps (missing, extra, changed). */
export function compareFiles(want: Record<string, string>, got: Record<string, string>): string[] {
  const diffs: string[] = [];
  for (const [p, h] of Object.entries(want)) if (got[p] === undefined) diffs.push(`${p}: missing`);
  else if (got[p] !== h) diffs.push(`${p}: different content`);
  for (const p of Object.keys(got)) if (want[p] === undefined) diffs.push(`${p}: not in the build`);
  return diffs.sort();
}

/** Parses `shasum -a 256` / `sha256sum` output ("<hash>  <path>") into path -> sha256, paths relative to prefix. */
export function parseShaList(text: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    const [, hash, path] = m ?? [];
    if (hash && path) out[path.replace(/^\.\//, "").replace(prefix, "")] = hash;
  }
  return out;
}

/** A site built for the local backend must never be called live (SPEC_NOTES N-132). */
export const siteIsLocal = (csp: string) => /(127\.0\.0\.1|localhost)/.test(csp);
