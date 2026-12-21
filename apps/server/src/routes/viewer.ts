import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  CODE_RE,
  createRoom,
  disconnectViewers,
  freeCode,
  normalizePairingCode,
  pinJustExpired,
  pinOf,
  pinValidFor,
  qrInfo,
  roomByCode,
  roomById,
  roomByPin,
  sessionValid,
} from "../channels.ts";
import { type Deps, PairGuard, RateLimiter, audit, clientIp } from "../context.ts";
import type { MachineRow, RoomRow, SenderStats, ViewerSessionRow } from "../db.ts";
import type { ChannelLive } from "../live.ts";
import { lkRoom, sourceIdentity, viewerIdentity } from "../livekit.ts";
import { randomToken, safeEqual, sha256 } from "../tokens.ts";
import { updateWhen } from "../updates.ts";

const viewerCookie = (code: string) => `rc_v_${code.replace(/-/g, "_")}`;
const COOKIE_MAX_AGE = 400 * 24 * 3600; // browsers cap cookies at 400 days; the server decides validity
const VIEWER_ID_RE = /^[a-z0-9-]{8,40}$/;

const statsSchema = z.object({
  viewerId: z.string().regex(VIEWER_ID_RE),
  latencyMs: z.number().min(0).max(600_000).nullish(),
  rttMs: z.number().min(0).max(60_000).nullish(),
  route: z.enum(["direct", "relay"]).nullish(),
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
  source: z.string().max(40).nullish(),
});

const heartbeatSchema = z
  .object({
    status: z.string().max(200),
    sharing: z.string().max(200).nullable(),
    cpuPct: z.number().min(0).max(1000).nullable(),
    gpuEncodePct: z.number().min(0).max(1000).nullable(),
    encodeMs: z.number().min(0).max(10_000).nullable(),
    fps: z.number().min(0).max(240).nullable(),
    layers: z
      .array(z.object({ rid: z.string().max(4), width: z.number().int(), height: z.number().int(), kbps: z.number() }))
      .max(4),
    encoder: z.string().max(120).nullable(),
    display: z.string().max(60).nullable(),
    droppedFrames: z.number().int().min(0).nullable(),
    screens: z
      .array(
        z.object({
          id: z.string().max(300),
          name: z.string().max(120),
          number: z.number().int().min(0).max(64),
          x: z.number().int(),
          y: z.number().int(),
          width: z.number().int().min(0).max(32768),
          height: z.number().int().min(0).max(32768),
          primary: z.boolean(),
        }),
      )
      .max(16),
    screen: z.string().max(300).nullable(),
    screenFallback: z.boolean(),
    following: z.boolean(),
  })
  .partial();

/** WHIP resources LiveKit hands out (Location /whip/v1/<participant id>), proxied under /api/media. */
const RESOURCE_RE = /^\/whip\/v1\/[A-Za-z0-9_-]{1,64}$/;

