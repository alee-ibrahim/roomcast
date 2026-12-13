import type { Config } from "./config.ts";
import type { Db, RoomRow, Source, ViewerSessionRow } from "./db.ts";
import type { Relay } from "./mediamtx.ts";
import { qrSecondsLeft, qrToken } from "./tokens.ts";

export async function roomBySlug(db: Db, slug: string): Promise<RoomRow | undefined> {
  return (await db.query<RoomRow>("select * from rooms where slug = $1", [slug])).rows[0];
}

export async function roomById(db: Db, id: string): Promise<RoomRow | undefined> {
  return (await db.query<RoomRow>("select * from rooms where id = $1", [id])).rows[0];
}

export function qrUrl(cfg: Config, room: Pick<RoomRow, "slug" | "qr_secret" | "epoch">, nowMs = Date.now()) {
  if (!cfg.qrRotation) return { url: `${cfg.PUBLIC_URL}/j/${room.slug}`, rotating: false, expiresIn: null };
  const t = qrToken(room.qr_secret, room.slug, room.epoch, nowMs, cfg.QR_WINDOW_SECONDS);
  return {
    url: `${cfg.PUBLIC_URL}/j/${room.slug}?t=${t}`,
    rotating: true,
    expiresIn: qrSecondsLeft(nowMs, cfg.QR_WINDOW_SECONDS),
  };
}

export function mediaPath(slug: string, source: Source) {
  return `${slug}/${source}`;
}

/** Is a viewer session (from the cookie) still valid for this room? */
export function sessionValid(room: RoomRow, s: ViewerSessionRow | undefined, epoch: number): s is ViewerSessionRow {
  return Boolean(
    s &&
      s.room_id === room.id &&
      !s.revoked_at &&
      s.expires_at.getTime() > Date.now() &&
      s.epoch === room.epoch &&
      epoch === room.epoch &&
      room.is_open,
  );
}

/** Kicks WebRTC readers from the relay: every reader of the room, or only one viewer session. */
export async function kickReaders(relay: Relay, slug: string, viewerSessionId?: string): Promise<number> {
  const sessions = await relay.sessions();
  let n = 0;
  for (const s of sessions) {
    if (!s.path.startsWith(`${slug}/`)) continue;
    if (s.state && s.state !== "read") continue;
    if (viewerSessionId && !new URLSearchParams(s.query).getAll("vs").includes(viewerSessionId)) continue;
    await relay.kick(s.id).catch((err: unknown) => console.error("kick failed", err));
    n++;
  }
  return n;
}
