/// README check for this copy (playbook 03 §7): every relative link in README.md points at a file or folder of
/// this repository, every anchor matches a heading, both badge workflows exist, every H2 is in Contents, no long
/// dash. Runs on plain Node, no packages: the public repo's pre-launch CI uses it too.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inList, readmeFindings } from "./lib/readme.ts";
import { isMain, repoFiles, ROOT } from "./lib/repo.ts";

if (isMain(import.meta.url)) {
  const problems = readmeFindings("README.md", readFileSync(join(ROOT, "README.md"), "utf8"), inList(repoFiles()));
  for (const p of problems) console.log(p);
  console.log(problems.length ? `readme-check: ${problems.length} problem(s)` : "readme-check: clean");
  process.exit(problems.length ? 1 : 0);
}
