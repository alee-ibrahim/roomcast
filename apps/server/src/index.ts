import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createDb, migrate } from "./db.ts";
import { LiveState } from "./live.ts";
import { DemoRelay, MediaMtx } from "./mediamtx.ts";
import { Signer } from "./tokens.ts";

const cfg = loadConfig();
const db = createDb(cfg.DATABASE_URL);
await migrate(db);

const relay = cfg.DEMO_MEDIA
  ? new DemoRelay(async () => (await db.query<{ slug: string }>("select slug from rooms order by name")).rows.map((r) => r.slug))
  : new MediaMtx(cfg);
const live = new LiveState(db, relay);
live.start();

const app = createApp({ cfg, db, relay, live, signer: new Signer(cfg.SESSION_SECRET) });

const server = serve({ fetch: app.fetch, port: cfg.PORT, hostname: "0.0.0.0" }, (info) => {
  console.log(
    `roomcast listening on :${info.port} (mode ${cfg.ROOMCAST_MODE}, rolling QR ${cfg.qrRotation ? "on" : "off"}${cfg.DEMO_MEDIA ? ", DEMO relay" : ""})`,
  );
  if (!cfg.localLogin && !cfg.oidc) console.warn("No admin login configured: set ADMIN_EMAIL/ADMIN_PASSWORD or OIDC_*");
});

const shutdown = () => {
  live.stop();
  server.close(() => void db.end().then(() => process.exit(0)));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
