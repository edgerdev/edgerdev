/**
 * Writes settings into backend/.env without printing them (a secret izipay shows once goes straight to the file).
 * Existing lines for the same names are replaced; the file is kept readable by its owner only.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";

export function saveEnv(path: string, values: Record<string, string>): string[] {
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  if (lines.at(-1) === "") lines.pop();
  const saved: string[] = [];
  for (const [k, v] of Object.entries(values)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(k) || /[\r\n]/.test(v)) throw new Error(`refused to write ${k}`);
    const i = lines.findIndex((l) => l.startsWith(`${k}=`));
    if (i >= 0) lines[i] = `${k}=${v}`;
    else lines.push(`${k}=${v}`);
    saved.push(k);
  }
  writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return saved;
}
