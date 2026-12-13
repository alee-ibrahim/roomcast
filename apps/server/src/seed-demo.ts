/**
 * Seeds demo data (rooms, senders with health stats, viewers with playback stats) for screenshots and the latency test.
 *   DATABASE_URL=... tsx src/seed-demo.ts
 * SEED_DEVICE_TOKEN=rcd_...  also registers that token as the "laptop" sender of the first room (latency CI).
 * SEED_DISPLAY_KEY=...       sets that display key on the first room.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createDb, migrate } from "./db.ts";
import { randomToken, sha256 } from "./tokens.ts";

const db = createDb(process.env.DATABASE_URL ?? "");
await migrate(db);

// Ordered by name, as the demo relay assigns live state in name order.
const rooms = [
  ["auditorium", "Auditorium"],
  ["room-a", "Committee Room A"],
  ["room-b", "Committee Room B"],
  ["main-hall", "Main Hall"],
  ["press", "Press Briefing Room"],
  ["training", "Training Room"],
] as const;

const agents = [
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 15; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Mobile Safari/537.36",
];
const layers = ["f", "h", "q"];

let mainHall: string | undefined;
for (const [i, [slug, name]] of rooms.entries()) {
  const existing = (await db.query<{ id: string }>("select id from rooms where slug = $1", [slug])).rows[0];
  const id = existing?.id ?? randomUUID();
  if (slug === "main-hall") mainHall = id;
  if (existing) continue;
  await db.query(
    "insert into rooms (id, slug, name, qr_secret, live_source, last_active_at) values ($1, $2, $3, $4, $5, now())",
    [id, slug, name, randomBytes(32), i === 2 ? "pc" : "auto"],
  );
  for (const source of ["laptop", "pc"] as const) {
    const gpu = source === "pc" ? 3 + i : 6 + i;
    await db.query(
      `insert into devices (id, room_id, source, name, token_hash, token_prefix, last_seen_at, last_ip, version,
                            update_hold, stats, stats_at, content_changed_at)
       values ($1, $2, $3, $4, $5, 'rcd_demo00', now() - ($6 || ' seconds')::interval, $7, $8, $9, $10, now(),
               now() - interval '20 seconds')`,
      [
        randomUUID(),
        id,
        source,
        `${name} ${source === "pc" ? "media PC" : "laptop"}`,
        sha256(randomToken("rcd_")),
        String(i * 40 + (source === "pc" ? 5 : 2)),
        `10.20.${i}.${source === "pc" ? 11 : 10}`,
        i === 4 ? "0.1.0" : "0.2.0",
        i === 1 && source === "pc",
        JSON.stringify({
          status: "Streaming",
          cpuPct: source === "pc" ? 1.2 : 2.8,
          gpuEncodePct: gpu,
          encodeMs: source === "pc" ? 3.1 : 5.4,
          fps: 30,
          encoder: source === "pc" ? "NVIDIA H.264 Encoder MFT" : "Intel Quick Sync Video H.264 Encoder MFT",
          display: source === "pc" ? "DISPLAY2" : "DISPLAY2",
          displayActive: true,
          droppedFrames: 0,
          layers: [
            { rid: "f", width: 1080, height: 1920, kbps: 3000 },
            { rid: "h", width: 720, height: 1280, kbps: 1500 },
            { rid: "q", width: 360, height: 640, kbps: 400 },
          ],
        }),
      ],
    );
  }
  const viewers = [6, 9, 3, 12, 0, 0][i]!;
  for (let v = 0; v < viewers; v++) {
    await db.query(
      `insert into viewer_stats (id, room_id, ip, user_agent, stats) values ($1, $2, $3, $4, $5)`,
      [
        randomUUID(),
        id,
        `10.30.${i}.${20 + v}`,
        agents[v % agents.length],
        JSON.stringify({
          latencyMs: 180 + ((v * 37) % 140),
          rttMs: 4 + ((v * 7) % 30),
          jitterMs: 2 + (v % 5),
          lossPct: v % 4 === 0 ? 0.4 : 0,
          fps: 30 - (v % 3),
          kbps: v % 3 === 2 ? 1400 : 2900 + ((v * 53) % 300),
          jitterBufferMs: 40 + ((v * 11) % 50),
          reconnects: v % 5 === 0 ? 1 : 0,
          startupMs: 600 + ((v * 97) % 900),
          width: 1080,
          height: 1920,
          codec: "H264",
          layer: layers[v % 3 === 2 ? 1 : 0],
          source: "laptop",
        }),
      ],
    );
  }
}

if (process.env.SEED_DEVICE_TOKEN && mainHall) {
  await db.query(
    `insert into devices (id, room_id, source, name, token_hash, token_prefix) values ($1, $2, 'laptop', 'CI publisher', $3, $4)
     on conflict (token_hash) do nothing`,
    [randomUUID(), mainHall, sha256(process.env.SEED_DEVICE_TOKEN), process.env.SEED_DEVICE_TOKEN.slice(0, 10)],
  );
}
if (process.env.SEED_DISPLAY_KEY && mainHall) {
  await db.query("update rooms set display_key_hash = $2 where id = $1", [mainHall, sha256(process.env.SEED_DISPLAY_KEY)]);
}

console.log(`seeded ${rooms.length} rooms`);
await db.end();
