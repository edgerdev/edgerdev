/// CI gate: every commit is by the project's author, and no commit message names a writing tool, carries an
/// attribution line, or names the owner's personal account (playbook 01 §1.4; setup brief §3).
///   npx tsx tools/history-check.ts [rev-range]
import { PERSONAL, TOOL_NAMES, wordHits } from "./lib/words.ts";
import { git, isMain } from "./lib/repo.ts";

export const AUTHOR_NAME = "edgerdev";
export const AUTHOR_EMAIL = "370488305+edgerdev@users.noreply.github.com";

export type Commit = { sha: string; an: string; ae: string; cn: string; ce: string; body: string };

export function problems(c: Commit): string[] {
  const out: string[] = [];
  const id = c.sha.slice(0, 12);
  if (c.an !== AUTHOR_NAME || c.ae !== AUTHOR_EMAIL) out.push(`${id}: author is "${c.an} <${c.ae}>"`);
  if (c.cn !== AUTHOR_NAME || c.ce !== AUTHOR_EMAIL) out.push(`${id}: committer is "${c.cn} <${c.ce}>"`);
  for (const w of wordHits(c.body, [...TOOL_NAMES, ...PERSONAL])) out.push(`${id}: message contains [${w}]`);
  return out;
}

export function commits(range = "HEAD"): Commit[] {
  const SEP = "\u001e";
  const F = "\u001f";
  return git(["log", `--format=%H${F}%an${F}%ae${F}%cn${F}%ce${F}%B${SEP}`, range])
    .split(SEP)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [sha, an, ae, cn, ce, body] = s.split(F) as [string, string, string, string, string, string];
      return { sha, an, ae, cn, ce, body };
    });
}

if (isMain(import.meta.url)) {
  const list = commits(process.argv[2] ?? "HEAD");
  const found = list.flatMap(problems);
  for (const x of found) console.error(x);
  if (found.length) {
    console.error(`history-check: ${found.length} problem(s) in ${list.length} commit(s)`);
    process.exit(1);
  }
  console.log(`history-check: ${list.length} commit(s) clean`);
}
