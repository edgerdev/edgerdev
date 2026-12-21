/// CI gate: fails if any file git would commit is a secrets file or holds a secret pattern (playbook 07b §3).
///   npx tsx tools/secrets-check.ts [root]
import { secretFindings } from "./lib/secrets.ts";
import { isMain, readText, repoFiles, ROOT } from "./lib/repo.ts";

export function scan(root = ROOT): string[] {
  return repoFiles(root).flatMap((f) => secretFindings(f, readText(root, f) ?? ""));
}

if (isMain(import.meta.url)) {
  const found = scan(process.argv[2] ?? ROOT);
  for (const x of found) console.error(x);
  if (found.length) {
    console.error(`secrets-check: ${found.length} finding(s)`);
    process.exit(1);
  }
  console.log("secrets-check: clean");
}
