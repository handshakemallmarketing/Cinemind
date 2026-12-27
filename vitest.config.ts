import { defineConfig } from "vitest/config";

// Database suites share one test database that each file recreates, so files run one at a time.
// Browser specs under tests/e2e belong to Playwright, not vitest.
export default defineConfig({ test: { globalSetup: ["tests/support/database-ready.ts"], fileParallelism: false, hookTimeout: 30000, exclude: ["**/node_modules/**", "tests/e2e/**", ".superpowers/**"] } });
