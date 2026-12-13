import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import type { AppEnv, Deps } from "./context.ts";
import { adminRoutes } from "./routes/admin.ts";
import { authRoutes } from "./routes/auth.ts";
import { hookRoutes } from "./routes/hook.ts";
import { viewerRoutes } from "./routes/viewer.ts";

function webDist(configured?: string): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [configured, path.resolve(here, "..", "public"), path.resolve(here, "..", "..", "web", "dist")];
  return candidates.find((p): p is string => Boolean(p && existsSync(path.join(p, "index.html"))));
}

export function createApp(deps: Deps) {
  const app = new Hono<AppEnv>();

  app.use(
    "*",
    secureHeaders({
      // The viewer needs blob:/mediastream video and the canvas; the admin is a plain SPA.
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", "data:", "blob:"],
        mediaSrc: ["'self'", "blob:", "mediastream:"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
      referrerPolicy: "no-referrer",
    }),
  );

  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", async (c) => {
    try {
      await deps.db.query("select 1");
      return c.json({ ok: true, relay: deps.live.relayOk });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  app.route("/", hookRoutes(deps));
  app.route("/", viewerRoutes(deps));
  app.route("/api/auth", authRoutes(deps));
  app.route("/api/admin", adminRoutes(deps));
  app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
  app.all("/internal/*", (c) => c.body(null, 404));

  const dist = webDist(deps.cfg.WEB_DIST);
  if (dist) {
    const index = readFileSync(path.join(dist, "index.html"), "utf8");
    app.use("/assets/*", async (c, next) => {
      await next();
      if (c.res.ok) c.res.headers.set("cache-control", "public, max-age=31536000, immutable");
    });
    app.use("*", serveStatic({ root: path.relative(process.cwd(), dist) || "." }));
    // SPA fallback for client-side routes (/r/<room>, /admin/..., /display/<room>).
    app.get("*", (c) => {
      c.header("cache-control", "no-store");
      return c.html(index);
    });
  }

  return app;
}
