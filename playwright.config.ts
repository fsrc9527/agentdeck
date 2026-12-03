import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./apps/desktop/test",
  testMatch: "**/*.e2e.ts",
  timeout: 90000,
  workers: 1,
  retries: 0,
  reporter: "list",
  use: { trace: "retain-on-failure", screenshot: "only-on-failure" },
});
