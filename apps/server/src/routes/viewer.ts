import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { CODE_RE, freeCode, machineByCode, newQrSecret, qrUrl, sessionValid } from "../channels.ts";
import { type Deps, RateLimiter, audit, clientIp } from "../context.ts";
import type { MachineRow, ViewerSessionRow } from "../db.ts";
import type { ChannelLive } from "../live.ts";
import { lkRoom, sourceIdentity, viewerIdentity } from "../livekit.ts";
import { randomToken, safeEqual, sha256, verifyQrToken } from "../tokens.ts";
import { updateWhen } from "../updates.ts";

const viewerCookie = (code: string) => `rc_v_${code.replace(/-/g, "_")}`;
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
  })
  .partial();

/** WHIP resources LiveKit hands out (Location /whip/v1/<participant id>), proxied under /api/media. */
const RESOURCE_RE = /^\/whip\/v1\/[A-Za-z0-9_-]{1,64}$/;

export function viewerRoutes(deps: Deps) {
  const { cfg, db, relay, live, signer } = deps;
  const app = new Hono();
  const joinLimiter = new RateLimiter(60, 60_000);
  const enrollLimiter = new RateLimiter(10, 60_000);

  /**
   * Who may watch a channel. Local mode: anyone who can reach the server (the venue network is the gate).
   * Cloud mode (rolling QR): a session cookie from a QR scan, valid while the channel is in use.
   */
  async function access(c: Context, code: string) {
    const m = await machineByCode(db, code);
    if (!m) return { error: "not_found" as const };
    if (!cfg.qrRotation) return { machine: m, session: null };
    const claims = await signer.verifyViewer(getCookie(c, viewerCookie(code)));
    if (!claims || claims.room !== m.id) return { error: "no_session" as const, machine: m };
    const s = (await db.query<ViewerSessionRow>("select * from viewer_sessions where id = $1", [claims.sid])).rows[0];
    if (!sessionValid(cfg, m, s, claims.epoch)) return { error: "ended" as const, machine: m };
    return { machine: m, session: s };
  }

  const state = (ch: ChannelLive | undefined, m: MachineRow) =>
    ch
      ? { room: ch.room, source: ch.source, identity: ch.source ? sourceIdentity(ch.source) : null, online: ch.online }
      : { room: lkRoom(m.code), source: null, identity: null, online: false };

  // QR target. Rolling mode: checks the time-window token, creates a session, sets the cookie. Then the viewer.
  app.get("/j/:code", async (c) => {
    const code = c.req.param("code");
    if (!CODE_RE.test(code)) return c.notFound();
    if (!cfg.qrRotation) return c.redirect(`/s/${code}`, 302);
    const ip = clientIp(c, cfg.TRUST_PROXY);
    if (!joinLimiter.allow(ip)) return c.redirect(`/s/${code}?e=busy`, 302);
    const existing = await access(c, code);
    if ("session" in existing && existing.session) return c.redirect(`/s/${code}`, 302);
    const m = await machineByCode(db, code);
    if (!m) return c.redirect(`/s/${code}?e=unknown`, 302);
    if (!verifyQrToken(c.req.query("t") ?? "", m.qr_secret, m.code, m.epoch, Date.now(), cfg.QR_WINDOW_SECONDS)) {
      return c.redirect(`/s/${code}?e=expired`, 302);
    }
    const id = randomUUID();
    await db.query("insert into viewer_sessions (id, machine_id, epoch, ip, user_agent) values ($1, $2, $3, $4, $5)", [
      id,
      m.id,
      m.epoch,
      ip,
      (c.req.header("user-agent") ?? "").slice(0, 300),
    ]);
    setCookie(c, viewerCookie(code), await signer.signViewer({ sid: id, room: m.id, epoch: m.epoch }, COOKIE_MAX_AGE), {
      httpOnly: true,
      secure: cfg.secureCookies,
      sameSite: "Lax",
      path: "/",
      maxAge: COOKIE_MAX_AGE,
    });
    return c.redirect(`/s/${code}`, 302);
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
    const st = state(live.get(code), r.machine);
    const token = await relay.token({ identity: viewerIdentity(code, viewerId), room: st.room, subscribe: true, hidden: true, ttlSeconds: 24 * 3600 });
    return c.json({ channel: { name: r.machine.name, code }, viewerId, livekitUrl: cfg.livekitPublicUrl, token, ...st });
  });

  // Server-sent events: what the channel shows now; "ended" only when rolling-QR access ran out or was revoked.
  app.get("/api/channels/:code/events", async (c) => {
    const code = c.req.param("code");
    const r = await access(c, code);
    if ("error" in r) return c.json({ error: r.error }, 401);
    c.header("cache-control", "no-store");
    c.header("x-accel-buffering", "no");
    return streamSSE(c, async (stream) => {
      let closed = false;
      const listener = (ch: ChannelLive) => void stream.writeSSE({ event: "state", data: JSON.stringify(state(ch, r.machine)) });
      live.on(`ch:${code}`, listener);
      stream.onAbort(() => {
        closed = true;
      });
      await stream.writeSSE({ event: "state", data: JSON.stringify(state(live.get(code), r.machine)) });
      try {
        while (!closed) {
          await stream.sleep(20_000);
          if (closed) break;
          if (r.session) {
            const fresh = await machineByCode(db, code);
            const s = (await db.query<ViewerSessionRow>("select * from viewer_sessions where id = $1", [r.session.id])).rows[0];
            if (!fresh || !sessionValid(cfg, fresh, s, r.session.epoch)) {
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
      `insert into viewer_stats (id, machine_id, session_id, ip, user_agent, stats) values ($1, $2, $3, $4, $5, $6)
       on conflict (id) do update set stats = excluded.stats, last_seen_at = now(), ip = excluded.ip, machine_id = excluded.machine_id`,
      [r.session?.id ?? viewerId, r.machine.id, r.session?.id ?? null, clientIp(c, cfg.TRUST_PROXY), (c.req.header("user-agent") ?? "").slice(0, 300), JSON.stringify(stats)],
    );
    return c.body(null, 204);
  });

  // WHIP (sender -> LiveKit): into its own channel's room, or into the room of the machine it takes over.
  app.post("/api/ingest/whip", async (c) => {
    const m = await machineFromRequest(deps, c);
    if (!m) return c.json({ error: "unauthorized" }, 401);
    const sdp = await c.req.text();
    if (!sdp || sdp.length > 64_000) return c.json({ error: "bad_sdp" }, 400);
    const res = await relay.forward("POST", "/whip/v1", {
      body: sdp,
      headers: { "content-type": "application/sdp", authorization: `Bearer ${await publisherToken(deps, m)}` },
    });
    if (res.ok) void live.refresh();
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

  // Entrance display / printed-sign page: full-screen QR, authorised by the channel's display key.
  app.get("/api/display/:code/qr", async (c) => {
    c.header("cache-control", "no-store");
    const m = await machineByCode(db, c.req.param("code"));
    const key = c.req.query("k") ?? "";
    if (!m || !m.display_key_hash || sha256(key) !== m.display_key_hash) return c.json({ error: "unauthorized" }, 401);
    return c.json({ channel: { name: m.name, code: m.code }, ...qrUrl(cfg, m) });
  });

  // Self-registration of a tray app with the shared ENROLL_KEY: creates a presenter machine, returns its token.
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
    await db.query(
      `insert into machines (id, code, name, token_hash, token_prefix, qr_secret, last_ip) values ($1, $2, $3, $4, $5, $6, $7)`,
      [id, code, body.data.name, sha256(token), token.slice(0, 10), newQrSecret(), clientIp(c, cfg.TRUST_PROXY)],
    );
    await audit(db, `enroll:${body.data.name}`, "machine.enroll", id, { code });
    return c.json({ token, code }, 201);
  });

  // Sender heartbeat (every 5 s): reports health, gets its mode, channel link/QR, live state, viewers, update policy.
  app.on(["GET", "POST"], "/api/device/config", async (c) => {
    const m = await machineFromRequest(deps, c);
    if (!m) return c.json({ error: "unauthorized" }, 401);
    if (c.req.method === "POST") {
      const hb = heartbeatSchema.safeParse(await c.req.json().catch(() => ({})));
      if (hb.success) await db.query("update machines set stats = $2, stats_at = now() where id = $1", [m.id, JSON.stringify(hb.data)]);
    }
    const target = m.publish_into
      ? (await db.query<{ code: string; name: string }>("select code, name from machines where id = $1 and revoked_at is null", [m.publish_into])).rows[0]
      : undefined;
    return c.json({
      machine: { name: m.name, code: m.code, mode: m.mode },
      // Takeover: this machine appears in that channel while it is live.
      publishInto: target ?? null,
      overlay: m.overlay_enabled,
      isLive: live.isShown(m.code),
      viewers: live.watching(m.code),
      qr: qrUrl(cfg, target ? { ...m, code: target.code } : m),
      now: Date.now(),
      update: {
        channel: m.update_channel,
        hold: m.update_hold,
        pin: m.update_pin,
        ...updateWhen({ idleMinutes: cfg.UPDATE_IDLE_MINUTES, window: cfg.UPDATE_WINDOW }, m),
      },
    });
  });

  return app;
}

async function publisherToken(deps: Deps, m: MachineRow) {
  const home = m.publish_into
    ? ((await deps.db.query<{ code: string }>("select code from machines where id = $1 and revoked_at is null", [m.publish_into])).rows[0]?.code ?? m.code)
    : m.code;
  return deps.relay.token({ identity: sourceIdentity(m.code), name: m.name, room: lkRoom(home), publish: true, ttlSeconds: 24 * 3600 });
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
