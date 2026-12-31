import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests against a running app and a local Supabase (`npm run test:integration`).
// Kept apart from vitest.config.ts so `npm test` needs neither.

// Locally the settings are already in the app's env file. Load it here so
// nobody has to open it or copy a key; variables already set win.
const envFile = fileURLToPath(new URL("./.env.local", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/integration/**/*.test.ts"],
    globalSetup: ["tests/integration/helpers/global-setup.ts"],
    // One file at a time: they share one database and one app.
    fileParallelism: false,
    // `next dev` compiles a route on its first request.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
