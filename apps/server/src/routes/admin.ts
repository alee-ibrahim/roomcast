import { randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { type AppEnv, type Deps, SLUG_RE, audit } from "../context.ts";
import type { DeviceRow, RoomRow, Source, ViewerSessionRow } from "../db.ts";
import type { RoomLive } from "../live.ts";
import { kickReaders, qrUrl, roomById } from "../rooms.ts";
import { randomToken, sha256 } from "../tokens.ts";
import { requireAdmin } from "./auth.ts";

const offline: RoomLive["sources"] = { laptop: { online: false, viewers: 0 }, pc: { online: false, viewers: 0 } };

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
  };
}

function sessionJson(s: ViewerSessionRow & { room_slug?: string; room_name?: string }) {
  return {
    id: s.id,
    roomId: s.room_id,
    roomSlug: s.room_slug,
    roomName: s.room_name,
    createdAt: s.created_at,
    expiresAt: s.expires_at,
    lastSeenAt: s.last_seen_at,
    ip: s.ip,
    userAgent: s.user_agent,
    stats: s.stats,
    statsAt: s.stats_at,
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
      effectiveSource: l?.effective ?? r.live_source,
      failover: r.failover,
      open: r.is_open,
      epoch: r.epoch,
      sessionStartedAt: r.session_started_at,
      overlayEnabled: r.overlay_enabled,
      hasDisplayKey: Boolean(r.display_key_hash),
      sources: l?.sources ?? offline,
      viewers: l?.viewers ?? 0,
      ...extra,
    };
  };

  const activeSessionsSql = `select s.*, r.slug as room_slug, r.name as room_name
       from viewer_sessions s join rooms r on r.id = s.room_id
      where s.revoked_at is null and s.expires_at > now() and s.epoch = r.epoch and r.is_open`;

  app.get("/overview", async (c) => {
    const rooms = (await db.query<RoomRow>("select * from rooms order by name")).rows;
    const devices = (
      await db.query<{ total: string; online: string }>(
        `select count(*) as total,
                count(*) filter (where last_seen_at > now() - interval '2 minutes') as online
           from devices where revoked_at is null`,
      )
    ).rows[0]!;
    const sessions = (await db.query<{ n: string }>(`select count(*) as n from (${activeSessionsSql}) x`)).rows[0]!;
    const lives = rooms.map((r) => live.get(r.slug));
    return c.json({
      relayOk: live.relayOk || cfg.DEMO_MEDIA,
      mode: cfg.ROOMCAST_MODE,
      qrRotation: cfg.qrRotation,
      rooms: rooms.length,
      liveRooms: lives.filter((l) => l && (l.sources.laptop.online || l.sources.pc.online)).length,
      viewers: lives.reduce((a, l) => a + (l?.viewers ?? 0), 0),
      sessions: Number(sessions.n),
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
      await db.query<DeviceRow>("select * from devices where room_id = $1 order by revoked_at nulls first, source, created_at", [room.id])
    ).rows;
    const sessions = (
      await db.query<ViewerSessionRow>(`${activeSessionsSql} and s.room_id = $1 order by s.created_at desc limit 500`, [room.id])
    ).rows;
    const fresh = sessions.filter((s) => s.stats && s.stats_at && s.stats_at.getTime() > Date.now() - 30_000);
    const stats = {
      reporting: fresh.length,
      latencyAvgMs: avg(fresh.map((s) => s.stats?.latencyMs)),
      latencyP95Ms: p95(fresh.map((s) => s.stats?.latencyMs)),
      rttAvgMs: avg(fresh.map((s) => s.stats?.rttMs)),
      lossAvgPct: avg(fresh.map((s) => s.stats?.lossPct)),
      kbpsAvg: avg(fresh.map((s) => s.stats?.kbps)),
      fpsAvg: avg(fresh.map((s) => s.stats?.fps)),
      reconnects: fresh.reduce((a, s) => a + (s.stats?.reconnects ?? 0), 0),
    };
    return c.json(
      roomJson(room, {
        qr: qrUrl(cfg, room),
        devices: devices.map(deviceJson),
        sessions: sessions.map(sessionJson),
        stats,
      }),
    );
  });

  const patchRoom = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    liveSource: z.enum(["laptop", "pc"]).optional(),
    failover: z.boolean().optional(),
    overlayEnabled: z.boolean().optional(),
  });

  app.patch("/rooms/:id", async (c) => {
    const body = patchRoom.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    const b = body.data;
    const room = (
      await db.query<RoomRow>(
        `update rooms set name = coalesce($2, name), live_source = coalesce($3, live_source),
                failover = coalesce($4, failover), overlay_enabled = coalesce($5, overlay_enabled)
          where id = $1 returning *`,
        [c.req.param("id"), b.name ?? null, b.liveSource ?? null, b.failover ?? null, b.overlayEnabled ?? null],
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
    await kickReaders(relay, room.slug).catch(() => 0);
    await audit(db, c.get("admin").email, "room.delete", null, { slug: room.slug });
    await live.refresh();
    return c.body(null, 204);
  });

  // End the room session: new epoch (old cookies and QR codes stop working), close, kick every viewer.
  app.post("/rooms/:id/end-session", async (c) => {
    const room = (
      await db.query<RoomRow>(
        "update rooms set epoch = epoch + 1, is_open = false where id = $1 returning *",
        [c.req.param("id")],
      )
    ).rows[0];
    if (!room) return c.json({ error: "not_found" }, 404);
    await db.query("update viewer_sessions set revoked_at = now() where room_id = $1 and revoked_at is null", [room.id]);
    await live.refresh();
    const kicked = await kickReaders(relay, room.slug).catch(() => 0);
    await audit(db, c.get("admin").email, "room.end_session", room.id, { kicked });
    return c.json({ ...roomJson(room), kicked });
  });

  app.post("/rooms/:id/start-session", async (c) => {
    const room = (
      await db.query<RoomRow>(
        "update rooms set is_open = true, session_started_at = now() where id = $1 returning *",
        [c.req.param("id")],
      )
    ).rows[0];
    if (!room) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "room.start_session", room.id);
    await live.refresh();
    return c.json(roomJson(room));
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
      [id, room.id, body.data.source as Source, body.data.name, sha256(token), token.slice(0, 10)],
    );
    await audit(db, c.get("admin").email, "device.create", room.id, { id, source: body.data.source });
    // The token is shown once; only its hash is stored.
    return c.json(
      {
        id,
        token,
        serverUrl: cfg.PUBLIC_URL,
        room: room.slug,
        source: body.data.source,
      },
      201,
    );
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
    updatePin: z
      .string()
      .regex(/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/)
      .nullable()
      .optional(),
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

  app.get("/sessions", async (c) => {
    const roomId = c.req.query("roomId");
    const rows = (
      await db.query<ViewerSessionRow & { room_slug: string; room_name: string }>(
        `${activeSessionsSql} ${roomId ? "and s.room_id = $1" : ""} order by s.created_at desc limit 1000`,
        roomId ? [roomId] : [],
      )
    ).rows;
    return c.json(rows.map(sessionJson));
  });

  app.delete("/sessions/:id", async (c) => {
    const s = (
      await db.query<ViewerSessionRow & { slug: string }>(
        `update viewer_sessions v set revoked_at = coalesce(v.revoked_at, now()) from rooms r
          where v.id = $1 and r.id = v.room_id returning v.*, r.slug`,
        [c.req.param("id")],
      )
    ).rows[0];
    if (!s) return c.json({ error: "not_found" }, 404);
    const kicked = await kickReaders(relay, s.slug, s.id).catch(() => 0);
    await audit(db, c.get("admin").email, "session.revoke", s.room_id, { id: s.id, kicked });
    return c.body(null, 204);
  });

  return app;
}
