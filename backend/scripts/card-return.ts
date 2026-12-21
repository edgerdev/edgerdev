/**
 * Card balance return (spec §3 refundUnused, SPEC_NOTES N-083): takes the unused balance off one card into our
 * izipay account balance and leaves the card frozen. There is no HTTP route for this: only someone with server
 * access can run it. Paying the money on to the user's wallet is done by hand until izipay confirms the payout
 * steps (docs/card-program-stops.md).
 *
 * Usage (Terminal window 1, in backend/; uses the settings in backend/.env):
 *   npm run card-return -- <card id> --yes
 *
 * Prints the card id, the amount returned and whether izipay holds it for review. Never prints a card number,
 * a key or a response body.
 */
import { randomBytes } from "node:crypto";
import { loadConfig } from "../src/config.js";
import { buildCardPlane } from "../src/card/plane.js";
import { CardError } from "../src/card/service.js";
import { centsToUsd } from "../src/card/izipay-api.js";
import { memoryStore } from "../src/lib/store.js";

const [cardId, confirm] = process.argv.slice(2);
if (!cardId || !/^[0-9a-f-]{36}$/.test(cardId) || confirm !== "--yes") {
  process.stderr.write("usage: npm run card-return -- <card id> --yes\n");
  process.exit(1);
}
const config = loadConfig(process.env);
const log = { warn: (m: string) => process.stderr.write(`${m}\n`), error: (m: string) => process.stderr.write(`${m}\n`) };
const plane = await buildCardPlane(config, {
  now: Date.now,
  store: memoryStore(), // the Apple Pay code is not used here
  deliverWebhook: () => Promise.resolve(),
  log,
  alerts: { event: () => undefined, open: () => undefined, clear: () => undefined },
});
if (!plane) {
  process.stderr.write("the card plane is not set up (DATABASE_URL or CARD_DATA_ENC_KEY is empty)\n");
  process.exit(1);
}
try {
  const r = await plane.service.returnBalance(cardId, `return-${cardId}-${randomBytes(4).toString("hex")}`);
  process.stdout.write(`card ${cardId.slice(0, 8)}: ${r.amountReturnedCents === null ? "amount not given" : `$${centsToUsd(r.amountReturnedCents)}`} returned to the izipay account balance${r.pendingReview ? " (held for izipay's review)" : ""}; card frozen\n`);
} catch (e) {
  process.stderr.write(`not returned: ${e instanceof CardError ? e.message : (e as Error).name}\n`);
  process.exitCode = 1;
} finally {
  await plane.close();
}
