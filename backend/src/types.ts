import type { Session } from "./lib/session.js";

declare module "fastify" {
  interface FastifyInstance {
    /** False while Redis is unreachable; the server keeps running without cache (spec §2). */
    redisOk: boolean;
  }
  interface FastifyRequest {
    /** Set by requireSession. */
    session?: Session;
  }
}
