/** Rate limit (spec §4.1): RATE_LIMIT_MAX requests per RATE_LIMIT_WINDOW_MS per IP (default 200 per minute). */
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance } from "fastify";
import type { Config } from "../config.js";

/** Global rate limit per client IP (spec §1: 200 per 60 s by default). */
export async function registerRateLimit(app: FastifyInstance, config: Config): Promise<void> {
  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitMax,
    timeWindow: config.rateLimitWindowMs,
    keyGenerator: (req) => req.ip,
  });
}
