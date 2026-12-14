import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { ensurePairingCodes, rotateDueCodes } from "./channels.ts";
import { loadConfig } from "./config.ts";
import { createDb, migrate } from "./db.ts";
import { ViewerIceSource } from "./ice.ts";
import { LiveState } from "./live.ts";
import { DemoRelay, LiveKit } from "./livekit.ts";
import { Signer } from "./tokens.ts";

const cfg = loadConfig();
const db = createDb(cfg.DATABASE_URL);
await migrate(db);

const relay = cfg.DEMO_MEDIA
  ? new DemoRelay(async () =>
      (
        await db.query<{ code: string; home: string; viewers: number; joined: number }>(
          `select m.code, r.code as home, coalesce((m.stats->>'demoViewers')::int, 0) as viewers,
                  case when m.sharing_room_id is null then 1 else 2 end as joined
             from machines m join rooms r on r.id = coalesce(m.sharing_room_id, m.room_id)
            where m.revoked_at is null and m.stats->>'status' = 'Sharing'`,
        )
      ).rows,
    )
  : new LiveKit(cfg);
await ensurePairingCodes(db);
const live = new LiveState(db, relay);
live.start();
// Every room: a new pairing code once a day (PAIRING_ROTATE_AT); viewers who are in keep watching.
const rotate = () =>
  void rotateDueCodes(cfg, db)
    .then((n) => n && console.log(`pairing codes rotated: ${n}`))
    .catch((err: unknown) => console.error("pairing code rotation failed", err));
rotate();
setInterval(rotate, 60_000).unref();
if (cfg.DEMO_MEDIA) {
  // Demo data has no real tray apps or phones: keep the seeded ones looking connected.
  const touch = () =>
    void Promise.all([
      db.query("update machines set last_seen_at = now(), stats_at = now() where revoked_at is null and stats->>'status' <> 'Offline'"),
      db.query("update viewer_stats set last_seen_at = now()"),
    ]).catch(() => undefined);
  touch();
  setInterval(touch, 5000).unref();
}

const ice = ViewerIceSource.fromConfig(cfg);
ice.start();
const app = createApp({ cfg, db, relay, live, signer: new Signer(cfg.SESSION_SECRET), ice });

const server = serve({ fetch: app.fetch, port: cfg.PORT, hostname: "0.0.0.0" }, (info) => {
  console.log(
    `roomcast listening on :${info.port} (mode ${cfg.ROOMCAST_MODE}, access ${cfg.ACCESS_MODE}, TURN ${cfg.TURN_PROVIDER}${cfg.DEMO_MEDIA ? ", DEMO relay" : ""})`,
  );
  if (!cfg.localLogin && !cfg.oidc) console.warn("No admin login configured: set ADMIN_EMAIL/ADMIN_PASSWORD or OIDC_*");
});

const shutdown = () => {
  live.stop();
  ice.stop();
  server.close(() => void db.end().then(() => process.exit(0)));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
