/**
 * Fastify entry (spec §1, §4.1). Boot order: CORS → rate-limit → Redis → routes under /api → listen → WS relay.
 * A taken port is a hard exit, never a fallback (spec §1).
 */
import proxyAddr from "@fastify/proxy-addr";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import "./types.js";
import { assertCardIsolation } from "./card/adapter.js";
import { assertLaunchMode } from "./launch-guard.js";
import type { CardDb } from "./card/db.js";
import { createAlerts, NO_ALERTS, type AlertSink } from "./alerts/alerts.js";
import { createMonitor, venueProbes, type Monitor, type Probe } from "./alerts/monitor.js";
import { createGeoip, geofence, type Geoip } from "./card/geoip.js";
import { buildCardPlane, IZIPAY_WEBHOOK_PATH, PROVIDER_B_WEBHOOK_PATH, providerBScope, providerScope, type CardPlane } from "./card/plane.js";
import { createScreening, type Screener, type Screening } from "./card/screening.js";
import { statusRoutes } from "./routes/status.js";
import { cardRoutes } from "./card/routes.js";
import { migrate, openDb } from "./card/db.js";
import { IndicatorStore } from "./indicators/store.js";
import { indicatorRoutes } from "./routes/indicators.js";
import { SIGNATURE_HEADER, webhookRoutes } from "./card/webhooks.js";
import { loadConfig, type CardTimers, type Config } from "./config.js";
import type { Ctx } from "./context.js";
import { createAgentKeystore } from "./lib/agent-keystore.js";
import { createCache } from "./lib/cache.js";
import { UpstreamError } from "./lib/cached-proxy.js";
import type { FetchLike } from "./lib/fetcher.js";
import { fetchImageGuarded, SeenImages, type ImageFetcher } from "./lib/image-guard.js";
import { fallbackStore, memoryStore, type Store } from "./lib/store.js";
import { registerCors } from "./plugins/cors.js";
import { registerRateLimit } from "./plugins/rate-limit.js";
import { registerRedis } from "./plugins/redis.js";
import { asterHeaders, ASTER_HOSTS, asterRoutes } from "./routes/aster.js";
import { healthRoutes } from "./routes/health.js";
import { hlRoutes, HL_BASE } from "./routes/hl.js";
import { marketDataRoutes } from "./routes/market-data.js";
import { newsRoutes } from "./routes/news.js";
import { rssRoutes } from "./routes/rss.js";
import { sessionRoutes } from "./routes/session.js";
import { swapRoutes } from "./routes/swap.js";
import { startRelay, type Relay } from "./ws/relay.js";

/** The backend version, read from package.json (served by /health). */
export const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** Headers and fields never written to logs (spec §2: keys never cross the browser boundary or reach a log). */
export const REDACT = ["req.headers.authorization", "req.headers.cookie", "req.headers['x-lifi-api-key']", "req.headers['x-mbx-apikey']", "req.headers['x-izipay-signature']"];

/** Test and tooling overrides. Production uses the real ones. */
export type Deps = {
  /** Dev-secret fingerprints for the live guard (tests); default: config/dev-secret-fingerprints.json. */
  devPrints?: ReadonlySet<string>;
  fetch?: FetchLike;
  store?: Store;
  fetchImage?: ImageFetcher;
  now?: () => number;
  logger?: boolean;
  logStream?: NodeJS.WritableStream;
  /** Card plane (tests): a migrated pool, shorter timers, a fake sleep, a short invoice lifetime. */
  cardDb?: CardDb;
  /** STTMA presets (tests): a migrated pool; otherwise the card pool in tests, or DATABASE_URL. */
  indicatorDb?: CardDb;
  cardTimers?: Partial<CardTimers>;
  sleep?: (ms: number) => Promise<void>;
  invoiceTtlMs?: number;
  /** Mock izipay sandbox limits (tests). */
  mockLimits?: { maxTestCards?: number; ratePerMin?: number; closedCardTypes?: readonly string[]; sandboxShapes?: boolean };
  /** Tests: alerts, screening, IP-country lookup and venue probes without the network. */
  alerts?: AlertSink;
  screen?: Screener;
  geo?: { lookup: (ip: string) => string | null; ready: () => boolean };
  venues?: Record<string, Probe>;
};

