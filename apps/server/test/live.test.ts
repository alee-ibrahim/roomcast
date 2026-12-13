import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { chooseSource, computeLive } from "../src/live.ts";
import { summarize } from "../src/livekit.ts";
import { sessionValid } from "../src/rooms.ts";

const both = { laptop: true, pc: true };

describe("chooseSource", () => {
  it("auto: the laptop while it publishes, else the PC", () => {
    expect(chooseSource("auto", both, 0, null).source).toBe("laptop");
    expect(chooseSource("auto", { laptop: false, pc: true }, 0, null).source).toBe("pc");
  });
  it("auto: hands over to the PC when the laptop picture has been static too long", () => {
    const now = Date.now();
    const old = new Date(now - 11 * 60_000);
    expect(chooseSource("auto", both, 10, old, now).source).toBe("pc");
    expect(chooseSource("auto", both, 0, old, now).source).toBe("laptop");
    expect(chooseSource("auto", { laptop: true, pc: false }, 10, old, now).source).toBe("laptop");
  });
  it("manual override, falling back while the chosen source is offline", () => {
    expect(chooseSource("pc", both, 0, null).source).toBe("pc");
    expect(chooseSource("pc", { laptop: true, pc: false }, 0, null).source).toBe("laptop");
    expect(chooseSource("laptop", { laptop: false, pc: false }, 0, null).source).toBe("laptop");
  });
});

describe("LiveKit presence", () => {
  it("counts viewers and finds publishing sources", () => {
    const p = summarize([
      { identity: "src-laptop", tracks: [{ type: "VIDEO", width: 1080, height: 1920, layers: [{}, {}, {}] }] },
      { identity: "src-pc", tracks: [{ type: "VIDEO", muted: true }] },
      { identity: "v-a" },
      { identity: "v-b" },
      { identity: "load_1" },
    ]);
    expect(p.viewers).toBe(2);
    expect(p.sources.laptop?.layers).toBe(3);
    expect(p.sources.pc).toBeUndefined();
    const l = computeLive(
      { slug: "hall", live_source: "auto", auto_idle_minutes: 0, epoch: 1, laptop_changed_at: null },
      p,
    );
    expect(l.effective).toBe("laptop");
    expect(l.viewers).toBe(2);
  });
});

const base = {
  DATABASE_URL: "postgres://x",
  PUBLIC_URL: "https://cast.example.org/",
  SESSION_SECRET: "s".repeat(32),
  LIVEKIT_API_KEY: "key",
  LIVEKIT_API_SECRET: "k".repeat(32),
};

describe("config", () => {
  it("defaults to local mode with static QR codes and a LiveKit URL behind /lk", () => {
    const c = loadConfig(base);
    expect(c.ROOMCAST_MODE).toBe("local");
    expect(c.qrRotation).toBe(false);
    expect(c.PUBLIC_URL).toBe("https://cast.example.org");
    expect(c.livekitPublicUrl).toBe("wss://cast.example.org/lk");
  });
  it("turns rolling QR codes on in cloud mode unless overridden", () => {
    expect(loadConfig({ ...base, ROOMCAST_MODE: "cloud" }).qrRotation).toBe(true);
    expect(loadConfig({ ...base, ROOMCAST_MODE: "cloud", QR_ROTATION: "false" }).qrRotation).toBe(false);
  });
});

describe("rolling-QR sessions have no fixed lifetime", () => {
  const cfg = loadConfig({ ...base, ROOMCAST_MODE: "cloud", ROOM_IDLE_EXPIRY_HOURS: "12" });
  const now = Date.now();
  const room = {
    id: "r",
    slug: "hall",
    name: "Hall",
    live_source: "auto" as const,
    auto_idle_minutes: 0,
    epoch: 2,
    last_active_at: new Date(now - 60_000),
    qr_secret: Buffer.alloc(32),
    display_key_hash: null,
    overlay_enabled: true,
    created_at: new Date(0),
  };
  const session = {
    id: "s",
    room_id: "r",
    epoch: 2,
    created_at: new Date(now - 30 * 24 * 3600_000),
    revoked_at: null,
    ip: null,
    user_agent: null,
    last_seen_at: null,
  };
  it("stays valid weeks later while the room is in use", () => {
    expect(sessionValid(cfg, room, session, 2, now)).toBe(true);
  });
  it("ends after the room has been idle for the configured time, on revoke or on a new epoch", () => {
    expect(sessionValid(cfg, { ...room, last_active_at: new Date(now - 13 * 3600_000) }, session, 2, now)).toBe(false);
    expect(sessionValid(cfg, room, { ...session, revoked_at: new Date() }, 2, now)).toBe(false);
    expect(sessionValid(cfg, { ...room, epoch: 3 }, session, 2, now)).toBe(false);
  });
});
