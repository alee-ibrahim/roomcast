import { randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { type AppEnv, type Deps, SLUG_RE, audit } from "../context.ts";
import type { DeviceRow, RoomRow, ViewerStatsRow } from "../db.ts";
import type { RoomLive } from "../live.ts";
import { qrUrl, removeViewers, roomById } from "../rooms.ts";
import { randomToken, sha256 } from "../tokens.ts";
import { requireAdmin } from "./auth.ts";

const offline: RoomLive["sources"] = { laptop: { online: false, layers: 0 }, pc: { online: false, layers: 0 } };
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

function deviceJson(d: DeviceRow & { room_slug?: string; room_name?: string }) {
  return {
    id: d.id,
    roomId: d.room_id,
    roomSlug: d.room_slug,
    roomName: d.room_name,
    source: d.source,
    name: d.name,
    tokenPrefix: d.token_prefix,
    createdAt: d.created_at,
    lastSeenAt: d.last_seen_at,
    lastIp: d.last_ip,
    revokedAt: d.revoked_at,
    version: d.version,
    updateChannel: d.update_channel,
    updateHold: d.update_hold,
    updatePin: d.update_pin,
    stats: d.stats,
    statsAt: d.stats_at,
    contentChangedAt: d.content_changed_at,
  };
}

function viewerJson(v: ViewerStatsRow & { room_slug?: string; room_name?: string }) {
  return {
    id: v.id,
    roomId: v.room_id,
    roomSlug: v.room_slug,
    roomName: v.room_name,
    sessionId: v.session_id,
    ip: v.ip,
    userAgent: v.user_agent,
    firstSeenAt: v.first_seen_at,
    lastSeenAt: v.last_seen_at,
    stats: v.stats,
  };
}

function avg(values: (number | null | undefined)[]): number | null {
  const v = values.filter((x): x is number => typeof x === "number");
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
}

function p95(values: (number | null | undefined)[]): number | null {
  const v = values.filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.floor(v.length * 0.95))]!;
}

/** Viewers that reported stats in the last 30 s count as watching. */
const ACTIVE_VIEWERS = `select v.*, r.slug as room_slug, r.name as room_name
       from viewer_stats v join rooms r on r.id = v.room_id
      where v.last_seen_at > now() - interval '30 seconds'`;

