import { randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import {
  CODE_RE,
  type Pins,
  createRoom,
  disconnectViewers,
  freeCode,
  pinOf,
  pinsNow,
  qrInfo,
  removeViewers,
  roomById,
  rotatePairingCode,
} from "../channels.ts";
import { type AppEnv, type Deps, audit } from "../context.ts";
import type { MachineRow, RoomRow, ViewerStatsRow } from "../db.ts";
import { lkRoom, sourceIdentity } from "../livekit.ts";
import { randomToken, sha256 } from "../tokens.ts";
import { WINDOW_RE, updateWhen } from "../updates.ts";
import { requireAdmin } from "./auth.ts";

const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

function avg(values: (number | null | undefined)[]): number | null {
  const v = values.filter((x): x is number => typeof x === "number");
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
}

function p95(values: (number | null | undefined)[]): number | null {
  const v = values.filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.floor(v.length * 0.95))]! : null;
}

/** Viewers that reported stats in the last 30 s count as watching. */
const ACTIVE_VIEWERS = `select v.*, r.code as channel_code, r.name as channel_name
       from viewer_stats v join rooms r on r.id = v.room_id
      where v.last_seen_at > now() - interval '30 seconds'`;

function viewerJson(v: ViewerStatsRow & { channel_code?: string; channel_name?: string }) {
  return {
    id: v.id,
    roomId: v.room_id,
    channelCode: v.channel_code,
    channelName: v.channel_name,
    sessionId: v.session_id,
    ip: v.ip,
    userAgent: v.user_agent,
    firstSeenAt: v.first_seen_at,
    lastSeenAt: v.last_seen_at,
    stats: v.stats,
  };
}

function viewerSummary(viewers: ViewerStatsRow[]) {
  const s = viewers.map((v) => v.stats);
  return {
    reporting: viewers.length,
    latencyAvgMs: avg(s.map((x) => x.latencyMs)),
    latencyP95Ms: p95(s.map((x) => x.latencyMs)),
    rttAvgMs: avg(s.map((x) => x.rttMs)),
    lossAvgPct: avg(s.map((x) => x.lossPct)),
    kbpsAvg: avg(s.map((x) => x.kbps)),
    reconnects: s.reduce((a, x) => a + (x.reconnects ?? 0), 0),
    layers: s.reduce<Record<string, number>>((acc, x) => {
      if (x.layer) acc[x.layer] = (acc[x.layer] ?? 0) + 1;
      return acc;
    }, {}),
  };
}

type MachineWithRoom = MachineRow & {
  room_code?: string | null;
  room_name?: string | null;
  sharing_room_code?: string | null;
  sharing_room_name?: string | null;
};

