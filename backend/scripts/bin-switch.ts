/**
 * BIN-shutdown switch (spec §9 program redundancy, SPEC_NOTES N-051): sends new cards to provider B (or back to
 * A). Existing cards stay with the provider that issued them and keep the same reload flow. There is no HTTP
 * route for this: only someone with server access can run it. The running server posts the "bin-switch" alert
 * and shows the new state on the status page.
 *
 * Usage (Terminal window 2 signed in to the server, in backend/):
 *   npm run bin-switch -- status
 *   npm run bin-switch -- b "izipay BIN shut down" --yes
 *   npm run bin-switch -- a "izipay BIN back" --yes
 */
import "dotenv/config";
import { eq } from "drizzle-orm";
import { cardProgramState, migrate, openDb } from "../src/card/db.js";

const [target, reason, confirm] = process.argv.slice(2);
const url = process.env.DATABASE_URL ?? "";
if (!url) {
  process.stderr.write("DATABASE_URL is empty: the card plane database is not set\n");
  process.exit(1);
}
const db = openDb(url);
try {
  await migrate(db.pool);
  const [row] = await db.db.select().from(cardProgramState);
  if (target === "status" || target === undefined) {
    process.stdout.write(`new cards go to provider ${row?.activeProvider ?? "a"} (since ${row?.changedAt.toISOString() ?? "start"}, reason: ${row?.reason ?? "initial"})\n`);
  } else if ((target === "a" || target === "b") && reason && reason.length <= 200 && confirm === "--yes") {
    if (row?.activeProvider === target) process.stdout.write(`already on provider ${target}: nothing changed\n`);
    else {
      await db.db.update(cardProgramState).set({ activeProvider: target, reason, changedAt: new Date() }).where(eq(cardProgramState.id, 1));
      process.stdout.write(`switched: new cards now go to provider ${target}\n`);
    }
  } else {
    process.stderr.write('usage: npm run bin-switch -- status | a "reason" --yes | b "reason" --yes\n');
    process.exitCode = 1;
  }
} finally {
  await db.close();
}
