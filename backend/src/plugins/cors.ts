/** CORS (spec §4.1): origin allowlist from ALLOWED_ORIGINS; empty means allow all (development only). */
import cors from "@fastify/cors";
import type { FastifyInstance } from "fastify";
import type { Config } from "../config.js";

/** CORS: any origin when ALLOWED_ORIGINS is empty (warned in production), else only the listed ones. */
export async function registerCors(app: FastifyInstance, config: Config): Promise<void> {
  const list = config.allowedOrigins;
  if (list.length === 0 && config.nodeEnv === "production") app.log.warn("ALLOWED_ORIGINS is empty: every origin is allowed (set it before launch, spec §10)");
  await app.register(cors, {
    origin: list.length === 0 ? true : [...list],
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["content-type", "authorization"],
    maxAge: 600,
  });
}
