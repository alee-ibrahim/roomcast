import { describe, expect, it } from "vitest";
import { computeLive, effectiveSource } from "../src/live.ts";
import type { PathState } from "../src/mediamtx.ts";
import { loadConfig } from "../src/config.ts";

describe("effectiveSource", () => {
  it("plays the selected source when it is online", () => {
    expect(effectiveSource("pc", true, { laptop: true, pc: true })).toBe("pc");
  });
  it("fails over to the other source when the selected one is offline", () => {
    expect(effectiveSource("pc", true, { laptop: true, pc: false })).toBe("laptop");
  });
  it("stays on the selected source without failover or when both are offline", () => {
    expect(effectiveSource("pc", false, { laptop: true, pc: false })).toBe("pc");
    expect(effectiveSource("laptop", true, { laptop: false, pc: false })).toBe("laptop");
  });
});

describe("computeLive", () => {
  it("sums viewers and reads readiness per source path", () => {
    const paths = new Map<string, PathState>([
      ["hall/laptop", { name: "hall/laptop", ready: true, readerCount: 12, inboundBytes: 0, tracks: [] }],
      ["hall/pc", { name: "hall/pc", ready: false, readerCount: 1, inboundBytes: 0, tracks: [] }],
    ]);
    const l = computeLive({ slug: "hall", live_source: "pc", failover: true, is_open: true, epoch: 2 }, paths);
    expect(l.viewers).toBe(13);
    expect(l.effective).toBe("laptop");
    expect(l.sources.pc.online).toBe(false);
  });
});

describe("config", () => {
  const base = {
    DATABASE_URL: "postgres://x",
    PUBLIC_URL: "https://cast.example.org/",
    SESSION_SECRET: "s".repeat(32),
    MEDIAMTX_API_PASSWORD: "p".repeat(16),
    MEDIAMTX_HOOK_KEY: "k".repeat(16),
  };
  it("defaults to local mode with static QR codes", () => {
    const c = loadConfig(base);
    expect(c.ROOMCAST_MODE).toBe("local");
    expect(c.qrRotation).toBe(false);
    expect(c.PUBLIC_URL).toBe("https://cast.example.org");
  });
  it("turns rolling QR codes on in cloud mode unless overridden", () => {
    expect(loadConfig({ ...base, ROOMCAST_MODE: "cloud" }).qrRotation).toBe(true);
    expect(loadConfig({ ...base, ROOMCAST_MODE: "cloud", QR_ROTATION: "false" }).qrRotation).toBe(false);
  });
});