export function viewerRoutes(deps: Deps) {
  const { cfg, db, relay, live, signer, ice } = deps;
  const app = new Hono();
  const joinLimiter = new RateLimiter(cfg.JOIN_RATE_LIMIT, 60_000);
  // Code guesses (31^4 ≈ 920,000 codes): 10 wrong ones a minute per address, and per channel 30 wrong ones a minute
  // across all addresses lock its code entry for 60 s (PairGuard). Right codes do not count, so a roomful of phones
  // behind one NAT address can all pair at once.
  const pairGuard = new PairGuard(10, cfg.PAIR_CHANNEL_LIMIT, 60_000);
  // Start page (PIN only): the same lock, keyed on one global key instead of a channel.
  const rootGuard = new PairGuard(10, cfg.PAIR_GLOBAL_LIMIT, 60_000);
  const ROOT = "*";
  const enrollLimiter = new RateLimiter(10, 60_000);

  /**
   * Who may watch a room. Access off: anyone who can reach the server (the venue network is the gate).
   * Pairing: a session cookie from entering the room's code (or scanning its QR), valid until disconnected.
   * (`machine` in the results is the room, for the viewer page's "name" field.)
   */
  async function access(c: Context, code: string) {
    const m = await roomByCode(db, code);
    if (!m) return { error: "not_found" as const };
    if (!cfg.pairing) return { machine: m, session: null };
    const claims = await signer.verifyViewer(getCookie(c, viewerCookie(code)));
    if (!claims || claims.room !== m.id) return { error: "no_session" as const, machine: m };
    const s = (await db.query<ViewerSessionRow>("select * from viewer_sessions where id = $1", [claims.sid])).rows[0];
    if (!sessionValid(m, s, claims.epoch)) return { error: "ended" as const, machine: m };
    return { machine: m, session: s };
  }

  /** A machine of the room says its screen is locked (fresh heartbeat): viewers see "screen locked", not "waiting". */
  async function locked(r: RoomRow): Promise<boolean> {
    const rows = (
      await db.query<{ stats: SenderStats | null; stats_at: Date | null }>(
        "select stats, stats_at from machines where revoked_at is null and coalesce(sharing_room_id, room_id) = $1",
        [r.id],
      )
    ).rows;
    return rows.some((m) => m.stats?.status === "Screen locked" && m.stats_at !== null && Date.now() - new Date(m.stats_at).getTime() < 20_000);
  }
  const state = async (ch: ChannelLive | undefined, r: RoomRow) =>
    ch
      ? { room: ch.room, source: ch.source, identity: ch.source ? sourceIdentity(ch.source) : null, online: ch.online, locked: !ch.online && (await locked(r)) }
      : { room: lkRoom(r.code), source: null, identity: null, online: false, locked: await locked(r) };

  // Links from older QR codes / printed signs.
  app.get("/j/:code", (c) => {
    const code = c.req.param("code");
    return CODE_RE.test(code) ? c.redirect(`/s/${code}`, 302) : c.notFound();
  });

  // Pairing: the viewer page posts the code from its link (/s/<slug>/<code>, or ?c= from older links) or from the
  // fallback code form; a right code sets the cookie.
  app.post("/api/channels/:code/pair", async (c) => {
    c.header("cache-control", "no-store");
    const code = c.req.param("code");
    const ip = clientIp(c, cfg.TRUST_PROXY);
    if (!pairGuard.mayTry(ip, null)) return c.json({ error: "busy" }, 429);
    const m = await roomByCode(db, code);
    if (!m) {
      pairGuard.wrong(ip, null);
      return c.json({ error: "not_found" }, 404);
    }
    if (!pairGuard.mayTry(ip, m.id)) return c.json({ error: "busy" }, 429);
    if (!cfg.pairing) return c.json({ ok: true });
    const body = (await c.req.json().catch(() => ({}))) as { code?: unknown };
    const typed = normalizePairingCode(typeof body.code === "string" ? body.code : "");
    if (!typed || !(await pinValidFor(db, m.id, typed))) {
      pairGuard.wrong(ip, m.id);
      // A code from the minute that just ended: tell them to use the new one on screen.
      if (typed && (await pinJustExpired(db, typed, m.id))) return c.json({ error: "code_changed" }, 401);
      return c.json({ error: "wrong_code" }, 401);
    }
    await startSession(c, m, ip);
    return c.json({ ok: true });
  });

  /** A viewer session for this room: row + signed cookie (path /, named after the room). */
  async function startSession(c: Context, m: RoomRow, ip: string) {
    const id = randomUUID();
    await db.query("insert into viewer_sessions (id, room_id, epoch, ip, user_agent) values ($1, $2, $3, $4, $5)", [
      id,
      m.id,
      m.epoch,
      ip,
      (c.req.header("user-agent") ?? "").slice(0, 300),
    ]);
    setCookie(c, viewerCookie(m.code), await signer.signViewer({ sid: id, room: m.id, epoch: m.epoch }, COOKIE_MAX_AGE), {
      httpOnly: true,
      secure: cfg.secureCookies,
      sameSite: "Lax",
      path: "/",
      maxAge: COOKIE_MAX_AGE,
    });
  }

  // Start page: the PIN alone finds the channel (PINs are unique among active channels) and pairs. Guessing here
  // reaches every channel at once, so on top of the per-address limit there is one global cap across all addresses
  // (PAIR_GLOBAL_LIMIT wrong PINs a minute lock this entry for 60 s; addresses without a wrong PIN still get in).
  app.post("/api/pair", async (c) => {
    c.header("cache-control", "no-store");
    if (!cfg.pairing) return c.json({ error: "not_found" }, 404);
    const ip = clientIp(c, cfg.TRUST_PROXY);
    if (!pairGuard.mayTry(ip, null) || !rootGuard.mayTry(ip, ROOT)) return c.json({ error: "busy" }, 429);
    const body = (await c.req.json().catch(() => ({}))) as { code?: unknown };
    const typed = normalizePairingCode(typeof body.code === "string" ? body.code : "");
    const m = typed ? await roomByPin(db, typed) : undefined;
    if (!typed || !m) {
      pairGuard.wrong(ip, null);
      rootGuard.wrong(ip, ROOT);
      if (typed && (await pinJustExpired(db, typed))) return c.json({ error: "code_changed" }, 401);
      return c.json({ error: "wrong_code" }, 401);
    }
    await startSession(c, m, ip);
    return c.json({ ok: true, channel: { code: m.code, name: m.name } });
  });

  // NTP-style clock sync for diagnostics (viewers and senders).
  app.get("/api/time", (c) => {
    c.header("cache-control", "no-store");
    return c.json({ now: Date.now() });
  });

  // Viewer join: a subscribe-only token for the LiveKit room this channel's picture is in right now.
  app.post("/api/channels/:code/join", async (c) => {
    c.header("cache-control", "no-store");
    const code = c.req.param("code");
    if (!joinLimiter.allow(clientIp(c, cfg.TRUST_PROXY))) return c.json({ error: "busy" }, 429);
    const r = await access(c, code);
    if ("error" in r) {
      return c.json({ error: r.error, machine: r.machine ? { name: r.machine.name, code } : null }, r.error === "not_found" ? 404 : 401);
    }
    const body = (await c.req.json().catch(() => ({}))) as { viewerId?: string };
    const viewerId = r.session?.id ?? (VIEWER_ID_RE.test(body.viewerId ?? "") ? body.viewerId! : randomUUID());
    if (r.session) await db.query("update viewer_sessions set last_seen_at = now() where id = $1", [r.session.id]);
    const st = await state(live.get(code), r.machine);
    const [token, iceCfg] = await Promise.all([
      relay.token({ identity: viewerIdentity(code, viewerId), room: st.room, subscribe: true, hidden: true, ttlSeconds: 24 * 3600 }),
      ice?.get() ?? null,
    ]);
    return c.json({ channel: { name: r.machine.name, code }, viewerId, livekitUrl: cfg.livekitPublicUrl, token, ice: iceCfg, ...st });
  });

  // Server-sent events: what the channel shows now; "ended" when this viewer was disconnected (pairing mode).
  app.get("/api/channels/:code/events", async (c) => {
    const code = c.req.param("code");
    const r = await access(c, code);
    if ("error" in r) return c.json({ error: r.error }, 401);
    c.header("cache-control", "no-store");
    c.header("x-accel-buffering", "no");
    return streamSSE(c, async (stream) => {
      let closed = false;
      const listener = (ch: ChannelLive) =>
        void state(ch, r.machine).then((st) => stream.writeSSE({ event: "state", data: JSON.stringify(st) }));
      live.on(`ch:${code}`, listener);
      stream.onAbort(() => {
        closed = true;
      });
      await stream.writeSSE({ event: "state", data: JSON.stringify(await state(live.get(code), r.machine)) });
      try {
        while (!closed) {
          await stream.sleep(20_000);
          if (closed) break;
          if (r.session) {
            const fresh = await roomByCode(db, code);
            const s = (await db.query<ViewerSessionRow>("select * from viewer_sessions where id = $1", [r.session.id])).rows[0];
            if (!fresh || !sessionValid(fresh, s, r.session.epoch)) {
              await stream.writeSSE({ event: "ended", data: JSON.stringify({ reason: "session_ended" }) });
              break;
            }
          }
          await stream.writeSSE({ event: "ping", data: String(Date.now()) });
        }
      } finally {
        live.off(`ch:${code}`, listener);
      }
    });
  });

  app.post("/api/channels/:code/stats", async (c) => {
    const r = await access(c, c.req.param("code"));
    if ("error" in r) return c.json({ error: r.error }, 401);
    const parsed = statsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid" }, 400);
    const { viewerId, ...stats } = parsed.data;
    await db.query(
      `insert into viewer_stats (id, room_id, session_id, ip, user_agent, stats) values ($1, $2, $3, $4, $5, $6)
       on conflict (id) do update set stats = excluded.stats, last_seen_at = now(), ip = excluded.ip, room_id = excluded.room_id`,
      [r.session?.id ?? viewerId, r.machine.id, r.session?.id ?? null, clientIp(c, cfg.TRUST_PROXY), (c.req.header("user-agent") ?? "").slice(0, 300), JSON.stringify(stats)],
    );
    return c.body(null, 204);
  });

  // WHIP (sender -> LiveKit): into the room the tray shares to (?room=<code>, tray 0.1.9+), else its own room.
  app.post("/api/ingest/whip", async (c) => {
    let m = await machineFromRequest(deps, c);
    if (!m) return c.json({ error: "unauthorized" }, 401);
    const want = c.req.query("room");
    const target = want ? await roomByCode(db, want) : undefined;
    if (want && !target) return c.json({ error: "room_not_found" }, 404);
    m = (
      await db.query<MachineRow>("update machines set sharing_room_id = $2 where id = $1 returning *", [m.id, target?.id ?? null])
    ).rows[0]!;
    const sdp = await c.req.text();
    if (!sdp || sdp.length > 64_000) return c.json({ error: "bad_sdp" }, 400);
    const res = await relay.forward("POST", "/whip/v1", {
      body: sdp,
      headers: { "content-type": "application/sdp", authorization: `Bearer ${await publisherToken(deps, m)}` },
    });
    if (res.ok) {
      // This machine now started sharing most recently: it is shown (src/live.ts), on every replica.
      await db.query("update machines set published_at = now() where id = $1", [m.id]);
      void live.refresh();
    }
    return relayResponse(res);
  });

  // Trickle ICE / teardown of a sender's WHIP session (machine token required).
  app.on(["PATCH", "DELETE"], "/api/media/*", async (c) => {
    const path = c.req.path.slice("/api/media".length);
    if (!RESOURCE_RE.test(path)) return c.json({ error: "bad_resource" }, 400);
    const m = await machineFromRequest(deps, c);
    if (!m) return c.json({ error: "unauthorized" }, 401);
    const headers: Record<string, string> = { authorization: `Bearer ${await publisherToken(deps, m)}` };
    for (const h of ["content-type", "if-match"]) {
      const v = c.req.header(h);
      if (v) headers[h] = v;
    }
    const body = c.req.method === "PATCH" ? await c.req.text() : undefined;
    const res = await relayResponse(await relay.forward(c.req.method, path, { body, headers }));
    if (c.req.method === "DELETE") void live.refresh();
    return res;
  });

  // Entrance display / printed-sign page: full-screen QR, authorised by the room's display key.
  app.get("/api/display/:code/qr", async (c) => {
    c.header("cache-control", "no-store");
    const m = await roomByCode(db, c.req.param("code"));
    const key = c.req.query("k") ?? "";
    if (!m || !m.display_key_hash || sha256(key) !== m.display_key_hash) return c.json({ error: "unauthorized" }, 401);
    return c.json({ channel: { name: m.name, code: m.code }, ...qrInfo(cfg, m, await pinOf(db, m.id)) });
  });

  // Self-registration of a tray app with the shared ENROLL_KEY: creates a machine (no auto-start) and its own room,
  // named after the PC (1 PC = 1 room with no setup); returns the token and the room's code.
  app.post("/api/enroll", async (c) => {
    if (!cfg.ENROLL_KEY) return c.json({ error: "enrollment_disabled" }, 404);
    if (!enrollLimiter.allow(clientIp(c, cfg.TRUST_PROXY))) return c.json({ error: "busy" }, 429);
    const body = z
      .object({ key: z.string(), name: z.string().trim().min(1).max(80) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success || !safeEqual(body.data.key, cfg.ENROLL_KEY)) return c.json({ error: "unauthorized" }, 401);
    const token = randomToken("rcd_");
    const id = randomUUID();
    const code = await freeCode(db);
    const room = await createRoom(db, body.data.name);
    await db.query(
      `insert into machines (id, code, name, room_id, token_hash, token_prefix, last_ip)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [id, code, body.data.name, room.id, sha256(token), token.slice(0, 10), clientIp(c, cfg.TRUST_PROXY)],
    );
    await audit(db, `enroll:${body.data.name}`, "machine.enroll", id, { code, room: room.code });
    await live.refresh();
    return c.json({ token, code: room.code }, 201);
  });

  // Sender heartbeat (every 5 s): reports health (and, tray 0.1.9+, the room it shares to), gets auto-start, the
  // rooms, the link/QR of that room, live state, viewers, update policy.
  app.on(["GET", "POST"], "/api/device/config", async (c) => {
    let m = await machineFromRequest(deps, c);
    if (!m) return c.json({ error: "unauthorized" }, 401);
    if (c.req.method === "POST") {
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const hb = heartbeatSchema.safeParse(raw);
      if (hb.success) await db.query("update machines set stats = $2, stats_at = now() where id = $1", [m.id, JSON.stringify(hb.data)]);
      if (typeof raw.shareRoom === "string" || raw.shareRoom === null) {
        const r = typeof raw.shareRoom === "string" ? await roomByCode(db, raw.shareRoom) : undefined;
        m = (
          await db.query<MachineRow>("update machines set sharing_room_id = $2 where id = $1 returning *", [m.id, r?.id ?? null])
        ).rows[0]!;
      }
    }
    const home = m.room_id ? await roomById(db, m.room_id) : undefined;
    const shareTo = m.sharing_room_id ? await roomById(db, m.sharing_room_id) : undefined;
    const qrRoom = shareTo ?? home;
    const roomRows = (await db.query<{ code: string; name: string }>("select code, name from rooms order by name")).rows;
    // Who is live in each room, so the tray can ask before taking a room over ("Committee Room 7 is showing
    // COM-7-HEDY. Take over?") and auto-start can wait instead of taking it.
    const names = new Map(
      (await db.query<{ code: string; name: string }>("select code, name from machines where revoked_at is null")).rows.map((x) => [
        x.code,
        x.name,
      ]),
    );
    const withLive = (r: { code: string; name: string }) => ({ code: r.code, name: r.name, live: liveIn(live.get(r.code), m.code, names) });
    const rooms = roomRows.map(withLive);
    return c.json({
      // mode: for tray apps up to 0.1.8 (always-on = auto-start); newer ones read autoStart.
      machine: { name: m.name, code: m.code, mode: m.auto_start ? "auto" : "presenter" },
      autoStart: m.auto_start,
      // The machine's own room, the room it shares to now (null = its own) and every room (tray "Share to").
      room: home ? withLive(home) : null,
      shareRoom: shareTo && shareTo.id !== home?.id ? withLive(shareTo) : null,
      rooms,
      // Tray apps up to 0.1.8 show this as "also takes over"; rooms replace takeover.
      publishInto: null,
      overlay: m.overlay_enabled,
      isLive: live.isShown(m.code),
      // Still publishing into the room, but another device started later and is on screen: the tray stops sharing and
      // says "Taken over by …" (auto-start waits until the room is free again).
      displacedBy: displacedBy(qrRoom ? live.get(qrRoom.code) : undefined, m.code, names),
      viewers: live.watching(m.code),
      // The QR (and pairing code) of the room people watch this machine in.
      qr: qrRoom ? qrInfo(cfg, qrRoom, await pinOf(db, qrRoom.id)) : null,
      now: Date.now(),
      // Screen picked in the admin (stable id from the sender's screen list); null = the sender's config.
      screen: m.screen_id,
      update: {
        channel: m.update_channel,
        hold: m.update_hold,
        pin: m.update_pin,
        ...updateWhen({ idleMinutes: cfg.UPDATE_IDLE_MINUTES, window: cfg.UPDATE_WINDOW }, m),
      },
    });
  });

  /** The room a machine's tray actions act on: the room it shares to, else its own. */
  async function deviceRoom(m: MachineRow): Promise<RoomRow | undefined> {
    const id = m.sharing_room_id ?? m.room_id;
    return id ? roomById(db, id) : undefined;
  }

  // Tray apps up to 0.1.8 call this when a presenter starts sharing. Nothing to do: the code rolls every minute.
  app.post("/api/device/session", async (c) => {
    const m = await machineFromRequest(deps, c);
    if (!m) return c.json({ error: "unauthorized" }, 401);
    return c.json({ changed: false });
  });

  // Tray app settings the admin also shows: "Start sharing automatically when Windows starts".
  app.post("/api/device/settings", async (c) => {
    const m = await machineFromRequest(deps, c);
    if (!m) return c.json({ error: "unauthorized" }, 401);
    const body = z.object({ autoStart: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    await db.query("update machines set auto_start = $2 where id = $1", [m.id, body.data.autoStart]);
    await audit(db, `device:${m.name}`, "machine.update", m.id, body.data);
    return c.json({ ok: true });
  });

  // Tray app: "Disconnect everyone" / "New link (disconnects everyone)" for the room its QR shows.
  app.post("/api/device/disconnect", async (c) => {
    const m = await machineFromRequest(deps, c);
    if (!m) return c.json({ error: "unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { newCode?: unknown };
    const room = await deviceRoom(m);
    if (!room) return c.json({ error: "not_found" }, 404);
    const r = await disconnectViewers(deps, room.id, body.newCode === true && cfg.pairing);
    if (!r) return c.json({ error: "not_found" }, 404);
    await audit(db, `device:${m.name}`, "channel.disconnect_viewers", m.id, { room: room.code, removed: r.removed, newCode: body.newCode === true });
    return c.json({ removed: r.removed, qr: qrInfo(cfg, r.room, await pinOf(db, r.room.id)) });
  });

  return app;
}

/** Publish token for the LiveKit room of the room the machine shares to (else its own room). */
async function publisherToken(deps: Deps, m: MachineRow) {
  const id = m.sharing_room_id ?? m.room_id;
  const room = id ? (await deps.db.query<{ code: string }>("select code from rooms where id = $1", [id])).rows[0] : undefined;
  return deps.relay.token({ identity: sourceIdentity(m.code), name: m.name, room: lkRoom(room?.code ?? m.code), publish: true, ttlSeconds: 24 * 3600 });
}

async function machineFromRequest(deps: Deps, c: Context): Promise<MachineRow | undefined> {
  const m = /^Bearer\s+(rcd_[A-Za-z0-9_-]{20,})$/.exec(c.req.header("authorization") ?? "");
  if (!m) return undefined;
  return (
    await deps.db.query<MachineRow>(
      `update machines set last_seen_at = now(), last_ip = $2, version = coalesce($3, version)
        where token_hash = $1 and revoked_at is null returning *`,
      [sha256(m[1]!), clientIp(c, deps.cfg.TRUST_PROXY), senderVersion(c)],
    )
  ).rows[0];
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
  if (loc) headers.set("location", `/api/media${loc.startsWith("http") ? new URL(loc).pathname : loc}`);
  headers.set("cache-control", "no-store");
  const body = res.status === 204 ? null : await res.arrayBuffer();
  return new Response(body, { status: res.status, headers });
}

/**
 * The device live in a room right now (the one on screen), for a tray's takeover question: its name, and whether it is
 * the asking machine itself (no question then). Null when nothing is live.
 */
export function liveIn(
  ch: Pick<ChannelLive, "online" | "source"> | undefined,
  self: string,
  names: Map<string, string>,
): { machine: string; code: string; self: boolean } | null {
  if (!ch?.online || !ch.source) return null;
  return { machine: names.get(ch.source) ?? ch.source, code: ch.source, self: ch.source === self };
}

/** The device that took the room over while this machine is still publishing into it, or null. */
export function displacedBy(
  ch: Pick<ChannelLive, "online" | "source" | "sharing"> | undefined,
  self: string,
  names: Map<string, string>,
): { machine: string; code: string } | null {
  if (!ch?.online || !ch.source || ch.source === self || !ch.sharing.includes(self)) return null;
  return { machine: names.get(ch.source) ?? ch.source, code: ch.source };
}
