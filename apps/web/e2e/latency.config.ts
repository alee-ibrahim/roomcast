import { defineConfig } from "@playwright/test";

/**
 * End-to-end latency/load and text-sharpness tests against a running stack (app + LiveKit + Postgres, host
 * networking), one after the other (same channel). See .github/workflows/latency.yml and docs/testing.md.
 */
export default defineConfig({
  testDir: ".",
  testMatch: ["latency.spec.ts", "sharpness.spec.ts", "takeover.spec.ts"],
  fullyParallel: false,
  timeout: 30 * 60_000,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: process.env.BASE_URL ?? "http://127.0.0.1:8080",
    launchOptions: {
      args: [
        "--autoplay-policy=no-user-gesture-required",
        // Real IP host candidates (no mDNS names the SFU cannot resolve) and loopback allowed: all on one machine.
        "--disable-features=WebRtcHideLocalIpsWithMdns",
        "--allow-loopback-in-peer-connection",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
      ],
    },
  },
});