/** Background jobs and alerting, started by `start()` (tests drive them directly). */
export type Ops = { alerts: AlertSink; telegram: ReturnType<typeof createAlerts>; monitor: Monitor; screening: Screening | null; geoip: Geoip | null };

/** Webhook signature failures in this window, at this count, raise one alarm (SPEC_NOTES N-056). */
export const HMAC_FAIL_WINDOW_MS = 5 * 60_000;
export const HMAC_FAIL_THRESHOLD = 10;

/** Builds the app without listening. With `deps.store` no Redis connection is made. */
export async function buildServer(config: Config = loadConfig(), deps: Deps = {}): Promise<{ app: FastifyInstance; ctx: Ctx; cards: CardPlane | null; ops: Ops }> {
  // The test/live switch and live/mock isolation are checked before anything else starts (spec §8, §10; N-059).
  assertLaunchMode({ config, ...(deps.devPrints ? { devPrints: deps.devPrints } : {}) });
  assertCardIsolation(config);
  const app = Fastify({
    logger: (deps.logger ?? config.nodeEnv !== "test")
      ? { level: config.nodeEnv === "production" ? "info" : "debug", redact: { paths: REDACT, censor: "[hidden]" }, ...(deps.logStream ? { stream: deps.logStream } : {}) }
      : false,
    bodyLimit: 256 * 1024,
    // Off unless TRUST_PROXY names the proxy addresses; never "trust everyone" (SPEC_NOTES N-028).
    trustProxy: config.trustProxy.length > 0 ? [...config.trustProxy] : false,
  });

  // Every answer: no MIME sniffing; anything that is not JSON (feeds, upstream text, images) cannot run script
  // even when opened directly on the app's origin behind the frontend rewrites.
  app.addHook("onSend", (_req, reply, payload, done) => {
    reply.header("x-content-type-options", "nosniff");
    const type = String(reply.getHeader("content-type") ?? "");
    if (!type.startsWith("application/json")) reply.header("content-security-policy", "default-src 'none'; sandbox");
    done(null, payload);
  });

  // 1. CORS, 2. rate-limit, 3. Redis (spec §1 boot order)
  await registerCors(app, config);
  await registerRateLimit(app, config);
  let store: Store;
  if (deps.store) {
    const injected = deps.store;
    app.decorate("redisOk", injected.available());
    store = injected;
  } else store = await registerRedis(app, config);

  const now = deps.now ?? Date.now;
  const ctx: Ctx = {
    config,
    fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
    cache: createCache(store),
    store,
    authStore: fallbackStore(store, memoryStore(now)),
    keystore: createAgentKeystore(store, config.agentKeyEncryptionSecret, now),
    fetchImage: deps.fetchImage ?? fetchImageGuarded,
    seenImages: new SeenImages(),
    now,
  };

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    if (err instanceof UpstreamError) return reply.code(err.status === 502 || err.status === 504 ? err.status : 502).send({ error: err.message });
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      req.log.error({ err: { message: err.message, name: err.name } }, "request failed");
      return reply.code(500).send({ error: "something went wrong" });
    }
    return reply.code(status).send({ error: err.message });
  });

  // alerts to the Telegram alert group (playbook 06b; off while TELEGRAM_BOT_TOKEN or ALERT_CHAT_ID is empty)
  const telegram = createAlerts({
    token: config.telegramBotToken,
    chatId: config.alertChatId,
    staffChatId: config.staffChatId,
    fetch: ctx.fetch,
    store: ctx.authStore,
    now,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    log: { warn: (m) => app.log.warn(m) },
  });
  const alerts = deps.alerts ?? (telegram.enabled ? telegram.sink : NO_ALERTS);

  // 4. routes: /health at the root (spec §4.1, §13), everything else under /api
  await app.register(healthRoutes(VERSION));
  await app.register(
    async (api) => {
      await api.register(hlRoutes(ctx));
      await api.register(asterRoutes(ctx));
      await api.register(marketDataRoutes(ctx));
      await api.register(swapRoutes(ctx));
      await api.register(newsRoutes(ctx));
      await api.register(rssRoutes(ctx));
      await api.register(sessionRoutes(ctx));
    },
    { prefix: "/api" },
  );

  // 5. card plane, only with CARDS_ENABLED=true (SPEC_NOTES N-038); spec §6 paths at the root
  let cards: CardPlane | null = null;
  let screening: Screening | null = null;
  let geoip: Geoip | null = null;
  if (config.cardsEnabled) {
    screening = createScreening({
      store,
      fetch: ctx.fetch,
      now,
      log: { warn: (m) => app.log.warn(m), info: (m) => app.log.info(m) },
      onRefreshFailed: (source) => alerts.event("screening-refresh-failed", { what: `The ${source} screening list could not be refreshed. The last good copy is still used.`, where: "backend screening job", action: "Dev checks the source is reachable." }),
    });
    geoip = createGeoip({ dir: config.geoipDir, fetch: ctx.fetch, now, log: { warn: (m) => app.log.warn(m), info: (m) => app.log.info(m) } });
    try {
      cards = await buildCardPlane(config, {
        now,
        store,
        log: { warn: (m) => app.log.warn(m), error: (m) => app.log.error(m) },
        deliverWebhook: async (path, raw, signature) => {
          const res = await app.inject({ method: "POST", url: path, payload: raw, headers: { "content-type": "application/json", [SIGNATURE_HEADER]: signature } });
          if (res.statusCode >= 300) throw new Error(`inbox answered ${String(res.statusCode)}`);
        },
        screen: deps.screen ?? screening.screener,
        alerts,
        ...(deps.cardDb ? { db: deps.cardDb } : {}),
        ...(deps.cardTimers ? { timers: deps.cardTimers } : {}),
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
        ...(deps.invoiceTtlMs ? { invoiceTtlMs: deps.invoiceTtlMs } : {}),
        ...(deps.mockLimits ? { mockLimits: deps.mockLimits } : {}),
      });
    } catch (err) {
      // the trading plane keeps running; card routes answer 503 (spec §12 graceful degradation)
      app.log.error({ err: { message: (err as Error).message } }, "card plane could not start");
    }
    const plane = cards;
    // signature failures: one alarm when HMAC_FAIL_THRESHOLD land inside HMAC_FAIL_WINDOW_MS
    const fails: number[] = [];
    const onBadSignature = () => {
      const t = now();
      fails.push(t);
      while (fails.length && t - (fails[0] ?? t) > HMAC_FAIL_WINDOW_MS) fails.shift();
      if (fails.length >= HMAC_FAIL_THRESHOLD) {
        alerts.event("webhook-signature-failures", { what: `${String(fails.length)} card webhooks with a bad signature in 5 minutes.`, where: "card webhook inbox", action: "Dev checks the webhook secret and who is calling. Tell the owner if it keeps going." });
        fails.length = 0;
      }
    };
    const inbox = { service: () => plane?.service ?? null, applePay: () => (plane && store.available() ? plane.applePay : null), kick: () => plane?.kick(), now, onBadSignature };
    await app.register(webhookRoutes({ ...inbox, path: IZIPAY_WEBHOOK_PATH, secret: config.izipayWebhookSecret, scope: providerScope(config), mode: config.izipayMode }));
    if (plane?.scopeB) await app.register(webhookRoutes({ ...inbox, path: PROVIDER_B_WEBHOOK_PATH, secret: config.providerBWebhookSecret, scope: providerBScope(config), mode: "mock" }));
    const geo = deps.geo ?? geoip;
    await app.register(
      cardRoutes(ctx, {
        service: () => plane?.service ?? null,
        applePay: () => (plane && store.available() ? plane.applePay : null),
        geofence: (ip) => geofence(config.cardCountries, geo.ready(), (x) => geo.lookup(x), ip),
      }),
    );
    app.addHook("onClose", async () => {
      await plane?.close();
    });
  }
  // 6. STTMA presets (spec §4.3.8): their own pool on the same database; 503 without one (spec §12 degradation)
  let indicatorStore: IndicatorStore | null = null;
  const presetDb = deps.indicatorDb ?? deps.cardDb ?? null;
  if (presetDb) indicatorStore = new IndicatorStore(presetDb.pool);
  else if (config.databaseUrl) {
    const own = openDb(config.databaseUrl);
    try {
      await migrate(own.pool);
      indicatorStore = new IndicatorStore(own.pool);
      app.addHook("onClose", async () => {
        await own.close();
      });
    } catch (err) {
      app.log.error({ err: { message: (err as Error).message } }, "indicator presets could not start");
      await own.close().catch(() => undefined);
    }
  }
  const presets = indicatorStore;
  await app.register(indicatorRoutes(ctx, { store: () => presets }));

  const plane = cards;
  const monitor = createMonitor({
    store,
    alerts,
    now,
    venues: deps.venues ?? venueProbes(ctx.fetch, config.asterNetwork, config.hlNetwork),
    ...(plane ? { postgres: () => plane.service.ping(), reconcile: { lastOkAt: () => plane.lastOkAt(), stuckAfterMs: Math.max(60_000, plane.timers.reconcileIntervalMs * 6) } } : {}),
    after: () => {
      telegram.repeat();
    },
  });
  await app.register(statusRoutes({ config, store, fetch: ctx.fetch, now, venues: () => monitor.venues(), cards: () => plane?.service ?? null }));
  return { app, ctx, cards, ops: { alerts, telegram, monitor, screening, geoip } };
}

