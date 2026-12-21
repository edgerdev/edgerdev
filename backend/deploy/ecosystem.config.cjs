// PM2 settings for a VPS (docs/DEPLOY.md). The server's settings live in .env beside this file (owner-written,
// never committed); dotenv reads it at start. One process: the WS relay and the reconcile loop keep state in memory.
module.exports = {
  apps: [
    {
      name: "edger-one-backend",
      script: "dist/index.js",
      instances: 1,
      exec_mode: "fork",
      max_memory_restart: "512M",
      kill_timeout: 10000,
      env: { NODE_ENV: "production", PORT: "3011" },
    },
  ],
};
