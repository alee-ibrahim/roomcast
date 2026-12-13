import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { type Deps, RateLimiter, SLUG_RE, clientIp } from "../context.ts";
import type { Source, ViewerSessionRow } from "../db.ts";
import type { RoomLive } from "../live.ts";
import { mediaPath, qrUrl, roomBySlug, sessionValid } from "../rooms.ts";
import { sha256, verifyQrToken } from "../tokens.ts";

const viewerCookie = (slug: string) => `rc_v_${slug.replace(/-/g, "_")}`;

const statsSchema = z.object({
  latencyMs: z.number().min(0).max(600_000).nullish(),
  rttMs: z.number().min(0).max(60_000).nullish(),
  jitterMs: z.number().min(0).max(60_000).nullish(),
  lossPct: z.number().min(0).max(100).nullish(),
  fps: z.number().min(0).max(240).nullish(),
  kbps: z.number().min(0).max(1_000_000).nullish(),
  jitterBufferMs: z.number().min(0).max(60_000).nullish(),
  framesDropped: z.number().int().min(0).nullish(),
  freezes: z.number().int().min(0).nullish(),
  reconnects: z.number().int().min(0).nullish(),
  startupMs: z.number().min(0).max(600_000).nullish(),
  width: z.number().int().min(0).max(16384).nullish(),
  height: z.number().int().min(0).max(16384).nullish(),
  codec: z.string().max(40).nullish(),
  source: z.enum(["laptop", "pc"]).nullish(),
});

/** Paths of WHIP/WHEP resources MediaMTX hands out (Location header), proxied under /api/media. */
const RESOURCE_RE = /^\/[a-z0-9-]+\/(laptop|pc)\/(whep|whip)\/[0-9a-f-]{36}$/;

