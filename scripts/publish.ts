/// Publishes the public copy of EDGER ONE to the public repo (remote "public": edgerdev/edgerdev), from the private
/// repo (origin: edgerdev/edgerdev-private). The owner runs it by hand, only when they say "publish".
///   npm run publish:check                 prepare and check only: export, checks, the exact file list; touches no remote
///   npx tsx scripts/publish.ts --push     the same, then commit to the public repo's own history and push (owner only)
///   npx tsx scripts/publish.ts --worktree --list   preview only: the working tree (tracked and new, not ignored)
///                                         instead of HEAD; never with --push
/// Steps (playbook 07b §3):
/// 1. Export the committed tree at HEAD (never uncommitted work) into a temp folder, minus publish-exclude.txt.
///    The README is replaced by README.public.md, which links only files in the export.
/// 2. Refuse if any excluded path is still there, if any file matches a secret pattern, or if the words check
///    (tools/lib/words.ts: the shared list, tool names, Overview §8) finds anything in the exported texts.
/// 3. With --push: clone the public repo into a temp folder, replace its files with the export, commit as edgerdev
///    on the public repo's own history (no private history, ever), and push its main branch. Never forced.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseAllow, scanText } from "../tools/banned-words.ts";
import { secretFindings } from "../tools/lib/secrets.ts";
import { isMain, readText } from "../tools/lib/repo.ts";
import { AUTHOR_EMAIL, AUTHOR_NAME } from "../tools/history-check.ts";
import { inList, readmeFindings } from "../tools/lib/readme.ts";

/// The public repo's README (playbook 03): kept here, excluded itself, and shipped as README.md in the export.
export const PUBLIC_README = "README.public.md";

const ROOT = resolve(import.meta.dirname, "..");
export const PUBLIC_URL = "git@github-edgerdev:edgerdev/edgerdev.git";

const sh = (cmd: string[], cwd = ROOT, env?: Record<string, string>): string => {
  try {
    return execFileSync(cmd[0]!, cmd.slice(1), { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: env ? { ...process.env, ...env } : process.env, maxBuffer: 256 * 1024 * 1024 });
  } catch (e) {
    const err = (e as { stderr?: string }).stderr ?? String(e);
    throw new Error(`${cmd.slice(0, 3).join(" ")} failed: ${err.split("\n")[0]}`);
  }
};

/** SPEC_NOTES N-030: news fixtures in the export must be synthetic samples, never recorded third-party articles. */
export function fixtureFindings(path: string, text: string): string[] {
  // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- fixed, anchored, linear regex; input is our own file paths
  if (!/^backend\/test\/fixtures\/rss-[a-z]+\.xml$/.test(path)) return [];
  return text.includes("<!-- synthetic sample:") ? [] : [`${path}: news fixture is not a synthetic sample (N-030)`];
}

export function excludes(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}

export const excluded = (path: string, rules: string[]): boolean => rules.some((r) => (r.endsWith("/") ? path.startsWith(r) : path === r));

function walk(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p, base) : [relative(base, p)];
  });
}

export type Prepared = { dir: string; files: string[]; head: string; problems: string[] };

