import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["tools/**/*.test.ts", "scripts/**/*.test.ts", "marketing/launch/**/*.test.ts"], environment: "node" } });
