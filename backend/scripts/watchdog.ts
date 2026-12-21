// The watchdog itself is src/watchdog.ts (built into dist/ for the server). This dev entry reads backend/.env first.
import "dotenv/config";
import "../src/watchdog.js";
