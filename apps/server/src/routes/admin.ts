import { randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { CODE_RE, disconnectViewers, freeCode, freePairingCode, qrInfo, removeViewers, rotatePairingCode } from "../channels.ts";
import { type AppEnv, type Deps, audit } from "../context.ts";
import type { MachineRow, ViewerStatsRow } from "../db.ts";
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
const ACTIVE_VIEWERS = `select v.*, m.code as channel_code, m.name as channel_name
       from viewer_stats v join machines m on m.id = v.machine_id
      where v.last_seen_at > now() - interval '30 seconds'`;

function viewerJson(v: ViewerStatsRow & { channel_code?: string; channel_name?: string }) {
  return {
    id: v.id,
    machineId: v.machine_id,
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

export function adminRoutes(deps: Deps) {
  const { cfg, db, live, relay } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", requireAdmin(deps));

  const updateDefaults = { idleMinutes: cfg.UPDATE_IDLE_MINUTES, window: cfg.UPDATE_WINDOW };

  const machineJson = (m: MachineRow & { publish_into_code?: string | null; publish_into_name?: string | null }) => {
    const ch = live.get(m.code);
    return {
      id: m.id,
      code: m.code,
      name: m.name,
      mode: m.mode,
      publishInto: m.publish_into,
      publishIntoCode: m.publish_into_code ?? null,
      publishIntoName: m.publish_into_name ?? null,
      tokenPrefix: m.token_prefix,
      createdAt: m.created_at,
      lastSeenAt: m.last_seen_at,
      lastIp: m.last_ip,
      revokedAt: m.revoked_at,
      overlayEnabled: m.overlay_enabled,
      hasDisplayKey: Boolean(m.display_key_hash),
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
      link: `${cfg.PUBLIC_URL}/s/${m.code}`,
      // live: is it on screen somewhere; channel: what its own channel shows
      live: live.isShown(m.code),
      watching: live.watching(m.code),
      channel: { source: ch?.source ?? null, online: ch?.online ?? false, takeover: ch?.takeover ?? false, viewers: ch?.viewers ?? 0, layers: ch?.layers ?? 0 },
    };
  };

  const MACHINES = `select m.*, t.code as publish_into_code, t.name as publish_into_name
                      from machines m left join machines t on t.id = m.publish_into`;

  app.get("/overview", async (c) => {
    const ms = (await db.query<MachineRow>("select * from machines where revoked_at is null")).rows;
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
      liveShares: ms.filter((m) => live.isShown(m.code)).length,
      viewers: ms.reduce((a, m) => a + (live.get(m.code)?.viewers ?? 0), 0),
    });
  });

  app.get("/machines", async (c) => {
    const rows = (await db.query<MachineRow>(`${MACHINES} order by m.revoked_at nulls first, m.name`)).rows;
    return c.json(rows.map(machineJson));
  });

  const createMachine = z.object({
    name: z.string().trim().min(1).max(80),
    mode: z.enum(["presenter", "auto"]).default("presenter"),
    code: z.string().trim().toLowerCase().regex(CODE_RE).optional(),
  });

  app.post("/machines", async (c) => {
    const body = createMachine.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    const token = randomToken("rcd_");
    const id = randomUUID();
    const code = body.data.code ?? (await freeCode(db));
    try {
      await db.query(
        `insert into machines (id, code, name, mode, token_hash, token_prefix, pairing_code, pairing_rotated_at)
         values ($1, $2, $3, $4, $5, $6, $7, now())`,
        [id, code, body.data.name, body.data.mode, sha256(token), token.slice(0, 10), await freePairingCode(db)],
      );
    } catch (err) {
      if ((err as { code?: string }).code === "23505") return c.json({ error: "code_taken" }, 409);
      throw err;
    }
    await audit(db, c.get("admin").email, "machine.create", id, { code, mode: body.data.mode });
    await live.refresh();
    // The token is shown once; only its hash is stored.
    return c.json({ id, code, token, serverUrl: cfg.PUBLIC_URL }, 201);
  });

  app.get("/machines/:id", async (c) => {
    const m = (await db.query<MachineRow>(`${MACHINES} where m.id = $1`, [c.req.param("id")])).rows[0];
    if (!m) return c.json({ error: "not_found" }, 404);
    const viewers = (
      await db.query<ViewerStatsRow>(`${ACTIVE_VIEWERS} and v.machine_id = $1 order by v.first_seen_at desc limit 500`, [m.id])
    ).rows;
    const s = viewers.map((v) => v.stats);
    const takers = (
      await db.query<{ id: string; name: string; code: string }>(
        "select id, name, code from machines where publish_into = $1 and revoked_at is null order by name",
        [m.id],
      )
    ).rows;
    return c.json({
      ...machineJson(m),
      qr: qrInfo(cfg, m),
      takers: takers.map((t) => ({ ...t, live: live.isShown(t.code) })),
      viewerList: viewers.map(viewerJson),
      viewerStats: {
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
      },
    });
  });

  const patchMachine = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    code: z.string().trim().toLowerCase().regex(CODE_RE).optional(),
    mode: z.enum(["presenter", "auto"]).optional(),
    publishInto: z.uuid().nullable().optional(),
    overlayEnabled: z.boolean().optional(),
    updateChannel: z.enum(["stable", "beta"]).optional(),
    updateHold: z.boolean().optional(),
    updatePin: z.string().regex(SEMVER).nullable().optional(),
    // null = back to the server default; 0 / "off" = that rule off
    updateIdleMinutes: z.number().int().min(0).max(1440).nullable().optional(),
    updateWindow: z.union([z.literal("off"), z.string().regex(WINDOW_RE)]).nullable().optional(),
    // Screen to share (always-on), a stable id from the sender's reported screens; null = the sender's config
    screenId: z.string().min(1).max(300).nullable().optional(),
  });

  app.patch("/machines/:id", async (c) => {
    const body = patchMachine.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    const b = body.data;
    const id = c.req.param("id");
    if (b.publishInto) {
      // Takeover is one level: the target must not itself publish into another channel, and not into itself.
      const t = (await db.query<{ publish_into: string | null }>("select publish_into from machines where id = $1", [b.publishInto])).rows[0];
      if (!t || b.publishInto === id || t.publish_into) return c.json({ error: "bad_target" }, 400);
    }
    // Where this machine (and the machines taking it over) publish before the change.
    const before = await homes(id);
    try {
      const m = (
        await db.query<MachineRow>(
          `update machines set name = coalesce($2, name), code = coalesce($3, code), mode = coalesce($4, mode),
                  publish_into = case when $5::boolean then $6::uuid else publish_into end,
                  overlay_enabled = coalesce($7, overlay_enabled), update_channel = coalesce($8, update_channel),
                  update_hold = coalesce($9, update_hold),
                  update_pin = case when $10::boolean then $11 else update_pin end,
                  update_idle_minutes = case when $12::boolean then $13::integer else update_idle_minutes end,
                  update_window = case when $14::boolean then $15 else update_window end,
                  screen_id = case when $16::boolean then $17 else screen_id end
            where id = $1 returning *`,
          [
            id,
            b.name ?? null,
            b.code ?? null,
            b.mode ?? null,
            b.publishInto !== undefined,
            b.publishInto ?? null,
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
      ).rows[0];
      if (!m) return c.json({ error: "not_found" }, 404);
      await audit(db, c.get("admin").email, "machine.update", m.id, b);
      // A new link or takeover target moves the LiveKit room a sender publishes into: disconnect the old sessions so
      // the senders reconnect (they always re-publish with fresh tokens) under the new name.
      const after = await homes(id);
      for (const [code, room] of before) {
        if (after.get(code) !== room) await relay.removeParticipant(room, sourceIdentity(code)).catch(() => undefined);
      }
      await live.refresh();
      return c.json(machineJson(m));
    } catch (err) {
      if ((err as { code?: string }).code === "23505") return c.json({ error: "code_taken" }, 409);
      throw err;
    }
  });

  /** code -> LiveKit room it publishes into, for a machine and the machines that take it over. */
  async function homes(id: string): Promise<Map<string, string>> {
    const rows = (
      await db.query<{ code: string; home: string }>(
        `select m.code, coalesce(t.code, m.code) as home
           from machines m left join machines t on t.id = m.publish_into
          where m.id = $1 or m.publish_into = $1`,
        [id],
      )
    ).rows;
    return new Map(rows.map((r) => [r.code, lkRoom(r.home)]));
  }

  app.delete("/machines/:id", async (c) => {
    const m = (
      await db.query<MachineRow>("update machines set revoked_at = coalesce(revoked_at, now()) where id = $1 returning *", [
        c.req.param("id"),
      ])
    ).rows[0];
    if (!m) return c.json({ error: "not_found" }, 404);
    await db.query("update machines set publish_into = null where publish_into = $1", [m.id]);
    await audit(db, c.get("admin").email, "machine.revoke", m.id);
    await live.refresh();
    return c.body(null, 204);
  });

  app.post("/machines/:id/display-key", async (c) => {
    const key = randomBytes(18).toString("base64url");
    const m = (
      await db.query<MachineRow>("update machines set display_key_hash = $2 where id = $1 returning *", [c.req.param("id"), sha256(key)])
    ).rows[0];
    if (!m) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "machine.display_key", m.id);
    return c.json({ url: `${cfg.PUBLIC_URL}/display/${m.code}#${key}` });
  });

  // Disconnect every viewer of the channel now (new epoch: they need the code again), optionally with a new code.
  app.post("/machines/:id/disconnect-viewers", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { newCode?: unknown };
    const newCode = body.newCode === true && cfg.pairing;
    const r = await disconnectViewers(deps, c.req.param("id"), newCode);
    if (!r) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "channel.disconnect_viewers", r.machine.id, { removed: r.removed, newCode });
    return c.json({ removed: r.removed });
  });

  // New pairing code; viewers who are in keep watching.
  app.post("/machines/:id/new-code", async (c) => {
    const m = await rotatePairingCode(db, c.req.param("id"));
    if (!m) return c.json({ error: "not_found" }, 404);
    await audit(db, c.get("admin").email, "channel.new_code", m.id);
    return c.json({ qr: qrInfo(cfg, m) });
  });

  app.get("/viewers", async (c) => {
    const rows = (await db.query<ViewerStatsRow>(`${ACTIVE_VIEWERS} order by v.first_seen_at desc limit 1000`)).rows;
    return c.json(rows.map(viewerJson));
  });

  app.delete("/viewers/:id", async (c) => {
    const v = (
      await db.query<ViewerStatsRow & { code: string }>(
        "select v.*, m.code from viewer_stats v join machines m on m.id = v.machine_id where v.id = $1",
        [c.req.param("id")],
      )
    ).rows[0];
    if (!v) return c.json({ error: "not_found" }, 404);
    if (v.session_id) await db.query("update viewer_sessions set revoked_at = now() where id = $1", [v.session_id]);
    await db.query("delete from viewer_stats where id = $1", [v.id]);
    const ch = live.get(v.code);
    const removed = ch ? await removeViewers(relay, ch.room, v.code, v.id).catch(() => 0) : 0;
    await audit(db, c.get("admin").email, "viewer.remove", v.machine_id, { id: v.id, removed });
    return c.body(null, 204);
  });

  return app;
}
