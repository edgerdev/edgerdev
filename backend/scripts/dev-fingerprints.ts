/**
 * Writes config/dev-secret-fingerprints.json (SPEC_NOTES N-059): short SHA-256 fingerprints of every dev secret, so a
 * live boot can refuse a secret that was never rotated (spec §10). Sources: the rotated secrets in backend/.env, and
 * every long quoted string in the tests and the CI file (fixed test values). Never prints a value.
 *
 *   npm run dev-fingerprints            write the file
 *   npm run dev-fingerprints -- --check  exit 1 if the file is missing a current dev value
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import { FINGERPRINT_FILE, fingerprint, loadDevFingerprints, ROTATED_SECRETS } from "../src/launch-guard.js";

const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const values = new Set<string>();

const envFile = root(".env");
if (existsSync(envFile)) {
  const env = parse(readFileSync(envFile));
  for (const name of Object.keys(ROTATED_SECRETS)) {
    const v = env[name]?.trim();
    if (v) values.add(v);
  }
}
const quoted = (text: string) => {
  for (const m of text.matchAll(/"([^"\s]{24,200})"/g)) if (m[1]) values.add(m[1]);
};
for (const f of readdirSync(root("test"))) if (f.endsWith(".ts")) quoted(readFileSync(root(`test/${f}`), "utf8"));
const ci = root("../.github/workflows/ci.yml");
if (existsSync(ci)) quoted(readFileSync(ci, "utf8"));

const prints = [...new Set([...values].map(fingerprint))].sort();
if (process.argv.includes("--check")) {
  const have = loadDevFingerprints();
  const missing = prints.filter((p) => !have.has(p)).length;
  process.stdout.write(missing ? `out of date: ${String(missing)} dev value(s) not in the file. Run: npm run dev-fingerprints\n` : "up to date\n");
  process.exit(missing ? 1 : 0);
}
// keep older prints too: a value that was dev once stays refused for live
const all = [...new Set([...loadDevFingerprints(), ...prints])].sort();
writeFileSync(FINGERPRINT_FILE, `${JSON.stringify({ note: "Short SHA-256 fingerprints of dev and test secrets. A live boot refuses any of them (SPEC_NOTES N-059). Values cannot be recovered from these.", fingerprints: all }, null, 2)}\n`);
process.stdout.write(`saved ${String(all.length)} fingerprints\n`);
