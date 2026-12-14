import { defineConfig, devices } from "@playwright/test";

/**
 * The viewer in WebKit (Safari engine, every iPhone browser) against a running stack (app + LiveKit + Postgres).
 * LiveKit must advertise a non-loopback address (NODE_IP): WebKit does not use loopback ICE candidates.
 * See .github/workflows/webkit.yml.
 */
export default defineConfig({
  testDir: ".",
  testMatch: ["webkit.spec.ts"],
  timeout: 3 * 60_000,
  workers: 1,
  reporter: [["list"]],
  use: {
    ...devices["Desktop Safari"],
    baseURL: process.env.BASE_URL ?? "http://127.0.0.1:8080",
  },
});
