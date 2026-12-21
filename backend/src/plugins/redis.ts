/**
 * Redis (spec §4.1): lazy connect; `fastify.redisOk` is false while it is unreachable and the server keeps running
 * without cache (spec §2). Keys get the `edger:` prefix (SPEC_NOTES N-009).
 */
import { Redis } from "ioredis";
import type { FastifyInstance } from "fastify";
import { REDIS_KEY_PREFIX, type Config } from "../config.js";
import { redisStore, type Store } from "../lib/store.js";

/** Connects Redis without blocking boot for long, decorates `redisOk`, and gives a store over it. */
export async function registerRedis(app: FastifyInstance, config: Config): Promise<Store> {
  app.decorate("redisOk", false);
  const redis = new Redis(config.redisUrl, {
    lazyConnect: true,
    keyPrefix: REDIS_KEY_PREFIX,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    retryStrategy: (times) => Math.min(times * 500, 30_000),
  });
  let warned = false;
  redis.on("ready", () => {
    app.redisOk = true;
    warned = false;
    app.log.info("Redis connected");
  });
  redis.on("error", () => {
    if (app.redisOk || !warned) app.log.warn("Redis unavailable, running without cache");
    app.redisOk = false;
    warned = true;
  });
  redis.on("end", () => {
    app.redisOk = false;
  });
  try {
    await redis.connect();
  } catch {
    // logged by the error handler above; ioredis keeps retrying in the background
  }
  app.addHook("onClose", (_instance, done) => {
    redis.disconnect(false);
    done();
  });
  return redisStore(redis, () => app.redisOk);
}