export function adminRoutes(deps: Deps) {
  const { cfg, db, live, relay } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", requireAdmin(deps));

  const updateDefaults = { idleMinutes: cfg.UPDATE_IDLE_MINUTES, window: cfg.UPDATE_WINDOW };

  const machineJson = (m: MachineWithRoom) => {
    const roomCode = m.room_code ?? null;
    const ch = roomCode ? live.get(roomCode) : undefined;
    return {
      id: m.id,
      code: m.code,
      name: m.name,
      autoStart: m.auto_start,
      roomId: m.room_id,
      roomCode,
      roomName: m.room_name ?? null,
      // the room it shares into right now when that is not its own (tray "Share to")
      sharingRoomCode: m.sharing_room_id && m.sharing_room_id !== m.room_id ? (m.sharing_room_code ?? null) : null,
      sharingRoomName: m.sharing_room_id && m.sharing_room_id !== m.room_id ? (m.sharing_room_name ?? null) : null,
      tokenPrefix: m.token_prefix,
      createdAt: m.created_at,
      lastSeenAt: m.last_seen_at,
      lastIp: m.last_ip,
      revokedAt: m.revoked_at,
      overlayEnabled: m.overlay_enabled,
      version: m.version,
      updateChannel: m.update_channel,
      updateHold: m.update_hold,
      updatePin: m.update_pin,
      // null = server default; effective = what the sender gets (null fields: that rule is off)
      updateIdleMinutes: m.update_idle_minutes,
      updateWindow: m.update_window,
      screenId: m.screen_id,
      updateWhen: updateWhen(updateDefaults, m),
      updateDefaults,
      stats: m.stats,
      statsAt: m.stats_at,
      link: roomCode ? `${cfg.PUBLIC_URL}/s/${roomCode}` : null,
      // live: is it on screen in some room; channel: what its own room shows
      live: live.isShown(m.code),
      watching: live.watching(m.code),
      channel: { source: ch?.source ?? null, online: ch?.online ?? false, viewers: ch?.viewers ?? 0, layers: ch?.layers ?? 0 },
    };
  };

  const MACHINES = `select m.*, r.code as room_code, r.name as room_name, s.code as sharing_room_code, s.name as sharing_room_name
                      from machines m left join rooms r on r.id = m.room_id left join rooms s on s.id = m.sharing_room_id`;

  const roomJson = (r: RoomRow, members: { id: string; name: string; code: string; sharing: boolean }[], pins: Pins) => {
    const ch = live.get(r.code);
    const shown = members.find((m) => m.code === ch?.source);
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      createdAt: r.created_at,
      hasDisplayKey: Boolean(r.display_key_hash),
      link: `${cfg.PUBLIC_URL}/s/${r.code}`,
      qr: qrInfo(cfg, r, pins),
      online: ch?.online ?? false,
      viewers: ch?.viewers ?? 0,
      // machine on screen (a member, or a visiting machine sharing into this room)
      source: ch?.source ?? null,
      sourceName: shown?.name ?? (ch?.source ? ch.source : null),
      members: members.map((m) => ({ id: m.id, name: m.name, live: live.isShown(m.code) && ch?.source === m.code })),
    };
  };

  async function roomsWithMembers(where = "", params: unknown[] = []) {
    const rooms = (await db.query<RoomRow>(`select * from rooms ${where} order by name`, params)).rows;
    const members = (
      await db.query<{ id: string; name: string; code: string; room_id: string; sharing_room_id: string | null }>(
        "select id, name, code, room_id, sharing_room_id from machines where revoked_at is null order by name",
      )
    ).rows;
    const pins = await pinsNow(db);
    return rooms.map((r) =>
      roomJson(
        r,
        members
          .filter((m) => m.room_id === r.id || m.sharing_room_id === r.id)
          .map((m) => ({ id: m.id, name: m.name, code: m.code, sharing: m.sharing_room_id === r.id })),
        pins,
      ),
    );
  }

  app.get("/overview", async (c) => {
    const ms = (await db.query<MachineRow>("select * from machines where revoked_at is null")).rows;
    const rooms = (await db.query<{ code: string }>("select code from rooms")).rows;
    const online = ms.filter((m) => m.last_seen_at && Date.now() - m.last_seen_at.getTime() < 120_000).length;
    return c.json({
      relayOk: live.relayOk || cfg.DEMO_MEDIA,
      mode: cfg.ROOMCAST_MODE,
      accessMode: cfg.ACCESS_MODE,
      enrollment: Boolean(cfg.ENROLL_KEY),
      // Pasted into the tray app's first-run setup: server address + enrolment key (in the fragment, never sent to
      // a server when opened in a browser).
      enrollLink: cfg.ENROLL_KEY ? `${cfg.PUBLIC_URL}/enroll#k=${encodeURIComponent(cfg.ENROLL_KEY)}` : null,
      machines: ms.length,
      machinesOnline: online,
      rooms: rooms.length,
      liveShares: rooms.filter((r) => live.get(r.code)?.online).length,
      viewers: rooms.reduce((a, r) => a + (live.get(r.code)?.viewers ?? 0), 0),
    });
  });

  // ---- rooms ----------------------------------------------------------------------------------------------------

  app.get("/rooms", async (c) => c.json(await roomsWithMembers()));

  const createRoomBody = z.object({
    name: z.string().trim().min(1).max(80),
    code: z.string().trim().toLowerCase().regex(CODE_RE).optional(),
  });

  app.post("/rooms", async (c) => {
    const body = createRoomBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    try {
      const r = await createRoom(db, body.data.name, body.data.code);
      await audit(db, c.get("admin").email, "room.create", null, { code: r.code });
      await live.refresh();
      return c.json((await roomsWithMembers("where id = $1", [r.id]))[0], 201);
    } catch (err) {
      if ((err as { code?: string }).code === "23505") return c.json({ error: "code_taken" }, 409);
      throw err;
    }
  });

  app.get("/rooms/:id", async (c) => {
    const r = (await roomsWithMembers("where id = $1", [c.req.param("id")]))[0];
    if (!r) return c.json({ error: "not_found" }, 404);
    const viewers = (
      await db.query<ViewerStatsRow>(`${ACTIVE_VIEWERS} and v.room_id = $1 order by v.first_seen_at desc limit 500`, [r.id])
    ).rows;
    return c.json({ ...r, viewerList: viewers.map(viewerJson), viewerStats: viewerSummary(viewers) });
  });

  const patchRoomBody = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    code: z.string().trim().toLowerCase().regex(CODE_RE).optional(),
  });

  app.patch("/rooms/:id", async (c) => {
    const body = patchRoomBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    const before = await roomById(db, c.req.param("id"));
    if (!before) return c.json({ error: "not_found" }, 404);
    try {
      const r = (
        await db.query<RoomRow>("update rooms set name = coalesce($2, name), code = coalesce($3, code) where id = $1 returning *", [
          before.id,
          body.data.name ?? null,
          body.data.code ?? null,
        ])
      ).rows[0]!;
      await audit(db, c.get("admin").email, "room.update", null, { id: r.id, ...body.data });
      if (r.code !== before.code) {
        // A new link moves the LiveKit room: disconnect the machines sharing into it so they re-publish under the new name.
        const ch = live.get(before.code);
        for (const code of ch?.sharing ?? []) await relay.removeParticipant(lkRoom(before.code), sourceIdentity(code)).catch(() => undefined);
      }
      await live.refresh();
      return c.json((await roomsWithMembers("where id = $1", [r.id]))[0]);
    } catch (err) {
      if ((err as { code?: string }).code === "23505") return c.json({ error: "code_taken" }, 409);
      throw err;
    }
  });

  // Only an empty room can be deleted (machines must be moved to another room first).
  app.delete("/rooms/:id", async (c) => {
    const id = c.req.param("id");
    const n = (await db.query("select 1 from machines where room_id = $1 and revoked_at is null", [id])).rowCount;
    if (n) return c.json({ error: "room_has_machines" }, 409);
    await db.query("update machines set room_id = null where room_id = $1", [id]);
    const r = (await db.query<RoomRow>("delete from rooms where id = $1 returning *", [id])).rows[0];
    if (!r) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "room.delete", null, { code: r.code });
    await live.refresh();
    return c.body(null, 204);
  });

  app.post("/rooms/:id/display-key", async (c) => {
    const key = randomBytes(18).toString("base64url");
    const r = (await db.query<RoomRow>("update rooms set display_key_hash = $2 where id = $1 returning *", [c.req.param("id"), sha256(key)])).rows[0];
    if (!r) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "room.display_key", null, { code: r.code });
    return c.json({ url: `${cfg.PUBLIC_URL}/display/${r.code}#${key}` });
  });

  // Disconnect every viewer of the room now (new epoch: they need the link again), optionally with a new link.
  app.post("/rooms/:id/disconnect-viewers", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { newCode?: unknown };
    const newCode = body.newCode === true && cfg.pairing;
    const r = await disconnectViewers(deps, c.req.param("id"), newCode);
    if (!r) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "channel.disconnect_viewers", null, { room: r.room.code, removed: r.removed, newCode });
    return c.json({ removed: r.removed });
  });

  // New pairing secret: every code handed out so far stops working; viewers who are in keep watching.
  app.post("/rooms/:id/new-code", async (c) => {
    const r = await rotatePairingCode(db, c.req.param("id"));
    if (!r) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "channel.new_code", null, { room: r.code });
    return c.json({ qr: qrInfo(cfg, r, await pinOf(db, r.id)) });
  });

  // ---- machines -------------------------------------------------------------------------------------------------

  app.get("/machines", async (c) => {
    const rows = (await db.query<MachineWithRoom>(`${MACHINES} order by m.revoked_at nulls first, m.name`)).rows;
    return c.json(rows.map(machineJson));
  });

  const createMachine = z.object({
    name: z.string().trim().min(1).max(80),
    autoStart: z.boolean().default(false),
    // existing room, or a new room named after the machine (optionally with this link code)
    roomId: z.uuid().optional(),
    code: z.string().trim().toLowerCase().regex(CODE_RE).optional(),
  });

  app.post("/machines", async (c) => {
    const body = createMachine.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    const token = randomToken("rcd_");
    const id = randomUUID();
    let room: RoomRow | undefined;
    try {
      room = body.data.roomId ? await roomById(db, body.data.roomId) : await createRoom(db, body.data.name, body.data.code);
      if (!room) return c.json({ error: "room_not_found" }, 404);
      await db.query(
        `insert into machines (id, code, name, auto_start, room_id, token_hash, token_prefix)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [id, await freeCode(db), body.data.name, body.data.autoStart, room.id, sha256(token), token.slice(0, 10)],
      );
    } catch (err) {
      if ((err as { code?: string }).code === "23505") return c.json({ error: "code_taken" }, 409);
      throw err;
    }
    await audit(db, c.get("admin").email, "machine.create", id, { room: room.code, autoStart: body.data.autoStart });
    await live.refresh();
    // The token is shown once; only its hash is stored.
    return c.json({ id, code: room.code, token, serverUrl: cfg.PUBLIC_URL }, 201);
  });

  app.get("/machines/:id", async (c) => {
    const m = (await db.query<MachineWithRoom>(`${MACHINES} where m.id = $1`, [c.req.param("id")])).rows[0];
    if (!m) return c.json({ error: "not_found" }, 404);
    const room = m.room_id ? await roomById(db, m.room_id) : undefined;
    const viewers = room
      ? (await db.query<ViewerStatsRow>(`${ACTIVE_VIEWERS} and v.room_id = $1 order by v.first_seen_at desc limit 500`, [room.id])).rows
      : [];
    return c.json({
      ...machineJson(m),
      qr: room ? qrInfo(cfg, room, await pinOf(db, room.id)) : null,
      viewerList: viewers.map(viewerJson),
      viewerStats: viewerSummary(viewers),
    });
  });

  const patchMachine = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    autoStart: z.boolean().optional(),
    roomId: z.uuid().optional(),
    overlayEnabled: z.boolean().optional(),
    updateChannel: z.enum(["stable", "beta"]).optional(),
    updateHold: z.boolean().optional(),
    updatePin: z.string().regex(SEMVER).nullable().optional(),
    // null = back to the server default; 0 / "off" = that rule off
    updateIdleMinutes: z.number().int().min(0).max(1440).nullable().optional(),
    updateWindow: z.union([z.literal("off"), z.string().regex(WINDOW_RE)]).nullable().optional(),
    // Pinned screen (stable id from the sender's reported screens): shared on auto-start and on Start; null = the
    // tray's choice / the config's display, following a slideshow
    screenId: z.string().min(1).max(300).nullable().optional(),
  });

  app.patch("/machines/:id", async (c) => {
    const body = patchMachine.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    const b = body.data;
    const id = c.req.param("id");
    const prev = (await db.query<MachineWithRoom>(`${MACHINES} where m.id = $1`, [id])).rows[0];
    if (!prev) return c.json({ error: "not_found" }, 404);
    if (b.roomId && !(await roomById(db, b.roomId))) return c.json({ error: "room_not_found" }, 404);
    const m = (
      await db.query<MachineRow>(
        `update machines set name = coalesce($2, name), auto_start = coalesce($3, auto_start),
                room_id = coalesce($4, room_id),
                overlay_enabled = coalesce($5, overlay_enabled), update_channel = coalesce($6, update_channel),
                update_hold = coalesce($7, update_hold),
                update_pin = case when $8::boolean then $9 else update_pin end,
                update_idle_minutes = case when $10::boolean then $11::integer else update_idle_minutes end,
                update_window = case when $12::boolean then $13 else update_window end,
                screen_id = case when $14::boolean then $15 else screen_id end
          where id = $1 returning *`,
        [
          id,
          b.name ?? null,
          b.autoStart ?? null,
          b.roomId ?? null,
          b.overlayEnabled ?? null,
          b.updateChannel ?? null,
          b.updateHold ?? null,
          b.updatePin !== undefined,
          b.updatePin ?? null,
          b.updateIdleMinutes !== undefined,
          b.updateIdleMinutes ?? null,
          b.updateWindow !== undefined,
          b.updateWindow ?? null,
          b.screenId !== undefined,
          b.screenId ?? null,
        ],
      )
    ).rows[0]!;
    await audit(db, c.get("admin").email, "machine.update", m.id, b);
    // Moved to another room while sharing in its own: disconnect it so it re-publishes into the new room.
    if (b.roomId && b.roomId !== prev.room_id && !prev.sharing_room_id && prev.room_code) {
      await relay.removeParticipant(lkRoom(prev.room_code), sourceIdentity(m.code)).catch(() => undefined);
    }
    await live.refresh();
    return c.json(machineJson((await db.query<MachineWithRoom>(`${MACHINES} where m.id = $1`, [id])).rows[0]!));
  });

  app.delete("/machines/:id", async (c) => {
    const m = (
      await db.query<MachineRow>("update machines set revoked_at = coalesce(revoked_at, now()) where id = $1 returning *", [
        c.req.param("id"),
      ])
    ).rows[0];
    if (!m) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "machine.revoke", m.id);
    await live.refresh();
    return c.body(null, 204);
  });

  // ---- viewers --------------------------------------------------------------------------------------------------

  app.get("/viewers", async (c) => {
    const rows = (await db.query<ViewerStatsRow>(`${ACTIVE_VIEWERS} order by v.first_seen_at desc limit 1000`)).rows;
    return c.json(rows.map(viewerJson));
  });

  app.delete("/viewers/:id", async (c) => {
    const v = (
      await db.query<ViewerStatsRow & { code: string }>(
        "select v.*, r.code from viewer_stats v join rooms r on r.id = v.room_id where v.id = $1",
        [c.req.param("id")],
      )
    ).rows[0];
    if (!v) return c.json({ error: "not_found" }, 404);
    if (v.session_id) await db.query("update viewer_sessions set revoked_at = now() where id = $1", [v.session_id]);
    await db.query("delete from viewer_stats where id = $1", [v.id]);
    const ch = live.get(v.code);
    const removed = ch ? await removeViewers(relay, ch.room, v.code, v.id).catch(() => 0) : 0;
    await audit(db, c.get("admin").email, "viewer.remove", null, { room: v.code, id: v.id, removed });
    return c.body(null, 204);
  });

  return app;
}
