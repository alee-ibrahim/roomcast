import { describe, expect, it } from "vitest";
import { randomCode, qrInfo, sessionValid } from "../src/channels.ts";
import { loadConfig } from "../src/config.ts";
import { computeChannels } from "../src/live.ts";
import { type LkRoomPresence, summarize } from "../src/livekit.ts";
import { displacedBy, liveIn } from "../src/routes/viewer.ts";

const rooms = [
  { id: "1", code: "hall", epoch: 1 },
  { id: "3", code: "k7m2", epoch: 1 },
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

describe("rooms", () => {
  it("show the machine sharing into them", () => {
    const ch = computeChannels(rooms, presence({ "c-hall": { pubs: ["hall-pc"], viewers: { hall: 40 } } }));
    expect(ch.get("hall")).toMatchObject({ source: "hall-pc", online: true, sharing: ["hall-pc"], viewers: 40, room: "c-hall" });
    expect(ch.get("k7m2")).toMatchObject({ source: null, online: false, room: "c-k7m2" });
  });
  it("the machine that started sharing last wins; the other comes back when it stops", () => {
    const both = computeChannels(rooms, presence({ "c-hall": { pubs: ["hall-pc", "visiting-laptop"] } }));
    expect(both.get("hall")).toMatchObject({ source: "visiting-laptop", sharing: ["visiting-laptop", "hall-pc"] });
    const pcOnly = computeChannels(rooms, presence({ "c-hall": { pubs: ["hall-pc"] } }));
    expect(pcOnly.get("hall")?.source).toBe("hall-pc");
  });
  it("rooms are independent", () => {
    const ch = computeChannels(rooms, presence({ "c-k7m2": { pubs: ["laptop"], viewers: { k7m2: 5 } } }));
    expect(ch.get("k7m2")).toMatchObject({ source: "laptop", viewers: 5 });
    expect(ch.get("hall")?.online).toBe(false);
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
  it("defaults to local mode, pairing codes and LiveKit behind /lk", () => {
    const c = loadConfig(base);
    expect(c.pairing).toBe(true);
    expect(c.livekitPublicUrl).toBe("wss://cast.example.org/lk");
  });
  it("can switch access control off", () => {
    expect(loadConfig({ ...base, ACCESS_MODE: "off" }).pairing).toBe(false);
  });
});

const machine = {
  id: "m",
  code: "k7m2",
  name: "x",
  pairing_secret: "a".repeat(64),
  epoch: 2,
  display_key_hash: null,
  created_at: new Date(0),
};

describe("viewer sessions last until disconnected", () => {
  const s = { id: "s", room_id: "m", epoch: 2, created_at: new Date(Date.now() - 300 * 86400_000), revoked_at: null, ip: null, user_agent: null, last_seen_at: null };
  it("stay valid with no time limit, also after a new code (same epoch)", () => {
    expect(sessionValid(machine, s, 2)).toBe(true);
    expect(sessionValid({ ...machine, pairing_secret: "b".repeat(64) }, s, 2)).toBe(true);
  });
  it("end when disconnected: revoked, or a new epoch", () => {
    expect(sessionValid(machine, { ...s, revoked_at: new Date() }, 2)).toBe(false);
    expect(sessionValid({ ...machine, epoch: 3 }, s, 2)).toBe(false);
    expect(sessionValid(machine, { ...s, room_id: "other" }, 2)).toBe(false);
  });
});

describe("QR", () => {
  it("carries the pairing code, or is the plain link with access off", () => {
    const pins = { codes: new Map([["m", "K7M2"]]), changesAt: 1_800_000_060_000 };
    expect(qrInfo(loadConfig(base), machine, pins, 1_800_000_015_000)).toMatchObject({
      url: "https://cast.example.org/s/k7m2/K7M2",
      link: "https://cast.example.org/s/k7m2/K7M2",
      base: "https://cast.example.org/s/k7m2",
      code: "K7M2",
      rolling: true,
      changesIn: 45,
      validFor: 45,
    });
    expect(qrInfo(loadConfig({ ...base, ACCESS_MODE: "off" }), machine, pins)).toMatchObject({ url: "https://cast.example.org/s/k7m2", code: null, changesIn: null });
  });
});

describe("who is live in a room (tray takeover question)", () => {
  const names = new Map([
    ["com7", "COM-7-HEDY"],
    ["lap7", "COM7-LAP"],
  ]);
  it("names the device on screen and says whether it is the asking machine", () => {
    expect(liveIn({ online: true, source: "com7" }, "lap7", names)).toEqual({ machine: "COM-7-HEDY", code: "com7", self: false });
    expect(liveIn({ online: true, source: "lap7" }, "lap7", names)).toEqual({ machine: "COM7-LAP", code: "lap7", self: true });
  });
  it("is null when nothing is live", () => {
    expect(liveIn(undefined, "lap7", names)).toBeNull();
    expect(liveIn({ online: false, source: "com7" }, "lap7", names)).toBeNull();
    expect(liveIn({ online: true, source: null }, "lap7", names)).toBeNull();
  });
});

describe("takeover: one clean switch", () => {
  const pres = (pubs: { code: string; joinedAt: number }[]) =>
    new Map<string, LkRoomPresence>([["c-hall", { publishers: pubs.map((p) => ({ ...p, layers: 2 })), viewers: new Map() }]]);
  it("is the same whatever order LiveKit lists the publishers in (same join second)", () => {
    const a = computeChannels(rooms, pres([{ code: "demo-pc", joinedAt: 100 }, { code: "demo-laptop", joinedAt: 100 }]));
    const b = computeChannels(rooms, pres([{ code: "demo-laptop", joinedAt: 100 }, { code: "demo-pc", joinedAt: 100 }]));
    expect(a.get("hall")?.source).toBe(b.get("hall")?.source);
  });
  it("follows the server's publish time over LiveKit's join time, on every replica", () => {
    // The PC re-joined LiveKit with an old entry still listed; it published after the laptop.
    const pub = new Map([
      ["demo-laptop", 1_000_000],
      ["demo-pc", 1_010_000],
    ]);
    const lists = [
      [{ code: "demo-pc", joinedAt: 900 }, { code: "demo-laptop", joinedAt: 1000 }],
      [{ code: "demo-laptop", joinedAt: 1000 }, { code: "demo-pc", joinedAt: 1010 }, { code: "demo-pc", joinedAt: 900 }],
    ];
    for (const l of lists) {
      const ch = computeChannels(rooms, pres(l), pub).get("hall")!;
      expect(ch.source).toBe("demo-pc");
      expect(ch.sharing).toEqual(["demo-pc", "demo-laptop"]);
    }
  });
});

describe("displaced device (tray stops and says who took over)", () => {
  const names = new Map([["demo-laptop", "DEMO-LAPTOP"]]);
  it("names the newer device on screen while this one still publishes", () => {
    expect(displacedBy({ online: true, source: "demo-laptop", sharing: ["demo-laptop", "demo-pc"] }, "demo-pc", names)).toEqual({
      machine: "DEMO-LAPTOP",
      code: "demo-laptop",
    });
  });
  it("is null when this device is shown, not publishing, or nothing is live", () => {
    expect(displacedBy({ online: true, source: "demo-pc", sharing: ["demo-pc", "demo-laptop"] }, "demo-pc", names)).toBeNull();
    expect(displacedBy({ online: true, source: "demo-laptop", sharing: ["demo-laptop"] }, "demo-pc", names)).toBeNull();
    expect(displacedBy(undefined, "demo-pc", names)).toBeNull();
  });
});
