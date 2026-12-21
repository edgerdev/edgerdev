/**
 * Publishing STTMA Official presets (spec §4.3.8). Signs with INDICATOR_SIGNING_PRIVATE_KEY from backend/.env (or the
 * environment) and never prints it.
 *
 *   npm run indicators:publish -- migration <version> <payload.json> <published-at ISO> "<changelog>" <out.sql>
 *       writes a migration that inserts that signed version (how Official v1 shipped: migrations/0008)
 *   npm run indicators:publish -- resign
 *       re-signs every stored version with the current key (after the live key replaces the dev key), using
 *       DATABASE_URL; checks each new signature before saving it
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import pg from "pg";
import { checkCharts } from "../src/indicators/charts.js";
import { loadSigningKeys, signOfficial, verifyOfficial } from "../src/indicators/sign.js";
import { IndicatorStore } from "../src/indicators/store.js";

const envFile = fileURLToPath(new URL("../.env", import.meta.url));
const env = { ...(existsSync(envFile) ? parse(readFileSync(envFile)) : {}), ...process.env };
const keys = loadSigningKeys(env.INDICATOR_SIGNING_PRIVATE_KEY ?? "", env.INDICATOR_SIGNING_PUBLIC_KEY ?? "");
if ("problem" in keys) {
  process.stderr.write(`${keys.problem}. Run: npm run indicators:keys\n`);
  process.exit(1);
}
const [mode, ...args] = process.argv.slice(2);

if (mode === "migration") {
  const [v, payloadFile, publishedAt, changelog, out] = args;
  const version = Number(v);
  if (!Number.isInteger(version) || version < 1 || !payloadFile || !publishedAt || !out || changelog === undefined) {
    process.stderr.write("usage: migration <version> <payload.json> <published-at ISO> <changelog> <out.sql>\n");
    process.exit(1);
  }
  const iso = new Date(publishedAt).toISOString();
  if (iso !== publishedAt) throw new Error(`published-at must be written exactly as ${iso}`);
  const payload = JSON.parse(readFileSync(payloadFile, "utf8")) as { charts: unknown };
  const why = checkCharts(payload.charts, true);
  if (why) throw new Error(`payload refused: ${why}`);
  const body = { version, publishedAt: iso, payload, changelog };
  const sig = signOfficial(body, keys.privateKey);
  if (!verifyOfficial(body, sig, keys.publicKey)) throw new Error("signature check failed");
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const sql = `-- STTMA Official preset v${String(version)} (spec §4.3.8), signed with the project's Ed25519 key
-- (public key ${keys.publicRaw}). Written by: npm run indicators:publish -- migration. Do not edit by hand: any
-- change breaks the signature and the backend refuses to serve it.
INSERT INTO indicator_presets_official (version, published_at, payload, changelog, signature) VALUES (
  ${String(version)},
  ${q(iso)},
  ${q(JSON.stringify(payload))}::jsonb,
  ${q(changelog)},
  decode(${q(sig.toString("hex"))}, 'hex')
);
`;
  writeFileSync(out, sql);
  process.stdout.write(`wrote ${out} (version ${String(version)}, public key ${keys.publicRaw})\n`);
} else if (mode === "resign") {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is missing");
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
  try {
    const store = new IndicatorStore(pool);
    for (const r of await store.allOfficial()) {
      if (verifyOfficial(r, r.signature, keys.publicKey)) {
        process.stdout.write(`v${String(r.version)}: already signed with this key\n`);
        continue;
      }
      const sig = signOfficial(r, keys.privateKey);
      if (!verifyOfficial(r, sig, keys.publicKey)) throw new Error(`v${String(r.version)}: signature check failed`);
      await store.setSignature(r.version, sig);
      process.stdout.write(`v${String(r.version)}: re-signed\n`);
    }
  } finally {
    await pool.end();
  }
} else {
  process.stderr.write("usage: indicators:publish -- migration ... | resign\n");
  process.exit(1);
}
