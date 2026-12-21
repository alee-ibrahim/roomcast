/**
 * Seeds demo rooms and machines (with health stats and demo viewer counts) and viewer stats for screenshots and the
 * latency test.
 *   DATABASE_URL=... tsx src/seed-demo.ts
 * SEED_DEVICE_TOKEN=rcd_...  registers that token as the auto-start machine "hall-pc" (latency CI publishes with it).
 * SEED_DEVICE_TOKEN_2=rcd_... registers that token as "hall-laptop" (same room; the takeover test).
 * SEED_DISPLAY_KEY=...       sets that display key on room "hall-pc".
 * Pairing codes are fixed (rooms below) so screenshots and the latency test can pair: room hall-pc = 7KPH3D.
 */
import { randomUUID } from "node:crypto";
import { createDb, migrate } from "./db.ts";
import { randomToken, sha256 } from "./tokens.ts";

const db = createDb(process.env.DATABASE_URL ?? "");
await migrate(db);

interface Demo {
  code: string;
  name: string;
  autoStart: boolean;
  /** room code (all rooms are below) */
  room: string;
  status: "Sharing" | "Idle" | "Offline";
  viewers: number;
  version: string;
  gpu: number;
  encoder: string;
}

/** Stable screen ids as the sender reports them (monitor device paths). */
const DESK_SCREEN = String.raw`\\?\display#dela1b3#1`;
const WALL_SCREEN = String.raw`\\?\display#led0920#2`;

/** Rooms: code (link), name, PIN. The Main Hall has a PC and a laptop; the laptop wins while it shares. */
const rooms: [string, string, string][] = [
  ["hall-pc", "Main Hall", "7KPH3D"],
  ["k7m2", "Committee Room A", "K7M2QX"],
  ["p4tz", "Committee Room B", "P4TZ9C"],
  ["press-pc", "Press Room", "R3SV"], // a 4-character PIN (new style; the start page test types it)
  ["w9rd", "Training Room", "W9RD2F"],
];

const roomIds = new Map<string, string>();
for (const [code, name, pin] of rooms) {
  const existing = (await db.query<{ id: string }>("select id from rooms where code = $1", [code])).rows[0];
  const id = existing?.id ?? randomUUID();
  roomIds.set(code, id);
  if (!existing) {
    await db.query("insert into rooms (id, code, name, pairing_secret) values ($1, $2, $3, $4)", [id, code, name, `demo-${code}-${pin}`]);
  }
}

const machines: Demo[] = [
  { code: "hall-pc", name: "Main Hall media PC", autoStart: true, room: "hall-pc", status: "Sharing", viewers: 0, version: "0.2.0", gpu: 4, encoder: "NVIDIA H.264 Encoder MFT" },
  { code: "hall-laptop", name: "Main Hall laptop", autoStart: false, room: "hall-pc", status: "Sharing", viewers: 64, version: "0.2.0", gpu: 7, encoder: "Intel Quick Sync Video H.264 Encoder MFT" },
  { code: "k7m2", name: "Committee Room A laptop", autoStart: false, room: "k7m2", status: "Sharing", viewers: 23, version: "0.2.0", gpu: 6, encoder: "Intel Quick Sync Video H.264 Encoder MFT" },
  { code: "p4tz", name: "Committee Room B laptop", autoStart: false, room: "p4tz", status: "Idle", viewers: 0, version: "0.2.0", gpu: 0, encoder: "Intel Quick Sync Video H.264 Encoder MFT" },
  { code: "press-pc", name: "Press Room PC", autoStart: true, room: "press-pc", status: "Sharing", viewers: 12, version: "0.1.0", gpu: 3, encoder: "NVIDIA H.264 Encoder MFT" },
  { code: "w9rd", name: "Training Room laptop", autoStart: false, room: "w9rd", status: "Offline", viewers: 0, version: "0.1.0", gpu: 0, encoder: "AMD H.264 Encoder MFT" },
];

