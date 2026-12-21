/// CI gate: fails if a banned word appears in any file git would commit (playbook 11; Overview §8).
///   npx tsx tools/banned-words.ts [root]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALL, type Rule } from "./lib/words.ts";
import { isMain, readText, repoFiles, ROOT } from "./lib/repo.ts";

export type Allow = { path: string; word: string; reason: string };
export type Hit = { file: string; line: number; word: string; text: string };

export function parseAllow(text: string): Allow[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const m = /^(\S+)\s+(\*|.+?)\s+#\s*(.+)$/.exec(l);
      if (!m) throw new Error(`banned-words-allow.txt: every line needs a path, a word and a # reason: ${l}`);
      return { path: m[1]!, word: m[2]!.trim(), reason: m[3]! };
    });
}

const allowed = (file: string, word: string, allow: Allow[]) =>
  allow.some((a) => (a.path.endsWith("/") ? file.startsWith(a.path) : file === a.path) && (a.word === "*" || a.word.toLowerCase() === word.toLowerCase()));

export function scanText(file: string, text: string, allow: Allow[] = [], rules: Rule[] = ALL): Hit[] {
  const hits: Hit[] = [];
  text.split("\n").forEach((line, i) => {
    // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- fixed, linear regexes built in this repo; input is our own files
    for (const r of rules) if (r.re.test(line) && !allowed(file, r.word, allow)) hits.push({ file, line: i + 1, word: r.word, text: line.trim().slice(0, 120) });
  });
  return hits;
}

export function scan(root = ROOT): Hit[] {
  const allow = parseAllow(readFileSync(join(root, "tools/banned-words-allow.txt"), "utf8"));
  return repoFiles(root).flatMap((file) => {
    const pathHits = scanText(file, file, allow).map((h) => ({ ...h, line: 0, text: "(file name)" }));
    const text = readText(root, file);
    return [...pathHits, ...(text === null ? [] : scanText(file, text, allow))];
  });
}

if (isMain(import.meta.url)) {
  const hits = scan(process.argv[2] ?? ROOT);
  for (const h of hits) console.error(`${h.file}:${h.line}  [${h.word}]  ${h.text}`);
  if (hits.length) {
    console.error(`banned-words: ${hits.length} hit(s)`);
    process.exit(1);
  }
  console.log("banned-words: clean");
}
