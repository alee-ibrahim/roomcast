/**
 * Seeds demo data (rooms, devices, viewer sessions with stats) for screenshots and the latency test.
 *   DATABASE_URL=... tsx src/seed-demo.ts
 * SEED_DEVICE_TOKEN=rcd_...  also registers that token as the "laptop" device of the first room (latency CI).
 * SEED_DISPLAY_KEY=...       sets that display key on the first room.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createDb, migrate } from "./db.ts";
import { randomToken, sha256 } from "./tokens.ts";

const db = createDb(process.env.DATABASE_URL ?? "");
await migrate(db);

const rooms = [
  ["main-hall", "Main Hall"],
  ["room-a", "Committee Room A"],
  ["room-b", "Committee Room B"],
  ["press", "Press Briefing Room"],
  ["auditorium", "Auditorium"],
  ["training", "Training Room"],
] as const;

const agents = [
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 15; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Mobile Safari/537.36",
];

let first: string | undefined;
for (const [i, [slug, name]] of rooms.entries()) {
  const existing = (await db.query<{ id: string }>("select id from rooms where slug = $1", [slug])).rows[0];
  const id = existing?.id ?? randomUUID();
  first ??= id;
  if (!existing) {
    await db.query(
      "insert into rooms (id, slug, name, qr_secret, live_source, is_open) values ($1, $2, $3, $4, $5, $6)",
      [id, slug, name, randomBytes(32), i % 3 === 1 ? "pc" : "laptop", i !== 5],
    );
    for (const source of ["laptop", "pc"] as const) {
      await db.query(
        `insert into devices (id, room_id, source, name, token_hash, token_prefix, last_seen_at, last_ip, version, update_hold)
         values ($1, $2, $3, $4, $5, 'rcd_demo00', now() - ($6 || ' seconds')::interval, $7, $8, $9)`,
        [randomUUID(), id, source, `${name} ${source === "pc" ? "media PC" : "laptop"}`, sha256(randomToken("rcd_")), String(i * 40 + (source === "pc" ? 5 : 2)), `10.20.${i}.${source === "pc" ? 11 : 10}`, i === 4 ? "0.1.0" : "0.1.1", i === 1 && source === "pc"],
      );
    }
    const viewers = [6, 9, 3, 0, 12, 0][i]!;
    for (let v = 0; v < viewers; v++) {
      await db.query(
        `insert into viewer_sessions (id, room_id, epoch, expires_at, ip, user_agent, last_seen_at, stats, stats_at)
         values ($1, $2, 1, now() + interval '3 hours', $3, $4, now(), $5, now())`,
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
            kbps: 2900 + ((v * 53) % 300),
            jitterBufferMs: 40 + ((v * 11) % 50),
            reconnects: v % 5 === 0 ? 1 : 0,
            startupMs: 600 + ((v * 97) % 900),
            width: 1080,
            height: 1920,
            codec: "H264",
            source: "laptop",
          }),
        ],
      );
    }
  }
}

if (process.env.SEED_DEVICE_TOKEN && first) {
  await db.query(
    `insert into devices (id, room_id, source, name, token_hash, token_prefix) values ($1, $2, 'laptop', 'CI publisher', $3, $4)
     on conflict (token_hash) do nothing`,
    [randomUUID(), first, sha256(process.env.SEED_DEVICE_TOKEN), process.env.SEED_DEVICE_TOKEN.slice(0, 10)],
  );
}
if (process.env.SEED_DISPLAY_KEY && first) {
  await db.query("update rooms set display_key_hash = $2 where id = $1", [first, sha256(process.env.SEED_DISPLAY_KEY)]);
}

console.log(`seeded ${rooms.length} rooms`);
await db.end();
