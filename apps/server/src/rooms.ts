import type { Config } from "./config.ts";
import type { Db, RoomRow, ViewerSessionRow } from "./db.ts";
import { type Relay, VIEWER_PREFIX } from "./livekit.ts";
import { qrSecondsLeft, qrToken } from "./tokens.ts";

export async function roomBySlug(db: Db, slug: string): Promise<RoomRow | undefined> {
  return (await db.query<RoomRow>("select * from rooms where slug = $1", [slug])).rows[0];
}

export async function roomById(db: Db, id: string): Promise<RoomRow | undefined> {
  return (await db.query<RoomRow>("select * from rooms where id = $1", [id])).rows[0];
}

/** Local mode: a fixed link straight to the viewer. Cloud mode: the rolling join link. */
export function qrUrl(cfg: Config, room: Pick<RoomRow, "slug" | "qr_secret" | "epoch">, nowMs = Date.now()) {
  if (!cfg.qrRotation) return { url: `${cfg.PUBLIC_URL}/r/${room.slug}`, rotating: false, expiresIn: null };
  const t = qrToken(room.qr_secret, room.slug, room.epoch, nowMs, cfg.QR_WINDOW_SECONDS);
  return {
    url: `${cfg.PUBLIC_URL}/j/${room.slug}?t=${t}`,
    rotating: true,
    expiresIn: qrSecondsLeft(nowMs, cfg.QR_WINDOW_SECONDS),
  };
}

/**
 * Rolling-QR mode only: a session has no fixed lifetime. It stays valid while the room is in use and ends when the
 * room has had no live source for ROOM_IDLE_EXPIRY_HOURS (or an admin revoked it / all viewers).
 */
export function sessionValid(
  cfg: Config,
  room: RoomRow,
  s: ViewerSessionRow | undefined,
  epoch: number,
  now = Date.now(),
): s is ViewerSessionRow {
  if (!s || s.room_id !== room.id || s.revoked_at || s.epoch !== room.epoch || epoch !== room.epoch) return false;
  const idleLimit = cfg.ROOM_IDLE_EXPIRY_HOURS * 3600_000;
  const lastUse = Math.max(room.last_active_at?.getTime() ?? 0, s.created_at.getTime());
  return now - lastUse < idleLimit;
}

/** Disconnects viewers from the relay: everyone in the room, or one viewer identity. */
export async function removeViewers(relay: Relay, slug: string, viewerId?: string): Promise<number> {
  const ids = await relay.listIdentities(slug);
  let n = 0;
  for (const id of ids) {
    if (!id.startsWith(VIEWER_PREFIX)) continue;
    if (viewerId && id !== `${VIEWER_PREFIX}${viewerId}`) continue;
    await relay.removeParticipant(slug, id).catch((err: unknown) => console.error("remove participant failed", err));
    n++;
  }
  return n;
}
