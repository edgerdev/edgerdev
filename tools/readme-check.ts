/// README check for this copy (playbook 03 §7): every relative link in README.md points at a file or folder of
/// this repository, every anchor matches a heading, both badge workflows exist, every H2 is in Contents, no long
/// dash. Runs on plain Node, no packages: the public repo's pre-launch CI uses it too.
/// `--online` (run by hand, after a deploy and before a publish; not in CI): every site link in the README
/// (edgerone.org and its subdomains) answers, so the Site link never points at a domain that is not live.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inList, links, readmeFindings } from "./lib/readme.ts";
import { isMain, repoFiles, ROOT } from "./lib/repo.ts";

/** The project's own site links (the domain and its subdomains), from every README copy in this tree. */
export function siteLinks(texts: string[]): string[] {
  const own = (u: string) => /^https:\/\/([a-z0-9-]+\.)*edgerone\.org(\/|$)/.test(u);
  return [...new Set(texts.flatMap((t) => links(t)).filter(own))].sort();
}

async function online(): Promise<string[]> {
  const texts = ["README.md", "README.public.md"].filter((f) => existsSync(join(ROOT, f))).map((f) => readFileSync(join(ROOT, f), "utf8"));
  const urls = siteLinks(texts);
  if (!urls.length) return ["no site link in the README"];
  const problems: string[] = [];
  for (const u of urls) {
    const res = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(15_000) }).catch((e: unknown) => ({ ok: false, status: String(e) }));
    console.log(`${res.ok ? "ok  " : "FAIL"} ${u} (${String(res.status)})`);
    if (!res.ok) problems.push(`site link does not answer: ${u} (${String(res.status)})`);
  }
  return problems;
}

if (isMain(import.meta.url)) {
  const problems = process.argv.includes("--online")
    ? await online()
    : readmeFindings("README.md", readFileSync(join(ROOT, "README.md"), "utf8"), inList(repoFiles()));
  for (const p of problems) console.log(p);
  console.log(problems.length ? `readme-check: ${problems.length} problem(s)` : "readme-check: clean");
  process.exit(problems.length ? 1 : 0);
}
