import { resolve } from "node:path";
import { defineConfig } from "@playwright/test";

// The dev API and the browser tests share one media folder, so tests can place placeholder media where the API reads it.
process.env.DEV_STORE_DIR ??= resolve("test-results/dev-store");

// Starts the dev API (seeded demo workspace) and the studio together; no external host is contacted.
export default defineConfig({
  testDir: "tests/e2e",
  use: { baseURL: "http://127.0.0.1:3100", launchOptions: { executablePath: process.env.CHROMIUM_PATH || undefined, args: ["--no-sandbox"] } },
  webServer: [
    { command: "pnpm tsx apps/api/src/dev.ts", env: { CINEMIND_ISOLATED_DEV: "1", DEV_STORE_DIR: process.env.DEV_STORE_DIR! }, url: "http://127.0.0.1:4000/v1/projects", reuseExistingServer: false, timeout: 60000,
      ignoreHTTPSErrors: true },
    { command: "bash tests/e2e/start-studio-signed-out.sh", url: "http://127.0.0.1:3101/projects", timeout: 120000, reuseExistingServer: false },
    { command: "bash tests/e2e/start-studio.sh", url: "http://127.0.0.1:3100/projects", timeout: 120000, reuseExistingServer: false },
  ],
});
