import { randomBytes, randomInt } from "node:crypto";
import type { Config } from "./config.ts";
import type { Db, MachineRow, ViewerSessionRow } from "./db.ts";
import type { Relay } from "./livekit.ts";
import { qrSecondsLeft, qrToken } from "./tokens.ts";

export const CODE_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
// No 0/o, 1/l/i: easy to read off a screen and to type.
const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

export function randomCode(length = 4): string {
  let s = "";
  for (let i = 0; i < length; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

/** A free random channel code (4 characters, 5 if the 4-character space gets crowded). */
export async function freeCode(db: Db): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const code = randomCode(i < 10 ? 4 : 5);
    const taken = (await db.query("select 1 from machines where code = $1", [code])).rowCount;
    if (!taken) return code;
  }
  return randomCode(8);
}

export const newQrSecret = () => randomBytes(32);

export async function machineByCode(db: Db, code: string): Promise<MachineRow | undefined> {
  return (await db.query<MachineRow>("select * from machines where code = $1 and revoked_at is null", [code])).rows[0];
}

export async function machineById(db: Db, id: string): Promise<MachineRow | undefined> {
  return (await db.query<MachineRow>("select * from machines where id = $1", [id])).rows[0];
}

/** Local mode: the permanent link straight to the viewer. Cloud mode: the rolling join link. */
export function qrUrl(cfg: Config, m: Pick<MachineRow, "code" | "qr_secret" | "epoch">, nowMs = Date.now()) {
  const link = `${cfg.PUBLIC_URL}/s/${m.code}`;
  if (!cfg.qrRotation) return { url: link, link, rotating: false, expiresIn: null };
  const t = qrToken(m.qr_secret, m.code, m.epoch, nowMs, cfg.QR_WINDOW_SECONDS);
  return { url: `${cfg.PUBLIC_URL}/j/${m.code}?t=${t}`, link, rotating: true, expiresIn: qrSecondsLeft(nowMs, cfg.QR_WINDOW_SECONDS) };
}

/**
 * Rolling-QR mode only: a session has no fixed lifetime. It stays valid while the channel is in use and ends when
 * the channel has shown nothing live for CHANNEL_IDLE_EXPIRY_HOURS (or an admin revoked it / all viewers).
 */
export function sessionValid(
  cfg: Config,
  m: MachineRow,
  s: ViewerSessionRow | undefined,
  epoch: number,
  now = Date.now(),
): s is ViewerSessionRow {
  if (!s || s.machine_id !== m.id || s.revoked_at || s.epoch !== m.epoch || epoch !== m.epoch) return false;
  const lastUse = Math.max(m.last_active_at?.getTime() ?? 0, s.created_at.getTime());
  return now - lastUse < cfg.CHANNEL_IDLE_EXPIRY_HOURS * 3600_000;
}

/** Disconnects a channel's viewers from the relay: all of them, or one viewer id. */
export async function removeViewers(relay: Relay, room: string, channel: string, viewerId?: string): Promise<number> {
  const prefix = `v-${channel}.`;
  let n = 0;
  for (const id of await relay.listIdentities(room)) {
    if (!id.startsWith(prefix)) continue;
    if (viewerId && id !== `${prefix}${viewerId}`) continue;
    await relay.removeParticipant(room, id).catch((err: unknown) => console.error("remove participant failed", err));
    n++;
  }
  return n;
}