const ids = new Map<string, string>();
for (const [i, d] of machines.entries()) {
  const existing = (await db.query<{ id: string }>("select id from machines where code = $1", [d.code])).rows[0];
  const id = existing?.id ?? randomUUID();
  ids.set(d.code, id);
  if (existing) continue;
  const sharing = d.status === "Sharing";
  await db.query(
    `insert into machines (id, code, name, auto_start, token_hash, token_prefix, room_id, last_seen_at,
                          last_ip, version, update_hold, stats, stats_at)
     values ($1, $2, $3, $4, $5, 'rcd_demo00', $6, now() - ($7 || ' seconds')::interval, $8, $9, $10, $11, now())`,
    [
      id,
      d.code,
      d.name,
      d.autoStart,
      sha256(randomToken("rcd_")),
      roomIds.get(d.room),
      d.status === "Offline" ? "86400" : String(2 + i),
      `10.20.0.${10 + i}`,
      d.version,
      d.code === "press-pc",
      JSON.stringify({
        status: d.status,
        sharing: sharing ? "Display 2 (1080×1920)" : null,
        demoViewers: d.viewers,
        cpuPct: sharing ? 1.5 + i * 0.4 : 0.2,
        gpuEncodePct: d.gpu,
        encodeMs: sharing ? 3 + i * 0.6 : null,
        fps: sharing ? 30 : 0,
        encoder: d.encoder,
        display: "DISPLAY2",
        droppedFrames: 0,
        // Two screens: a laptop/desk monitor and the LED wall (portrait); auto-start hall-pc shares the wall.
        screens: [
          { id: DESK_SCREEN, name: "DELL P2422H", number: 1, x: 0, y: 0, width: 1920, height: 1080, primary: true },
          { id: WALL_SCREEN, name: "LED wall", number: 2, x: 1920, y: 0, width: 1080, height: 1920, primary: false },
        ],
        screen: sharing ? (d.code === "hall-pc" ? WALL_SCREEN : DESK_SCREEN) : null,
        screenFallback: false,
        following: false,
        layers: sharing
          ? [
              { rid: "h", width: 720, height: 1280, kbps: 1200 },
              { rid: "f", width: 1080, height: 1920, kbps: 6000 },
            ]
          : [],
      }),
    ],
  );
}
await db.query("update machines set screen_id = $1 where code = 'hall-pc' and screen_id is null", [WALL_SCREEN]);

const agents = [
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 15; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Mobile Safari/537.36",
];
const viewerCount = (await db.query<{ n: string }>("select count(*) as n from viewer_stats")).rows[0]!;
if (Number(viewerCount.n) === 0) {
  for (const [code, n] of [["hall-pc", 9], ["k7m2", 5], ["press-pc", 3]] as const) {
    for (let v = 0; v < n; v++) {
      await db.query("insert into viewer_stats (id, room_id, ip, user_agent, stats) values ($1, $2, $3, $4, $5)", [
        randomUUID(),
        roomIds.get(code),
        `10.30.0.${20 + v}`,
        agents[v % agents.length],
        JSON.stringify({
          latencyMs: 180 + ((v * 37) % 140),
          rttMs: 4 + ((v * 7) % 30),
          jitterMs: 2 + (v % 5),
          lossPct: v % 4 === 0 ? 0.4 : 0,
          fps: 30 - (v % 3),
          kbps: v % 3 === 2 ? 1150 : 2900 + ((v * 53) % 300),
          reconnects: v % 5 === 0 ? 1 : 0,
          startupMs: 600 + ((v * 97) % 900),
          width: v % 3 === 2 ? 720 : 1080,
          height: v % 3 === 2 ? 1280 : 1920,
          codec: "H264",
          layer: v % 3 === 2 ? "h" : "f",
        }),
      ]);
    }
  }
}

if (process.env.SEED_DEVICE_TOKEN) {
  await db.query("update machines set token_hash = $2, token_prefix = $3, stats = null where id = $1", [
    ids.get("hall-pc"),
    sha256(process.env.SEED_DEVICE_TOKEN),
    process.env.SEED_DEVICE_TOKEN.slice(0, 10),
  ]);
}
// A second sender in the same room as hall-pc (takeover test).
if (process.env.SEED_DEVICE_TOKEN_2) {
  await db.query("update machines set token_hash = $2, token_prefix = $3, stats = null where id = $1", [
    ids.get("hall-laptop"),
    sha256(process.env.SEED_DEVICE_TOKEN_2),
    process.env.SEED_DEVICE_TOKEN_2.slice(0, 10),
  ]);
}
if (process.env.SEED_DISPLAY_KEY) {
  await db.query("update rooms set display_key_hash = $1 where code = 'hall-pc'", [sha256(process.env.SEED_DISPLAY_KEY)]);
}

console.log(`seeded ${rooms.length} rooms, ${machines.length} machines`);
await db.end();
