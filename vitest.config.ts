import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/test/**/*.test.ts", "apps/desktop/test/unit/**/*.test.ts"],
    maxWorkers: 4,
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