export function viewerRoutes(deps: Deps) {
  const { cfg, db, relay, live, signer } = deps;
  const app = new Hono();
  const joinLimiter = new RateLimiter(30, 60_000);

  async function currentSession(c: Context, slug: string) {
    const room = await roomBySlug(db, slug);
    if (!room) return { error: "not_found" as const };
    const claims = await signer.verifyViewer(getCookie(c, viewerCookie(slug)));
    if (!claims || claims.room !== room.id) return { error: "no_session" as const, room };
    const s = (await db.query<ViewerSessionRow>("select * from viewer_sessions where id = $1", [claims.sid])).rows[0];
    if (!sessionValid(room, s, claims.epoch)) return { error: room.is_open ? "ended" as const : "closed" as const, room };
    return { room, session: s };
  }

  const publicLive = (l: RoomLive | undefined) =>
    l
      ? { liveSource: l.effective, online: l.sources[l.effective].online, open: l.open, epoch: l.epoch }
      : { liveSource: "laptop", online: false, open: true, epoch: 0 };

  // QR target: validates the (optional) rolling token, creates a viewer session, sets the cookie, redirects.
  app.get("/j/:slug", async (c) => {
    const slug = c.req.param("slug");
    if (!SLUG_RE.test(slug)) return c.notFound();
    const ip = clientIp(c, cfg.TRUST_PROXY);
    if (!joinLimiter.allow(ip)) return c.redirect(`/r/${slug}?e=busy`, 302);
    const room = await roomBySlug(db, slug);
    if (!room) return c.redirect(`/r/${slug}?e=unknown`, 302);
    if (!room.is_open) return c.redirect(`/r/${slug}?e=closed`, 302);
    if (cfg.qrRotation) {
      const t = c.req.query("t") ?? "";
      if (!verifyQrToken(t, room.qr_secret, room.slug, room.epoch, Date.now(), cfg.QR_WINDOW_SECONDS)) {
        return c.redirect(`/r/${slug}?e=expired`, 302);
      }
    }
    // Reuse a still-valid session of this browser (rescans, refreshes) instead of piling up rows.
    const existing = await currentSession(c, slug);
    if ("session" in existing && existing.session) return c.redirect(`/r/${slug}`, 302);

    const id = randomUUID();
    const expires = new Date(Date.now() + cfg.VIEWER_MAX_HOURS * 3600_000);
    await db.query(
      "insert into viewer_sessions (id, room_id, epoch, expires_at, ip, user_agent) values ($1, $2, $3, $4, $5, $6)",
      [id, room.id, room.epoch, expires, ip, (c.req.header("user-agent") ?? "").slice(0, 300)],
    );
    const ttl = Math.floor((expires.getTime() - Date.now()) / 1000);
    setCookie(c, viewerCookie(slug), await signer.signViewer({ sid: id, room: room.id, epoch: room.epoch }, ttl), {
      httpOnly: true,
      secure: cfg.secureCookies,
      sameSite: "Lax",
      path: "/",
      maxAge: ttl,
    });
    return c.redirect(`/r/${slug}`, 302);
  });

  // NTP-style clock sync for diagnostics (viewers and senders).
  app.get("/api/time", (c) => {
    c.header("cache-control", "no-store");
    return c.json({ now: Date.now() });
  });

  app.get("/api/rooms/:slug/viewer", async (c) => {
    c.header("cache-control", "no-store");
    const r = await currentSession(c, c.req.param("slug"));
    if ("error" in r) {
      return c.json(
        { error: r.error, qrRotation: cfg.qrRotation, room: r.room ? { name: r.room.name, slug: r.room.slug } : null },
        r.error === "not_found" ? 404 : 401,
      );
    }
    return c.json({
      room: { name: r.room.name, slug: r.room.slug },
      session: { id: r.session.id, expiresAt: r.session.expires_at },
      iceServers: cfg.iceServers,
      ...publicLive(live.get(r.room.slug)),
    });
  });

  // Server-sent events: what to play now; "ended" when the session is revoked or the room session ends.
  app.get("/api/rooms/:slug/events", async (c) => {
    const slug = c.req.param("slug");
    const r = await currentSession(c, slug);
    if ("error" in r) return c.json({ error: r.error }, 401);
    const { session } = r;
    await db.query("update viewer_sessions set last_seen_at = now() where id = $1", [session.id]);
    c.header("cache-control", "no-store");
    c.header("x-accel-buffering", "no");
    return streamSSE(c, async (stream) => {
      let closed = false;
      const send = (l: RoomLive) => {
        if (l.epoch !== session.epoch || !l.open) {
          void stream.writeSSE({ event: "ended", data: JSON.stringify({ reason: "room_session_ended" }) });
          closed = true;
          return;
        }
        void stream.writeSSE({ event: "state", data: JSON.stringify(publicLive(l)) });
      };
      const listener = (l: RoomLive) => send(l);
      live.on(`room:${slug}`, listener);
      stream.onAbort(() => {
        closed = true;
      });
      await stream.writeSSE({ event: "state", data: JSON.stringify(publicLive(live.get(slug))) });
      try {
        while (!closed) {
          await stream.sleep(15_000);
          if (closed) break;
          const s = (
            await db.query<ViewerSessionRow>(
              "update viewer_sessions set last_seen_at = now() where id = $1 returning *",
              [session.id],
            )
          ).rows[0];
          const fresh = await roomBySlug(db, slug);
          if (!fresh || !sessionValid(fresh, s, session.epoch)) {
            await stream.writeSSE({ event: "ended", data: JSON.stringify({ reason: "session_ended" }) });
            break;
          }
          await stream.writeSSE({ event: "ping", data: String(Date.now()) });
        }
      } finally {
        live.off(`room:${slug}`, listener);
      }
    });
  });

  // WHEP: viewer cookie -> internal read token -> MediaMTX.
  app.post("/api/rooms/:slug/whep", async (c) => {
    const slug = c.req.param("slug");
    const r = await currentSession(c, slug);
    if ("error" in r) return c.json({ error: r.error }, 401);
    const source = c.req.query("source");
    if (source !== "laptop" && source !== "pc") return c.json({ error: "bad_source" }, 400);
    const sdp = await c.req.text();
    if (!sdp || sdp.length > 64_000) return c.json({ error: "bad_sdp" }, 400);
    const until = Math.floor(r.session.expires_at.getTime() / 1000);
    const token = await signer.signMedia({ act: "read", path: mediaPath(slug, source), ref: r.session.id, until });
    const res = await relay.forward("POST", `/${mediaPath(slug, source)}/whep?vs=${r.session.id}`, {
      body: sdp,
      headers: { "content-type": "application/sdp", authorization: `Bearer ${token}` },
    });
    await db.query("update viewer_sessions set last_seen_at = now() where id = $1", [r.session.id]);
    return relayResponse(res);
  });

  // WHIP: device token -> internal publish token -> MediaMTX.
  app.post("/api/ingest/:slug/:source/whip", async (c) => {
    const slug = c.req.param("slug");
    const source = c.req.param("source") as Source;
    if (source !== "laptop" && source !== "pc") return c.json({ error: "bad_source" }, 400);
    const device = await deviceFromRequest(deps, c);
    if (!device || device.slug !== slug || device.source !== source) return c.json({ error: "unauthorized" }, 401);
    const sdp = await c.req.text();
    if (!sdp || sdp.length > 64_000) return c.json({ error: "bad_sdp" }, 400);
    const token = await signer.signMedia({
      act: "publish",
      path: mediaPath(slug, source),
      ref: device.id,
      until: Math.floor(Date.now() / 1000) + 7 * 24 * 3600,
    });
    const res = await relay.forward("POST", `/${mediaPath(slug, source)}/whip`, {
      body: sdp,
      headers: { "content-type": "application/sdp", authorization: `Bearer ${token}` },
    });
    if (res.ok) void live.refresh();
    return relayResponse(res);
  });

  // Trickle ICE / teardown on WHIP and WHEP resources. The resource URL itself is the capability (random UUID).
  app.on(["PATCH", "DELETE"], "/api/media/*", async (c) => {
    const path = c.req.path.slice("/api/media".length);
    if (!RESOURCE_RE.test(path)) return c.json({ error: "bad_resource" }, 400);
    const headers: Record<string, string> = {};
    for (const h of ["content-type", "if-match"]) {
      const v = c.req.header(h);
      if (v) headers[h] = v;
    }
    const body = c.req.method === "PATCH" ? await c.req.text() : undefined;
    return relayResponse(await relay.forward(c.req.method, path, { body, headers }));
  });

  app.post("/api/rooms/:slug/stats", async (c) => {
    const r = await currentSession(c, c.req.param("slug"));
    if ("error" in r) return c.json({ error: r.error }, 401);
    const parsed = statsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid" }, 400);
    await db.query("update viewer_sessions set stats = $2, stats_at = now(), last_seen_at = now() where id = $1", [
      r.session.id,
      JSON.stringify(parsed.data),
    ]);
    return c.body(null, 204);
  });

  // Entrance display: full-screen QR, authorised by the per-room display key.
  app.get("/api/display/:slug/qr", async (c) => {
    c.header("cache-control", "no-store");
    const room = await roomBySlug(db, c.req.param("slug"));
    const key = c.req.query("k") ?? "";
    if (!room || !room.display_key_hash || sha256(key) !== room.display_key_hash) {
      return c.json({ error: "unauthorized" }, 401);
    }
    return c.json({ room: { name: room.name, slug: room.slug, open: room.is_open }, ...qrUrl(cfg, room) });
  });

  // Sender: room info and the QR to overlay; doubles as the device heartbeat.
  app.get("/api/device/config", async (c) => {
    const device = await deviceFromRequest(deps, c);
    if (!device) return c.json({ error: "unauthorized" }, 401);
    const room = await roomBySlug(db, device.slug);
    if (!room) return c.json({ error: "not_found" }, 404);
    const l = live.get(room.slug);
    return c.json({
      room: { name: room.name, slug: room.slug, open: room.is_open },
      source: device.source,
      overlay: room.overlay_enabled,
      isLive: l ? l.effective === device.source : false,
      whipUrl: `${cfg.PUBLIC_URL}/api/ingest/${room.slug}/${device.source}/whip`,
      qr: qrUrl(cfg, room),
      now: Date.now(),
      // Auto-update policy set in the admin: the sender never swaps its binary while it is the live source.
      update: {
        channel: device.update_channel,
        hold: device.update_hold,
        pin: device.update_pin,
      },
    });
  });

  return app;
}

