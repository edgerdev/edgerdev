/**
 * Makes a dev Ed25519 pair for STTMA Official preset signing (spec §4.3.8) and writes both straight into backend/.env.
 * Prints nothing secret: only the public key, which is public by design (the frontend bakes it in).
 * Refuses to replace a pair that is already there unless --replace is given (every signature would need redoing).
 *
 *   npm run indicators:keys
 */
import { existsSync, readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import { rawPublic } from "../src/indicators/sign.js";
import { saveEnv } from "./lib/env-file.js";

const envFile = fileURLToPath(new URL("../.env", import.meta.url));
const env = existsSync(envFile) ? parse(readFileSync(envFile)) : {};
if (env.INDICATOR_SIGNING_PRIVATE_KEY && !process.argv.includes("--replace")) {
  process.stdout.write("A signing pair is already in backend/.env. Nothing changed.\n");
  process.exit(0);
}
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const priv = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const pub = rawPublic(publicKey);
saveEnv(envFile, { INDICATOR_SIGNING_PRIVATE_KEY: priv, INDICATOR_SIGNING_PUBLIC_KEY: pub });
process.stdout.write(`Saved a new signing pair in backend/.env. Public key (a public value, may be shared): ${pub}\n`);
