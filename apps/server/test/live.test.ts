import { describe, expect, it } from "vitest";
import { randomCode, sessionValid } from "../src/channels.ts";
import { loadConfig } from "../src/config.ts";
import { computeChannels } from "../src/live.ts";
import { type LkRoomPresence, summarize } from "../src/livekit.ts";

const machines = [
  { id: "1", code: "hall-pc", publish_into_code: null, epoch: 1 },
  { id: "2", code: "hall-laptop", publish_into_code: "hall-pc", epoch: 1 },
  { id: "3", code: "k7m2", publish_into_code: null, epoch: 1 },
];

const presence = (rooms: Record<string, { pubs: string[]; viewers?: Record<string, number> }>) =>
  new Map<string, LkRoomPresence>(
    Object.entries(rooms).map(([room, r]) => [
      room,
      {
        publishers: r.pubs.map((code, i) => ({ code, layers: 3, joinedAt: i + 1 })),
        viewers: new Map(Object.entries(r.viewers ?? {})),
      },
    ]),
  );

describe("channels and takeover", () => {
  it("shows the owner when nobody takes over", () => {
    const ch = computeChannels(machines, presence({ "c-hall-pc": { pubs: ["hall-pc"], viewers: { "hall-pc": 40 } } }));
    expect(ch.get("hall-pc")).toMatchObject({ source: "hall-pc", online: true, takeover: false, viewers: 40 });
    expect(ch.get("hall-laptop")).toMatchObject({ source: null, online: false, room: "c-hall-pc" });
  });
  it("the laptop takes over the PC's channel while live; the PC resumes after", () => {
    const both = computeChannels(machines, presence({ "c-hall-pc": { pubs: ["hall-pc", "hall-laptop"] } }));
    expect(both.get("hall-pc")).toMatchObject({ source: "hall-laptop", takeover: true, room: "c-hall-pc" });
    expect(both.get("hall-laptop")).toMatchObject({ source: "hall-laptop", room: "c-hall-pc" });
    const pcOnly = computeChannels(machines, presence({ "c-hall-pc": { pubs: ["hall-pc"] } }));
    expect(pcOnly.get("hall-pc")?.source).toBe("hall-pc");
  });
  it("an ad-hoc channel is independent", () => {
    const ch = computeChannels(machines, presence({ "c-k7m2": { pubs: ["k7m2"], viewers: { k7m2: 5 } } }));
    expect(ch.get("k7m2")).toMatchObject({ source: "k7m2", viewers: 5 });
    expect(ch.get("hall-pc")?.online).toBe(false);
  });
});

describe("LiveKit presence", () => {
  it("counts viewers per channel and finds publishers", () => {
    const p = summarize([
      { identity: "src-hall-pc", tracks: [{ type: "VIDEO", layers: [{}, {}, {}] }] },
      { identity: "src-hall-laptop", tracks: [{ type: "VIDEO", muted: true }] },
      { identity: "v-hall-pc.a" },
      { identity: "v-hall-pc.b" },
      { identity: "v-hall-laptop.c" },
      { identity: "load_1" },
    ]);
    expect(p.publishers.map((x) => x.code)).toEqual(["hall-pc"]);
    expect(p.viewers.get("hall-pc")).toBe(2);
    expect(p.viewers.get("hall-laptop")).toBe(1);
  });
});

describe("codes", () => {
  it("are short and avoid look-alike characters", () => {
    for (let i = 0; i < 200; i++) expect(randomCode()).toMatch(/^[2-9a-hjkmnp-z]{4}$/);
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
  it("defaults to local mode with static QR codes and LiveKit behind /lk", () => {
    const c = loadConfig(base);
    expect(c.qrRotation).toBe(false);
    expect(c.livekitPublicUrl).toBe("wss://cast.example.org/lk");
  });
  it("turns rolling QR codes on in cloud mode unless overridden", () => {
    expect(loadConfig({ ...base, ROOMCAST_MODE: "cloud" }).qrRotation).toBe(true);
    expect(loadConfig({ ...base, ROOMCAST_MODE: "cloud", QR_ROTATION: "false" }).qrRotation).toBe(false);
  });
});

describe("rolling-QR sessions have no fixed lifetime", () => {
  const cfg = loadConfig({ ...base, ROOMCAST_MODE: "cloud", CHANNEL_IDLE_EXPIRY_HOURS: "12" });
  const now = Date.now();
  const m = {
    id: "m",
    code: "k7m2",
    name: "x",
    mode: "presenter" as const,
    publish_into: null,
    token_hash: "",
    token_prefix: "",
    created_at: new Date(0),
    last_seen_at: null,
    last_ip: null,
    revoked_at: null,
    qr_secret: Buffer.alloc(32),
    epoch: 2,
    display_key_hash: null,
    overlay_enabled: true,
    last_active_at: new Date(now - 60_000),
    version: null,
    update_channel: "stable" as const,
    update_hold: false,
    update_pin: null,
    update_idle_minutes: null,
    update_window: null,
    stats: null,
    stats_at: null,
  };
  const s = { id: "s", machine_id: "m", epoch: 2, created_at: new Date(now - 30 * 86400_000), revoked_at: null, ip: null, user_agent: null, last_seen_at: null };
  it("stays valid weeks later while the channel is in use", () => {
    expect(sessionValid(cfg, m, s, 2, now)).toBe(true);
  });
  it("ends after the channel was idle for the configured time, on revoke or a new epoch", () => {
    expect(sessionValid(cfg, { ...m, last_active_at: new Date(now - 13 * 3600_000) }, s, 2, now)).toBe(false);
    expect(sessionValid(cfg, m, { ...s, revoked_at: new Date() }, 2, now)).toBe(false);
    expect(sessionValid(cfg, { ...m, epoch: 3 }, s, 2, now)).toBe(false);
  });
});
