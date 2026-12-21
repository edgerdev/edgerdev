/**
 * Watchdog (playbook 06b, SPEC_NOTES N-056): the server cannot report its own death, so this small process
 * checks GET /health once a minute from outside and posts "server-down" to the alert group after 3 failed checks
 * in a row, and "cleared" when it answers again. Run it beside the server (its own process or service).
 * Usage: npm run watchdog (dev, reads backend/.env); on the server it is built to dist/watchdog.js and runs as its own
 * service beside the backend (docs/DEPLOY.md §10), with the backend's settings files.
 */
import { createAlerts } from "./alerts/alerts.js";
import { memoryStore } from "./lib/store.js";

const port = process.env.PORT?.trim() || "3011";
const url = process.env.WATCHDOG_URL?.trim() || `http://127.0.0.1:${port}/health`;
const alerts = createAlerts({
  token: process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "",
  chatId: process.env.ALERT_CHAT_ID?.trim() ?? "",
  fetch: (u, i) => fetch(u, i),
  store: memoryStore(Date.now),
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: { warn: (m) => process.stderr.write(`${m}\n`) },
});
let fails = 0;
const check = async () => {
  let ok: boolean;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    ok = res.ok;
  } catch {
    ok = false;
  }
  if (ok) {
    fails = 0;
    alerts.sink.clear("server-down", "the backend answers /health again");
  } else if (++fails >= 3) {
    alerts.sink.open("server-down", { what: `The backend has not answered /health for ${String(fails)} checks in a row.`, where: `backend on port ${port}`, action: "Tell the owner and the dev at once." });
  }
  alerts.repeat();
};
process.stdout.write(`watchdog: checking the backend /health every 60 s${alerts.enabled ? "" : " (alerts off: token or chat id empty)"}\n`);
await check();
setInterval(() => void check(), 60_000);