/// Steps 1 and 2: the export and every check. Touches no remote.
export function prepare(fromWorktree = false, root = ROOT, ref = "HEAD"): Prepared {
  const rules = excludes(readFileSync(join(root, "publish-exclude.txt"), "utf8"));
  const allow = parseAllow(readFileSync(join(root, "tools/banned-words-allow.txt"), "utf8"));
  const head = sh(["git", "rev-parse", "--short", ref], root).trim();
  const dir = mkdtempSync(join(tmpdir(), "edger-publish-"));
  if (fromWorktree) {
    const list = sh(["git", "ls-files", "--cached", "--others", "--exclude-standard"], root).split("\n").filter(Boolean);
    for (const f of list) {
      if (!existsSync(join(root, f)) || statSync(join(root, f)).isDirectory()) continue;
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      cpSync(join(root, f), join(dir, f));
    }
  } else {
    const tar = `${dir}.tar`;
    sh(["git", "archive", "--format=tar", "-o", tar, ref], root);
    sh(["tar", "-xf", tar, "-C", dir], root);
    rmSync(tar, { force: true });
  }
  const problems: string[] = [];
  // The private repo always holds excluded paths; a tree without any is the public copy itself, whose README.md
  // already is the public one (its CI runs this dry run too).
  const isPrivate = walk(dir).some((f) => excluded(f, rules));
  if (existsSync(join(dir, PUBLIC_README))) cpSync(join(dir, PUBLIC_README), join(dir, "README.md"));
  else if (isPrivate) problems.push(`${PUBLIC_README}: missing, so the public README would be the private one`);
  for (const f of walk(dir)) if (excluded(f, rules)) rmSync(join(dir, f), { force: true });
  for (const r of rules) if (r.endsWith("/")) rmSync(join(dir, r), { recursive: true, force: true });
  const files = walk(dir).sort();
  problems.push(...readmeFindings("README.md (public)", readFileSync(join(dir, "README.md"), "utf8"), inList(files)));
  for (const f of files) {
    if (excluded(f, rules)) problems.push(`${f}: an excluded path is still in the export`);
    const text = readText(dir, f);
    problems.push(...secretFindings(f, text ?? ""));
    for (const h of [...scanText(f, f, allow), ...(text === null ? [] : scanText(f, text, allow))]) problems.push(`${f}:${h.line}: banned word [${h.word}]`);
    problems.push(...fixtureFindings(f, text ?? ""));
  }
  return { dir, files, head, problems };
}

/// Step 3 (owner only, with --push): commit the export on the public repo's own history and push main. Never forced.
function push(p: Prepared): void {
  const name = sh(["git", "config", "user.name"]).trim();
  const email = sh(["git", "config", "user.email"]).trim();
  if (name !== AUTHOR_NAME || email !== AUTHOR_EMAIL) throw new Error(`the commit author must be ${AUTHOR_NAME} <${AUTHOR_EMAIL}> (git config has "${name} <${email}>")`);
  const url = sh(["git", "remote", "get-url", "public"]).trim();
  if (url !== PUBLIC_URL) throw new Error(`remote "public" must be ${PUBLIC_URL} (it is ${url})`);
  const env = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_TERMINAL_PROMPT: "0" };
  const work = mkdtempSync(join(tmpdir(), "edger-public-"));
  try {
    sh(["git", "clone", "--quiet", url, work], ROOT, env);
    for (const f of readdirSync(work)) if (f !== ".git") rmSync(join(work, f), { recursive: true, force: true });
    cpSync(p.dir, work, { recursive: true });
    sh(["git", "add", "-A"], work);
    if (!sh(["git", "status", "--porcelain"], work).trim()) {
      console.log("nothing changed since the last publish: nothing pushed");
      return;
    }
    const when = new Date().toISOString().slice(0, 16).replace("T", " ");
    sh(["git", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", `Publish ${when} UTC`], work, env);
    sh(["git", "push", "--quiet", "origin", "HEAD:main"], work, env);
    console.log(`pushed to ${url} (main)`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const doPush = process.argv.includes("--push");
  const fromWorktree = process.argv.includes("--worktree");
  if (doPush && fromWorktree) throw new Error("--worktree is a preview: a publish always exports committed HEAD");
  const p = prepare(fromWorktree);
  const dirs = new Map<string, number>();
  for (const f of p.files) {
    const d = f.includes("/") ? f.split("/").slice(0, 2).join("/") : ".";
    dirs.set(d, (dirs.get(d) ?? 0) + 1);
  }
  console.log(`export of ${fromWorktree ? `the working tree (preview, on top of HEAD ${p.head})` : `private HEAD ${p.head}`}: ${p.files.length} files`);
  if (process.argv.includes("--list")) for (const f of p.files) console.log(`  ${f}`);
  else for (const [d, n] of [...dirs].sort()) console.log(`  ${String(n).padStart(4)}  ${d}`);
  if (p.problems.length) {
    console.log(`\nREFUSED: ${p.problems.length} problem${p.problems.length === 1 ? "" : "s"}`);
    for (const x of p.problems) console.log(`  ${x}`);
    rmSync(p.dir, { recursive: true, force: true });
    process.exit(1);
  }
  console.log("\nchecks: no excluded path, no secret pattern, words check clean, public README links only files in the export");
  try {
    if (doPush) push(p);
    else console.log("prepared only (no --push): nothing committed, no remote touched");
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
}