async function deviceFromRequest(deps: Deps, c: Context) {
  const auth = c.req.header("authorization") ?? "";
  const m = /^Bearer\s+(rcd_[A-Za-z0-9_-]{20,})$/.exec(auth);
  if (!m) return undefined;
  const row = (
    await deps.db.query<{
      id: string;
      source: Source;
      slug: string;
      version: string | null;
      update_channel: "stable" | "beta";
      update_hold: boolean;
      update_pin: string | null;
    }>(
      `update devices d set last_seen_at = now(), last_ip = $2, version = coalesce($3, d.version)
         from rooms r
        where d.token_hash = $1 and d.revoked_at is null and r.id = d.room_id
       returning d.id, d.source, r.slug, d.version, d.update_channel, d.update_hold, d.update_pin`,
      [sha256(m[1]!), clientIp(c, deps.cfg.TRUST_PROXY), senderVersion(c)],
    )
  ).rows[0];
  return row;
}

/** Version the sender reports in X-Roomcast-Sender-Version (semver, else ignored). */
function senderVersion(c: Context): string | null {
  const v = c.req.header("x-roomcast-sender-version")?.trim() ?? "";
  return /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/.test(v) ? v : null;
}

/** Passes a MediaMTX WHIP/WHEP response through, rewriting the resource Location under /api/media. */
async function relayResponse(res: Response): Promise<Response> {
  const headers = new Headers();
  for (const h of ["content-type", "etag", "accept-patch", "link"]) {
    const v = res.headers.get(h);
    if (v) headers.set(h, v);
  }
  const loc = res.headers.get("location");
  if (loc) {
    const path = loc.startsWith("http") ? new URL(loc).pathname : loc;
    headers.set("location", `/api/media${path}`);
  }
  headers.set("cache-control", "no-store");
  const body = res.status === 204 ? null : await res.arrayBuffer();
  return new Response(body, { status: res.status, headers });
}

