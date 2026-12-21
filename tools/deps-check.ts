/// CI gate: `npm audit` on a package folder; fails on any advisory that is not listed in tools/deps-allow.json
/// with a reason, or whose review date has passed (each accepted one is also in SECURITY.md).
///   npx tsx tools/deps-check.ts <package folder>
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isMain, ROOT } from "./lib/repo.ts";

export type AllowEntry = { id: string; package: string; reason: string; review_by: string };
export type Advisory = { id: string; package: string; severity: string; title: string };

type AuditJson = { vulnerabilities?: Record<string, { via: (string | { url: string; severity: string; title: string })[] }> };

export function advisories(audit: AuditJson): Advisory[] {
  const out: Advisory[] = [];
  for (const [pkg, v] of Object.entries(audit.vulnerabilities ?? {}))
    for (const via of v.via) if (typeof via === "object") out.push({ id: via.url.split("/").pop() ?? via.url, package: pkg, severity: via.severity, title: via.title });
  return out;
}

export function check(found: Advisory[], allow: AllowEntry[], today: string): string[] {
  const out: string[] = [];
  for (const a of found) {
    const e = allow.find((x) => x.id === a.id && x.package === a.package);
    if (!e) out.push(`${a.package} ${a.severity} ${a.id}: ${a.title} (not accepted)`);
    else if (e.review_by < today) out.push(`${a.package} ${a.id}: accepted until ${e.review_by}; review it again`);
  }
  return out;
}

function runAudit(dir: string): AuditJson {
  try {
    return JSON.parse(execFileSync("npm", ["audit", "--json"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) as AuditJson;
  } catch (e) {
    // npm audit exits 1 when it finds anything; its JSON is still on stdout.
    const out = (e as { stdout?: string }).stdout;
    if (!out) throw e;
    return JSON.parse(out) as AuditJson;
  }
}

if (isMain(import.meta.url)) {
  const dir = resolve(process.argv[2] ?? ".");
  const allow = JSON.parse(readFileSync(join(ROOT, "tools/deps-allow.json"), "utf8")) as AllowEntry[];
  const found = advisories(runAudit(dir));
  const bad = check(found, allow, new Date().toISOString().slice(0, 10));
  for (const x of bad) console.error(x);
  if (bad.length) {
    console.error(`deps-check (${dir}): ${bad.length} problem(s)`);
    process.exit(1);
  }
  console.log(`deps-check (${dir}): clean (${found.length} accepted advisor${found.length === 1 ? "y" : "ies"} listed in tools/deps-allow.json)`);
}
