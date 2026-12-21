/**
 * Sends ONE test alert to the alert group (SPEC_NOTES N-056). Reads TELEGRAM_BOT_TOKEN and ALERT_CHAT_ID from
 * backend/.env; prints only "sent" or why not, never the token.
 * Usage (Terminal window 1, in backend/): npm run alert:test
 */
import "dotenv/config";
import { createAlerts, formatAlert } from "../src/alerts/alerts.js";
import { memoryStore } from "../src/lib/store.js";

const token = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
const chatId = process.env.ALERT_CHAT_ID?.trim() ?? "";
if (!token || !chatId) {
  process.stderr.write(`not sent: ${!token ? "TELEGRAM_BOT_TOKEN" : "ALERT_CHAT_ID"} is empty in backend/.env\n`);
  process.exit(1);
}
const alerts = createAlerts({
  token,
  chatId,
  fetch: (u, i) => fetch(u, i),
  store: memoryStore(Date.now),
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: { warn: (m) => process.stderr.write(`${m}\n`) },
});
const text = formatAlert("alert", "test-alert", { what: "This is a test. The alert bot can post in this group.", where: "backend alert setup", action: "Nothing. No action needed." }, "yellow");
const ok = await alerts.test(text);
process.stdout.write(ok ? "sent: check the Alert Test group\n" : "not sent: Telegram refused it (check the bot is still admin in the group)\n");
process.exit(ok ? 0 : 1);
