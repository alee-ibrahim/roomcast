import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { type Deps, RateLimiter, SLUG_RE, clientIp } from "../context.ts";
import type { RoomRow, Source, ViewerSessionRow } from "../db.ts";
import type { RoomLive } from "../live.ts";
import { SOURCE_IDENTITY, VIEWER_PREFIX } from "../livekit.ts";
import { qrUrl, roomBySlug, sessionValid } from "../rooms.ts";
import { sha256, verifyQrToken } from "../tokens.ts";

const viewerCookie = (slug: string) => `rc_v_${slug.replace(/-/g, "_")}`;
const COOKIE_MAX_AGE = 400 * 24 * 3600; // browsers cap cookies at 400 days; the server decides validity
const VIEWER_ID_RE = /^[a-z0-9-]{8,40}$/;

const statsSchema = z.object({
  viewerId: z.string().regex(VIEWER_ID_RE),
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
  layer: z.string().max(10).nullish(),
  source: z.enum(["laptop", "pc"]).nullish(),
});

const heartbeatSchema = z
  .object({
    status: z.string().max(200).optional(),
    cpuPct: z.number().min(0).max(1000).nullish(),
    gpuEncodePct: z.number().min(0).max(1000).nullish(),
    encodeMs: z.number().min(0).max(10_000).nullish(),
    fps: z.number().min(0).max(240).nullish(),
    layers: z
      .array(z.object({ rid: z.string().max(4), width: z.number().int(), height: z.number().int(), kbps: z.number() }))
      .max(4)
      .optional(),
    encoder: z.string().max(120).nullish(),
    display: z.string().max(60).nullish(),
    displayActive: z.boolean().optional(),
    droppedFrames: z.number().int().min(0).nullish(),
    /** ms since the captured picture last changed */
    contentChangedAgoMs: z.number().int().min(0).nullish(),
  })
  .partial();

/** WHIP resources LiveKit hands out (Location /whip/v1/<participant id>), proxied under /api/media. */
const RESOURCE_RE = /^\/whip\/v1\/[A-Za-z0-9_-]{1,64}$/;

