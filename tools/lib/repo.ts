import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(import.meta.dirname, "..", "..");

export const git = (args: string[], cwd = ROOT): string => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

/// Every file git would commit: tracked plus new files that are not ignored.
export function repoFiles(root = ROOT): string[] {
  return git(["ls-files", "--cached", "--others", "--exclude-standard"], root)
    .split("\n")
    .filter(Boolean)
    .filter((f) => existsSync(join(root, f)) && statSync(join(root, f)).isFile());
}

const LOCKFILES = /(^|\/)(package-lock\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock)$/;

/// Readable text, or null for binaries and lockfiles.
export function readText(root: string, file: string): string | null {
  if (LOCKFILES.test(file)) return null;
  const buf = readFileSync(join(root, file));
  if (buf.subarray(0, 8000).includes(0)) return null;
  return buf.toString("utf8");
}

/// True when the module is the script being run (Node 20 has no import.meta.main).
export const isMain = (url: string): boolean => process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(url);