/** Starts the relay on the app's HTTP server (step 6 of the boot order). */
export function bootRelay(app: FastifyInstance, config: Config): Relay {
  const net = config.asterNetwork;
  const trusted = config.trustProxy.length > 0 ? proxyAddr.compile([...config.trustProxy]) : null;
  return startRelay(app.server, {
    hlUrl: `${HL_BASE[config.hlNetwork].replace("https://", "wss://")}/ws`,
    asterUrl: ASTER_HOSTS[net].ws,
    asterHeaders: asterHeaders(net),
    allowedOrigins: config.allowedOrigins,
    log: { info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) },
    // same client address as the HTTP rate limit: X-Forwarded-For only from TRUST_PROXY hops (N-028)
    clientIp: (req) => (trusted ? proxyAddr(req, trusted) : (req.socket.remoteAddress ?? "unknown")),
  });
}

/** Builds, listens and starts the relay. Throws when the port is taken (the caller exits; spec §1). */
export async function start(config: Config, deps: Deps = {}, host = "0.0.0.0"): Promise<{ app: FastifyInstance; relay: Relay; cards: CardPlane | null; stop: () => Promise<void> }> {
  const { app, cards, ops } = await buildServer(config, deps);
  try {
    // 5. listen: a taken port is a hard exit, never a fallback (spec §1)
    await app.listen({ port: config.port, host });
  } catch (err) {
    app.log.error({ err: { message: (err as Error).message } }, `cannot listen on port ${String(config.port)}`);
    await app.close();
    throw err;
  }
  // 6. WS relay, then the card reconcile loop
  const relay = bootRelay(app, config);
  cards?.start();
  const timers = startJobs(config, ops);
  return {
    app,
    relay,
    cards,
    stop: () =>
      relay.close().then(() => {
        for (const t of timers) clearInterval(t);
        ops.monitor.stop();
        return app.close();
      }),
  };
}