export function viewerRoutes(deps: Deps) {
  const { cfg, db, relay, live, signer } = deps;
  const app = new Hono();
  const joinLimiter = new RateLimiter(60, 60_000);

  /**
   * Who may watch. Local mode: anyone who can reach the server (the venue network is the gate).
   * Cloud mode (rolling QR): a session cookie from a QR scan, valid while the room is in use.
   */
  async function access(c: Context, slug: string) {
    const room = await roomBySlug(db, slug);
    if (!room) return { error: "not_found" as const };
    if (!cfg.qrRotation) return { room, session: null };
    const claims = await signer.verifyViewer(getCookie(c, viewerCookie(slug)));
    if (!claims || claims.room !== room.id) return { error: "no_session" as const, room };
    const s = (await db.query<ViewerSessionRow>("select * from viewer_sessions where id = $1", [claims.sid])).rows[0];
    if (!sessionValid(cfg, room, s, claims.epoch)) return { error: "ended" as const, room };
    return { room, session: s };
  }

  const publicLive = (l: RoomLive | undefined) =>
    l
      ? { liveSource: l.effective, online: l.sources[l.effective].online, epoch: l.epoch }
      : { liveSource: "laptop" as Source, online: false, epoch: 0 };

  // QR target. Rolling mode: checks the time-window token, creates a session, sets the cookie. Then the viewer.
  app.get("/j/:slug", async (c) => {
    const slug = c.req.param("slug");
    if (!SLUG_RE.test(slug)) return c.notFound();
    if (!cfg.qrRotation) return c.redirect(`/r/${slug}`, 302);
    const ip = clientIp(c, cfg.TRUST_PROXY);
    if (!joinLimiter.allow(ip)) return c.redirect(`/r/${slug}?e=busy`, 302);
    const existing = await access(c, slug);
    if ("session" in existing && existing.session) return c.redirect(`/r/${slug}`, 302);
    const room = await roomBySlug(db, slug);
    if (!room) return c.redirect(`/r/${slug}?e=unknown`, 302);
    const t = c.req.query("t") ?? "";
    if (!verifyQrToken(t, room.qr_secret, room.slug, room.epoch, Date.now(), cfg.QR_WINDOW_SECONDS)) {
      return c.redirect(`/r/${slug}?e=expired`, 302);
    }
    const id = randomUUID();
    await db.query(
      "insert into viewer_sessions (id, room_id, epoch, ip, user_agent) values ($1, $2, $3, $4, $5)",
      [id, room.id, room.epoch, ip, (c.req.header("user-agent") ?? "").slice(0, 300)],
    );
    setCookie(c, viewerCookie(slug), await signer.signViewer({ sid: id, room: room.id, epoch: room.epoch }, COOKIE_MAX_AGE), {
      httpOnly: true,
      secure: cfg.secureCookies,
      sameSite: "Lax",
      path: "/",
      maxAge: COOKIE_MAX_AGE,
    });
    return c.redirect(`/r/${slug}`, 302);
  });

  // NTP-style clock sync for diagnostics (viewers and senders).
  app.get("/api/time", (c) => {
    c.header("cache-control", "no-store");
    return c.json({ now: Date.now() });
  });

  // Viewer join: a subscribe-only LiveKit token for this room (LiveKit refreshes it while connected).
  app.post("/api/rooms/:slug/join", async (c) => {
    c.header("cache-control", "no-store");
    const slug = c.req.param("slug");
    if (!joinLimiter.allow(clientIp(c, cfg.TRUST_PROXY))) return c.json({ error: "busy" }, 429);
    const r = await access(c, slug);
    if ("error" in r) {
      return c.json(
        { error: r.error, qrRotation: cfg.qrRotation, room: r.room ? { name: r.room.name, slug: r.room.slug } : null },
        r.error === "not_found" ? 404 : 401,
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as { viewerId?: string };
    const viewerId = r.session?.id ?? (VIEWER_ID_RE.test(body.viewerId ?? "") ? body.viewerId! : randomUUID());
    if (r.session) await db.query("update viewer_sessions set last_seen_at = now() where id = $1", [r.session.id]);
    const token = await relay.token({
      identity: `${VIEWER_PREFIX}${viewerId}`,
      room: r.room.slug,
      subscribe: true,
      hidden: true,
      ttlSeconds: 24 * 3600,
    });
    return c.json({
      room: { name: r.room.name, slug: r.room.slug },
      viewerId,
      livekitUrl: cfg.livekitPublicUrl,
      token,
      sourceIdentity: SOURCE_IDENTITY,
      ...publicLive(live.get(r.room.slug)),
    });
  });

  // Server-sent events: what to play now; "ended" only when rolling-QR access ran out or was revoked.
  app.get("/api/rooms/:slug/events", async (c) => {
    const slug = c.req.param("slug");
    const r = await access(c, slug);
    if ("error" in r) return c.json({ error: r.error }, 401);
    c.header("cache-control", "no-store");
    c.header("x-accel-buffering", "no");
    return streamSSE(c, async (stream) => {
      let closed = false;
      const listener = (l: RoomLive) => {
        void stream.writeSSE({ event: "state", data: JSON.stringify(publicLive(l)) });
      };
      live.on(`room:${slug}`, listener);
      stream.onAbort(() => {
        closed = true;
      });
      await stream.writeSSE({ event: "state", data: JSON.stringify(publicLive(live.get(slug))) });
      try {
        while (!closed) {
          await stream.sleep(20_000);
          if (closed) break;
          if (r.session) {
            const fresh = await roomBySlug(db, slug);
            const s = (await db.query<ViewerSessionRow>("select * from viewer_sessions where id = $1", [r.session.id])).rows[0];
            if (!fresh || !sessionValid(cfg, fresh, s, r.session.epoch)) {
              await stream.writeSSE({ event: "ended", data: JSON.stringify({ reason: "session_ended" }) });
              break;
            }
          }
          await stream.writeSSE({ event: "ping", data: String(Date.now()) });
        }
      } finally {
        live.off(`room:${slug}`, listener);
      }
    });
  });

  app.post("/api/rooms/:slug/stats", async (c) => {
    const r = await access(c, c.req.param("slug"));
    if ("error" in r) return c.json({ error: r.error }, 401);
    const parsed = statsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid" }, 400);
    const { viewerId, ...stats } = parsed.data;
    await db.query(
      `insert into viewer_stats (id, room_id, session_id, ip, user_agent, stats) values ($1, $2, $3, $4, $5, $6)
       on conflict (id) do update set stats = excluded.stats, last_seen_at = now(), ip = excluded.ip, room_id = excluded.room_id`,
      [
        r.session?.id ?? viewerId,
        r.room.id,
        r.session?.id ?? null,
        clientIp(c, cfg.TRUST_PROXY),
        (c.req.header("user-agent") ?? "").slice(0, 300),
        JSON.stringify(stats),
      ],
    );
    return c.body(null, 204);
  });

  // WHIP (sender -> LiveKit): device token in, publisher token for identity src-<source> out.
  app.post("/api/ingest/:slug/:source/whip", async (c) => {
    const slug = c.req.param("slug");
    const source = c.req.param("source") as Source;
    if (source !== "laptop" && source !== "pc") return c.json({ error: "bad_source" }, 400);
    const device = await deviceFromRequest(deps, c);
    if (!device || device.slug !== slug || device.source !== source) return c.json({ error: "unauthorized" }, 401);
    const sdp = await c.req.text();
    if (!sdp || sdp.length > 64_000) return c.json({ error: "bad_sdp" }, 400);
    const token = await publisherToken(deps, slug, source);
    const res = await relay.forward("POST", "/whip/v1", {
      body: sdp,
      headers: { "content-type": "application/sdp", authorization: `Bearer ${token}` },
    });
    if (res.ok) void live.refresh();
    return relayResponse(res);
  });

  // Trickle ICE / teardown of a sender's WHIP session (device token required).
  app.on(["PATCH", "DELETE"], "/api/media/*", async (c) => {
    const path = c.req.path.slice("/api/media".length);
    if (!RESOURCE_RE.test(path)) return c.json({ error: "bad_resource" }, 400);
    const device = await deviceFromRequest(deps, c);
    if (!device) return c.json({ error: "unauthorized" }, 401);
    const headers: Record<string, string> = { authorization: `Bearer ${await publisherToken(deps, device.slug, device.source)}` };
    for (const h of ["content-type", "if-match"]) {
      const v = c.req.header(h);
      if (v) headers[h] = v;
    }
    const body = c.req.method === "PATCH" ? await c.req.text() : undefined;
    return relayResponse(await relay.forward(c.req.method, path, { body, headers }));
  });

  // Entrance display: full-screen QR, authorised by the per-room display key.
  app.get("/api/display/:slug/qr", async (c) => {
    c.header("cache-control", "no-store");
    const room = await roomBySlug(db, c.req.param("slug"));
    const key = c.req.query("k") ?? "";
    if (!room || !room.display_key_hash || sha256(key) !== room.display_key_hash) {
      return c.json({ error: "unauthorized" }, 401);
    }
    return c.json({ room: { name: room.name, slug: room.slug }, ...qrUrl(cfg, room) });
  });

  // Sender heartbeat (every 10 s): reports health, gets room, QR, live state and update policy.
  app.on(["GET", "POST"], "/api/device/config", async (c) => {
    const device = await deviceFromRequest(deps, c);
    if (!device) return c.json({ error: "unauthorized" }, 401);
    if (c.req.method === "POST") {
      const hb = heartbeatSchema.safeParse(await c.req.json().catch(() => ({})));
      if (hb.success) {
        const { contentChangedAgoMs, ...stats } = hb.data;
        await db.query(
          `update devices set stats = $2, stats_at = now(),
                  content_changed_at = case when $3::bigint is null then content_changed_at
                                            else now() - ($3::bigint * interval '1 millisecond') end
            where id = $1`,
          [device.id, JSON.stringify(stats), contentChangedAgoMs ?? null],
        );
      }
    }
    const room = await roomBySlug(db, device.slug);
    if (!room) return c.json({ error: "not_found" }, 404);
    const l = live.get(room.slug);
    return c.json({
      room: { name: room.name, slug: room.slug },
      source: device.source,
      overlay: room.overlay_enabled,
      isLive: l ? l.effective === device.source && l.sources[device.source].online : false,
      whipUrl: `${cfg.PUBLIC_URL}/api/ingest/${room.slug}/${device.source}/whip`,
      qr: qrUrl(cfg, room),
      now: Date.now(),
      // Auto-update policy set in the admin: the sender never swaps its binary while it is the live source.
      update: { channel: device.update_channel, hold: device.update_hold, pin: device.update_pin },
    });
  });

  return app;
}

function publisherToken(deps: Deps, slug: string, source: Source) {
  return deps.relay.token({
    identity: SOURCE_IDENTITY[source],
    name: source === "pc" ? "Media PC" : "Laptop",
    room: slug,
    publish: true,
    ttlSeconds: 24 * 3600,
  });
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

/** Passes a WHIP response through, rewriting the resource Location under /api/media. */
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

export type { RoomRow };
