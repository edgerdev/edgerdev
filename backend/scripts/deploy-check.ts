/**
 * Check after a deploy (docs/DEPLOY.md). Read-only against the server: no orders, no money, a throwaway wallet made
 * in memory for sign-in. Prints one PASS/FAIL line per check and exits 1 on any failure.
 *
 *   npx tsx scripts/deploy-check.ts <baseUrl> [--network test|live] [--cards on|off] [--image <docker tag>] [--out file.json]
 *
 * --network  what /status.json must report (default: test)
 * --cards    whether the card plane must be on or off (default: off)
 * --origin   the site origin the checks present (the live streams refuse other origins once ALLOWED_ORIGINS is
 *            set, and live mode sets it to https://edgerone.org by default, N-132); default: --site, else
 *            https://edgerone.org with --network live, else none
 * --image    also prove, with that docker image, that test cards are refused on production and that live mode
 *            refuses to start without CONFIRM_MAINNET (runs two throwaway containers, no network access needed)
 *
 * Build fingerprint (written by scripts/deploy.sh, docs/DEPLOY.md §9); /health is not changed for it (N-036):
 * --fingerprint <file>     the expected build
 * --site <url>             every frontend file served at url must match it byte for byte, with the same CSP header;
 *                          with --network live the site must not be built for the local backend
 * --compose <file>         the running backend container (docker compose service "backend") must be the built image
 * --ssh <user@host> with --remote-compose-dir <dir> (Docker) or --remote-dist <dir> (PM2): the same, on a server
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { Wallet } from "ethers";
import { client, recorder } from "./lib/client.js";
import { compareFiles, compareSite, parseShaList, siteIsLocal, type Fingerprint } from "./lib/fingerprint.js";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? fallback) : fallback;
};
const base = (args.find((a) => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--")) ?? "http://127.0.0.1:3011").replace(/\/$/, "");
const wantNetwork = flag("network", "test");
const wantCards = flag("cards", "off");
const image = flag("image", "");
const out = flag("out", "");

const origin = flag("origin", "") || (flag("site", "") ? new URL(flag("site", "")).origin : wantNetwork === "live" ? "https://edgerone.org" : "");
const c = client(base, origin ? { origin } : {});
const r = recorder();
process.stdout.write(`Checking ${base} (network ${wantNetwork}, cards ${wantCards})\n`);

await r.check("health", async () => {
  const h = await c.get("/health");
  const b = h.status === 200 ? h.json<{ status: string; version: string }>() : null;
  return { ok: b?.status === "ok", detail: `${String(h.status)} version ${b?.version ?? "?"}` };
});

let status: Record<string, unknown> | null = null;
await r.check("status page (HTML and JSON)", async () => {
  const page = await c.get("/status");
  const j = await c.get("/status.json");
  status = j.status === 200 ? j.json() : null;
  return { ok: page.status === 200 && page.text.includes("EDGER ONE status") && status !== null, detail: `/status ${String(page.status)}, /status.json ${String(j.status)}` };
});

await r.check(`network mode is ${wantNetwork}`, () => {
  const n = typeof status?.network === "string" ? status.network : "missing";
  const ok = wantNetwork === "live" ? n === "live" : n.startsWith("test mode");
  return Promise.resolve({ ok, detail: n });
});

await r.check("live stream /ws (Hyperliquid allMids)", () => c.ws("/ws", [{ method: "subscribe", subscription: { type: "allMids" } }], (m) => m.channel === "allMids"));
await r.check("live stream /aster-stream (Aster mark price)", () => c.ws("/aster-stream?streams=btcusdt@markPrice", [], (m) => typeof m.stream === "string"));

const wallet = Wallet.createRandom();
let token = "";
await r.check("sign-in (SIWE, throwaway wallet) and session", async () => {
  token = await c.signIn(wallet);
  const s = await c.get("/api/auth/session", token);
  return { ok: s.status === 200 && s.json<{ address: string }>().address === wallet.address, detail: `session ${String(s.status)}` };
});
await r.check("fresh-auth gate (401 before, 200 after)", async () => {
  const before = await c.call("POST", "/api/auth/canary/reveal", { token });
  const fresh = await c.freshAuth(wallet, token);
  const after = await c.call("POST", "/api/auth/canary/reveal", { token });
  return { ok: before.status === 401 && fresh === 200 && after.status === 200, detail: `before ${String(before.status)}, fresh ${String(fresh)}, after ${String(after.status)}` };
});

await r.check(`card plane flag is ${wantCards}`, async () => {
  const p = await c.get("/v1/app/cards/pricing", token);
  const card = status?.card as { enabled?: boolean; mode?: string } | undefined;
  const ok = wantCards === "on" ? p.status === 200 && card?.enabled === true : p.status === 404 && card?.enabled === false;
  return { ok, detail: `pricing ${String(p.status)}, status page card ${card?.enabled ? `on (${card.mode ?? ""})` : "off"}` };
});

await r.check("no test cards on a live server", () => {
  const card = status?.card as { enabled?: boolean; mode?: string } | undefined;
  const testCards = card?.enabled === true && (card.mode ?? "").startsWith("test");
  return Promise.resolve({ ok: !(wantNetwork === "live" && testCards), detail: wantNetwork === "live" ? (testCards ? "live server shows test cards" : "none") : "test network: test cards allowed (izipay sandbox on the public testnet, N-147)" });
});

if (image) {
  const run = (env: Record<string, string>) => {
    const e = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    const p = spawnSync("docker", ["run", "--rm", "--network", "none", ...e, image], { encoding: "utf8", timeout: 60_000 });
    return { code: p.status, text: `${p.stdout}${p.stderr}` };
  };
  await r.check("production refuses test cards (izipay mock, Relay stub)", () => {
    const p = run({ NODE_ENV: "production", CARDS_ENABLED: "true", CARD_DATA_ENC_KEY: "x".repeat(40), DATABASE_URL: "postgres://none:1/x" });
    return Promise.resolve({ ok: p.code === 1 && /refusing to start/.test(p.text), detail: `exit ${String(p.code)}: ${(/could not start: [^\n]{0,90}/.exec(p.text) ?? ["no refusal"])[0]}` });
  });
  await r.check("live mode refuses to start without CONFIRM_MAINNET", () => {
    const p = run({ NODE_ENV: "production", NETWORK_MODE: "live" });
    return Promise.resolve({ ok: p.code === 1 && /live mode refused/.test(p.text) && /CONFIRM_MAINNET is not the expected value/.test(p.text), detail: `exit ${String(p.code)}` });
  });
}

const fpFile = flag("fingerprint", "");
if (fpFile) {
  const fp = JSON.parse(readFileSync(fpFile, "utf8")) as Fingerprint;
  const site = flag("site", "");
  const shown = (d: string[]) => (d.length ? `${String(d.length)} differ: ${d.slice(0, 3).join("; ")}${d.length > 3 ? " ..." : ""}` : "");
  if (fp.site) {
    await r.check("frontend files match the build fingerprint", async () => {
      if (!site) return { ok: false, detail: "no --site URL given" };
      const d = await compareSite(site, fp.site as NonNullable<Fingerprint["site"]>);
      return { ok: d.length === 0, detail: shown(d) || `${String(Object.keys(fp.site?.files ?? {}).length - 1)} files and the CSP header match (commit ${fp.commit.slice(0, 7)})` };
    });
    if (wantNetwork === "live")
      await r.check("frontend built for the production backend", () => Promise.resolve({ ok: !siteIsLocal(fp.site?.csp ?? ""), detail: siteIsLocal(fp.site?.csp ?? "") ? "built for 127.0.0.1: rebuild with NEXT_PUBLIC_BACKEND_URL=https://api.edgerone.org" : "yes" }));
  }
  if (fp.backend) {
    const sh = (cmd: string, argv: string[]) => {
      const p = spawnSync(cmd, argv, { encoding: "utf8", timeout: 120_000 });
      return p.status === 0 ? p.stdout : null;
    };
    const quote = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
    const host = flag("ssh", ""), compose = flag("compose", ""), rCompose = flag("remote-compose-dir", ""), rDist = flag("remote-dist", "");
    await r.check("backend matches the build fingerprint", () => {
      if (fp.backend?.image) {
        let running: string | null;
        if (compose) {
          const id = sh("docker", ["compose", "-f", compose, "ps", "-q", "backend"])?.trim();
          running = id ? (sh("docker", ["inspect", "--format", "{{.Image}}", id])?.trim() ?? null) : null;
        } else if (host && rCompose) running = sh("ssh", ["--", host, `cd ${quote(rCompose)} && docker inspect --format '{{.Image}}' "$(docker compose ps -q backend)"`])?.trim() ?? null;
        else return Promise.resolve({ ok: false, detail: "give --compose, or --ssh with --remote-compose-dir" });
        return Promise.resolve({ ok: running === fp.backend.image, detail: running === fp.backend.image ? `running image ${running.slice(0, 19)} is the built one` : `running ${running?.slice(0, 19) ?? "unknown"}, built ${fp.backend.image.slice(0, 19)}` });
      }
      if (!host || !rDist) return Promise.resolve({ ok: false, detail: "give --ssh with --remote-dist" });
      const listed = sh("ssh", ["--", host, `cd ${quote(rDist)} && find dist -type f -print0 | sort -z | xargs -0 sha256sum`]);
      const d = compareFiles(fp.backend?.files ?? {}, parseShaList(listed ?? "", "dist/"));
      return Promise.resolve({ ok: listed !== null && d.length === 0, detail: listed === null ? "could not read the server's dist/" : shown(d) || `${String(Object.keys(fp.backend?.files ?? {}).length)} dist files match` });
    });
  }
}

const failed = r.failed();
process.stdout.write(`\n${String(r.passed())} of ${String(r.checks.length)} checks passed${failed.length ? `. FAILED: ${failed.map((f) => f.name).join(", ")}` : ""}\n`);
if (out) writeFileSync(out, `${JSON.stringify({ base, at: new Date().toISOString(), network: wantNetwork, cards: wantCards, image: image || null, passed: r.passed(), total: r.checks.length, checks: r.checks }, null, 2)}\n`);
process.exit(failed.length ? 1 : 0);