/** Starts the monitor and the list refresh jobs (screening lists, IP-country file). */
function startJobs(config: Config, ops: Ops): NodeJS.Timeout[] {
  ops.monitor.start();
  const timers: NodeJS.Timeout[] = [];
  const every = (hours: number, job: () => Promise<unknown>) => {
    void job().catch(() => undefined);
    const t = setInterval(() => void job().catch(() => undefined), hours * 3_600_000);
    t.unref();
    timers.push(t);
  };
  const { screening, geoip } = ops;
  if (screening) {
    every(config.screeningRefreshHours, () => screening.refresh());
    // a list that never loaded leaves reloads refused (fail closed): retry it every 10 minutes
    const retry = setInterval(() => {
      void screening
        .missing()
        .then((m) => (m.length ? screening.refresh() : undefined))
        .catch(() => undefined);
    }, 10 * 60_000);
    retry.unref();
    timers.push(retry);
  }
  if (geoip)
    every(config.geoipRefreshHours, async () => {
      // the file on disk is used at once; a fresh copy replaces it in the background
      await geoip.load();
      if (geoip.fileAgeMs() > config.geoipRefreshHours * 3_600_000) await geoip.refresh();
    });
  return timers;
}

/* v8 ignore start: process wiring only; covered by the boot tests that run the real script */
async function main(): Promise<void> {
  let running: Awaited<ReturnType<typeof start>>;
  try {
    running = await start(loadConfig());
  } catch (err) {
    // config and boot refusals carry plain messages (never a secret value)
    process.stderr.write(`could not start: ${(err as Error).message}\n`);
    process.exit(1);
  }
  const stop = () => {
    void running.stop().then(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) void main();
/* v8 ignore stop */

