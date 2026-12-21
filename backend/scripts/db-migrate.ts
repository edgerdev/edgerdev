/** Applies the card-plane migrations to DATABASE_URL (from backend/.env). Usage: npm run db:migrate */
import "dotenv/config";
import { migrate, openDb } from "../src/card/db.js";

const url = process.env.DATABASE_URL ?? "";
if (!url) {
  process.stderr.write("DATABASE_URL is empty: nothing to migrate\n");
  process.exit(1);
}
const db = openDb(url);
const { pool } = db;
try {
  const applied = await migrate(pool);
  process.stdout.write(applied.length ? `applied: ${applied.join(", ")}\n` : "already up to date\n");
} finally {
  await db.close();
}
