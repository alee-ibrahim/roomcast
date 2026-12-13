import { defineConfig } from "@playwright/test";

/** Screenshots of every page at every required width. Needs a running server in DEMO_MEDIA mode with seeded data. */
export default defineConfig({
  testDir: ".",
  testMatch: "screenshots.spec.ts",
  timeout: 180_000,
  workers: 4,
  reporter: [["list"]],
  use: {
    baseURL: process.env.BASE_URL ?? "http://localhost:8080",
    colorScheme: "light",
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
  },
});
