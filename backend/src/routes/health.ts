import type { FastifyInstance } from "fastify";

export type HealthBody = { status: "ok"; uptime: number; timestamp: string; version: string };

/** GET /health (spec §4.1, M1): status, uptime, timestamp, and the version from package.json. */
export function healthRoutes(version: string) {
  return (app: FastifyInstance, _opts: unknown, done: (err?: Error) => void): void => {
    app.get("/health", (): Promise<HealthBody> =>
      Promise.resolve({ status: "ok", uptime: Math.floor(process.uptime()), timestamp: new Date().toISOString(), version }),
    );
    done();
  };
}