export function adminRoutes(deps: Deps) {
  const { cfg, db, live, relay } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", requireAdmin(deps));

  const roomJson = (r: RoomRow, extra: Record<string, unknown> = {}) => {
    const l = live.get(r.slug);
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      liveSource: r.live_source,
      effectiveSource: l?.effective ?? (r.live_source === "auto" ? "laptop" : r.live_source),
      reason: l?.reason ?? null,
      autoIdleMinutes: r.auto_idle_minutes,
      epoch: r.epoch,
      lastActiveAt: r.last_active_at,
      overlayEnabled: r.overlay_enabled,
      hasDisplayKey: Boolean(r.display_key_hash),
      sources: l?.sources ?? offline,
      viewers: l?.viewers ?? 0,
      ...extra,
    };
  };

  app.get("/overview", async (c) => {
    const rooms = (await db.query<RoomRow>("select * from rooms order by name")).rows;
    const devices = (
      await db.query<{ total: string; online: string }>(
        `select count(*) as total,
                count(*) filter (where last_seen_at > now() - interval '2 minutes') as online
           from devices where revoked_at is null`,
      )
    ).rows[0]!;
    const lives = rooms.map((r) => live.get(r.slug));
    return c.json({
      relayOk: live.relayOk || cfg.DEMO_MEDIA,
      mode: cfg.ROOMCAST_MODE,
      qrRotation: cfg.qrRotation,
      rooms: rooms.length,
      liveRooms: lives.filter((l) => l && (l.sources.laptop.online || l.sources.pc.online)).length,
      viewers: lives.reduce((a, l) => a + (l?.viewers ?? 0), 0),
      devices: Number(devices.total),
      devicesOnline: Number(devices.online),
    });
  });

  app.get("/rooms", async (c) => {
    const rooms = (await db.query<RoomRow>("select * from rooms order by name")).rows;
    return c.json(rooms.map((r) => roomJson(r)));
  });

  const createRoom = z.object({
    name: z.string().trim().min(1).max(80),
    slug: z.string().trim().toLowerCase().regex(SLUG_RE),
  });

  app.post("/rooms", async (c) => {
    const body = createRoom.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid", issues: body.error.issues }, 400);
    const id = randomUUID();
    try {
      await db.query("insert into rooms (id, slug, name, qr_secret) values ($1, $2, $3, $4)", [
        id,
        body.data.slug,
        body.data.name,
        randomBytes(32),
      ]);
    } catch (err) {
      if ((err as { code?: string }).code === "23505") return c.json({ error: "slug_taken" }, 409);
      throw err;
    }
    await audit(db, c.get("admin").email, "room.create", id, body.data);
    await live.refresh();
    return c.json(roomJson((await roomById(db, id))!), 201);
  });

  app.get("/rooms/:id", async (c) => {
    const room = await roomById(db, c.req.param("id"));
    if (!room) return c.json({ error: "not_found" }, 404);
    const devices = (
      await db.query<DeviceRow>(
        "select * from devices where room_id = $1 order by revoked_at nulls first, source, created_at",
        [room.id],
      )
    ).rows;
    const viewers = (
      await db.query<ViewerStatsRow>(`${ACTIVE_VIEWERS} and v.room_id = $1 order by v.first_seen_at desc limit 500`, [
        room.id,
      ])
    ).rows;
    const s = viewers.map((v) => v.stats);
    const stats = {
      reporting: viewers.length,
      latencyAvgMs: avg(s.map((x) => x.latencyMs)),
      latencyP95Ms: p95(s.map((x) => x.latencyMs)),
      rttAvgMs: avg(s.map((x) => x.rttMs)),
      lossAvgPct: avg(s.map((x) => x.lossPct)),
      kbpsAvg: avg(s.map((x) => x.kbps)),
      fpsAvg: avg(s.map((x) => x.fps)),
      reconnects: s.reduce((a, x) => a + (x.reconnects ?? 0), 0),
      layers: s.reduce<Record<string, number>>((acc, x) => {
        if (x.layer) acc[x.layer] = (acc[x.layer] ?? 0) + 1;
        return acc;
      }, {}),
    };
    return c.json(
      roomJson(room, {
        qr: qrUrl(cfg, room),
        devices: devices.map(deviceJson),
        viewerList: viewers.map(viewerJson),
        stats,
      }),
    );
  });

  const patchRoom = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    liveSource: z.enum(["auto", "laptop", "pc"]).optional(),
    autoIdleMinutes: z.number().int().min(0).max(24 * 60).optional(),
    overlayEnabled: z.boolean().optional(),
  });

  app.patch("/rooms/:id", async (c) => {
    const body = patchRoom.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    const b = body.data;
    const room = (
      await db.query<RoomRow>(
        `update rooms set name = coalesce($2, name), live_source = coalesce($3, live_source),
                auto_idle_minutes = coalesce($4, auto_idle_minutes), overlay_enabled = coalesce($5, overlay_enabled)
          where id = $1 returning *`,
        [c.req.param("id"), b.name ?? null, b.liveSource ?? null, b.autoIdleMinutes ?? null, b.overlayEnabled ?? null],
      )
    ).rows[0];
    if (!room) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "room.update", room.id, b);
    await live.refresh(); // phones get the new source right away
    return c.json(roomJson(room));
  });

  app.delete("/rooms/:id", async (c) => {
    const room = await roomById(db, c.req.param("id"));
    if (!room) return c.json({ error: "not_found" }, 404);
    await db.query("delete from rooms where id = $1", [room.id]);
    await removeViewers(relay, room.slug).catch(() => 0);
    await audit(db, c.get("admin").email, "room.delete", null, { slug: room.slug });
    await live.refresh();
    return c.body(null, 204);
  });

  // Rolling-QR mode: new epoch, so every viewer has to scan again; everyone is disconnected now.
  app.post("/rooms/:id/revoke-viewers", async (c) => {
    const room = (
      await db.query<RoomRow>("update rooms set epoch = epoch + 1 where id = $1 returning *", [c.req.param("id")])
    ).rows[0];
    if (!room) return c.json({ error: "not_found" }, 404);
    await db.query("update viewer_sessions set revoked_at = now() where room_id = $1 and revoked_at is null", [room.id]);
    await live.refresh();
    const removed = await removeViewers(relay, room.slug).catch(() => 0);
    await audit(db, c.get("admin").email, "room.revoke_viewers", room.id, { removed });
    return c.json({ ...roomJson(room), removed });
  });

  app.post("/rooms/:id/display-key", async (c) => {
    const key = randomBytes(18).toString("base64url");
    const room = (
      await db.query<RoomRow>("update rooms set display_key_hash = $2 where id = $1 returning *", [
        c.req.param("id"),
        sha256(key),
      ])
    ).rows[0];
    if (!room) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "room.display_key", room.id);
    return c.json({ url: `${cfg.PUBLIC_URL}/display/${room.slug}#${key}` });
  });

  const createDevice = z.object({
    source: z.enum(["laptop", "pc"]),
    name: z.string().trim().min(1).max(80),
  });

  app.post("/rooms/:id/devices", async (c) => {
    const room = await roomById(db, c.req.param("id"));
    if (!room) return c.json({ error: "not_found" }, 404);
    const body = createDevice.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    const token = randomToken("rcd_");
    const id = randomUUID();
    await db.query(
      "insert into devices (id, room_id, source, name, token_hash, token_prefix) values ($1, $2, $3, $4, $5, $6)",
      [id, room.id, body.data.source, body.data.name, sha256(token), token.slice(0, 10)],
    );
    await audit(db, c.get("admin").email, "device.create", room.id, { id, source: body.data.source });
    // The token is shown once; only its hash is stored.
    return c.json({ id, token, serverUrl: cfg.PUBLIC_URL, room: room.slug, source: body.data.source }, 201);
  });

  app.get("/devices", async (c) => {
    const rows = (
      await db.query<DeviceRow & { room_slug: string; room_name: string }>(
        `select d.*, r.slug as room_slug, r.name as room_name from devices d join rooms r on r.id = d.room_id
          order by d.revoked_at nulls first, r.name, d.source, d.created_at`,
      )
    ).rows;
    return c.json(rows.map(deviceJson));
  });

  const patchDevice = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    updateChannel: z.enum(["stable", "beta"]).optional(),
    updateHold: z.boolean().optional(),
    updatePin: z.string().regex(SEMVER).nullable().optional(),
  });

  // Sender auto-update policy: channel, hold (stay on the installed version) or pin (exact version).
  app.patch("/devices/:id", async (c) => {
    const body = patchDevice.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    const b = body.data;
    const d = (
      await db.query<DeviceRow>(
        `update devices set name = coalesce($2, name), update_channel = coalesce($3, update_channel),
                update_hold = coalesce($4, update_hold),
                update_pin = case when $5::boolean then $6 else update_pin end
          where id = $1 returning *`,
        [c.req.param("id"), b.name ?? null, b.updateChannel ?? null, b.updateHold ?? null, b.updatePin !== undefined, b.updatePin ?? null],
      )
    ).rows[0];
    if (!d) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "device.update", d.room_id, { id: d.id, ...b });
    return c.json(deviceJson(d));
  });

  app.delete("/devices/:id", async (c) => {
    const d = (
      await db.query<DeviceRow>("update devices set revoked_at = coalesce(revoked_at, now()) where id = $1 returning *", [
        c.req.param("id"),
      ])
    ).rows[0];
    if (!d) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "device.revoke", d.room_id, { id: d.id });
    return c.body(null, 204);
  });

  app.get("/viewers", async (c) => {
    const roomId = c.req.query("roomId");
    const rows = (
      await db.query<ViewerStatsRow & { room_slug: string; room_name: string }>(
        `${ACTIVE_VIEWERS} ${roomId ? "and v.room_id = $1" : ""} order by v.first_seen_at desc limit 1000`,
        roomId ? [roomId] : [],
      )
    ).rows;
    return c.json(rows.map(viewerJson));
  });

  // Disconnect one viewer (rolling-QR mode: their session is revoked, so they must scan again).
  app.delete("/viewers/:id", async (c) => {
    const v = (
      await db.query<ViewerStatsRow & { slug: string }>(
        `select v.*, r.slug from viewer_stats v join rooms r on r.id = v.room_id where v.id = $1`,
        [c.req.param("id")],
      )
    ).rows[0];
    if (!v) return c.json({ error: "not_found" }, 404);
    if (v.session_id) await db.query("update viewer_sessions set revoked_at = now() where id = $1", [v.session_id]);
    await db.query("delete from viewer_stats where id = $1", [v.id]);
    const removed = await removeViewers(relay, v.slug, v.id).catch(() => 0);
    await audit(db, c.get("admin").email, "viewer.remove", v.room_id, { id: v.id, removed });
    return c.body(null, 204);
  });

  return app;
}
