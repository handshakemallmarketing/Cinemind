import { defineConfig } from "vitest/config";

// Database suites share one test database that each file recreates, so files run one at a time.
export default defineConfig({ test: { fileParallelism: false, hookTimeout: 30000 } });
