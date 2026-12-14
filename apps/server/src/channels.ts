import { randomInt } from "node:crypto";
import type { Config } from "./config.ts";
import type { Db, MachineRow, ViewerSessionRow } from "./db.ts";
import type { LiveState } from "./live.ts";
import type { Relay } from "./livekit.ts";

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

// Pairing codes: 4 characters (31^4 = 923,521), upper case, no 0/O, 1/I/L (read off a screen, typed on a phone).
// Guessing is held back by the per-address and per-channel limits in routes/viewer.ts. Codes made before 0.1.8 are
// 6 characters; they keep working until the next rotation.
const PAIRING_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const PAIRING_LENGTH = 4;
export const PAIRING_RE = /^(?:[2-9A-HJKMNP-Z]{4}|[2-9A-HJKMNP-Z]{6})$/;

export function newPairingCode(): string {
  let s = "";
  for (let i = 0; i < PAIRING_LENGTH; i++) s += PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)];
  return s;
}

/**
 * A new PIN that no active channel has (the start page finds the channel by its PIN alone). With up to a few hundred
 * channels in 923,521 codes a collision is rare; a partial unique index (migration 0006) backs this up.
 */
export async function freePairingCode(db: Db): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const code = newPairingCode();
    const taken = (await db.query("select 1 from machines where pairing_code = $1 and revoked_at is null", [code])).rowCount;
    if (!taken) return code;
  }
  throw new Error("no free pairing code");
}

/** What a viewer typed (any case, spaces or dashes) -> the code, or null if it cannot be one. */
export function normalizePairingCode(input: string): string | null {
  const c = input.replace(/[\s-]/g, "").toUpperCase();
  return PAIRING_RE.test(c) ? c : null;
}

/** The active channel whose current PIN this is (start page), if any. */
export async function machineByPin(db: Db, pin: string): Promise<MachineRow | undefined> {
  return (await db.query<MachineRow>("select * from machines where pairing_code = $1 and revoked_at is null", [pin])).rows[0];
}

export async function machineByCode(db: Db, code: string): Promise<MachineRow | undefined> {
  return (await db.query<MachineRow>("select * from machines where code = $1 and revoked_at is null", [code])).rows[0];
}

export async function machineById(db: Db, id: string): Promise<MachineRow | undefined> {
  return (await db.query<MachineRow>("select * from machines where id = $1", [id])).rows[0];
}

/**
 * The link people get (QR, copy link, entrance display). Pairing mode: the code is part of the link,
 * /s/<channel>/<code>: opening it pairs at once and nobody is asked for a code. `link` and `url` are the same
 * full link (tray apps up to 0.1.2 copy `link` and show `code` as a caption). /s/<channel>?c=<code> keeps working,
 * and the bare /s/<channel> asks for the code only as a fallback. Access off: the plain link.
 * `rotating` / `expiresIn` stay for tray apps up to 0.1.2, which require them.
 */
export function qrInfo(cfg: Config, m: Pick<MachineRow, "code" | "pairing_code">) {
  const base = `${cfg.PUBLIC_URL}/s/${m.code}`;
  const code = cfg.pairing ? m.pairing_code : null;
  const url = code ? `${base}/${code}` : base;
  return { url, link: url, base, code, rotating: false, expiresIn: null };
}

/** A viewer session is valid until it is disconnected: revoked, or the channel moved to a new epoch. No time limit. */
export function sessionValid(m: MachineRow, s: ViewerSessionRow | undefined, epoch: number): s is ViewerSessionRow {
  return Boolean(s && s.machine_id === m.id && !s.revoked_at && s.epoch === m.epoch && epoch === m.epoch);
}

/** New pairing code; viewers who are in keep watching (scheduled rotation, "New code"). */
export async function rotatePairingCode(db: Db, id: string): Promise<MachineRow | undefined> {
  return (
    await db.query<MachineRow>("update machines set pairing_code = $2, pairing_rotated_at = now() where id = $1 returning *", [
      id,
      await freePairingCode(db),
    ])
  ).rows[0];
}

/** Gives machines without a pairing code one (new machines, and all machines after the upgrade). */
export async function ensurePairingCodes(db: Db): Promise<void> {
  const ids = (await db.query<{ id: string }>("select id from machines where pairing_code is null")).rows;
  for (const { id } of ids) await rotatePairingCode(db, id);
}

/**
 * "Disconnect all viewers" (optionally with a new code), and a presenter's new share session: a new epoch ends every
 * viewer session of the channel, and everyone watching is removed from the relay now. They need the code again.
 */
export async function disconnectViewers(
  deps: { db: Db; relay: Relay; live: LiveState },
  id: string,
  newCode: boolean,
): Promise<{ machine: MachineRow; removed: number } | undefined> {
  const { db, relay, live } = deps;
  const m = (
    await db.query<MachineRow>(
      `update machines set epoch = epoch + 1,
              pairing_code = case when $2::boolean then $3 else pairing_code end,
              pairing_rotated_at = case when $2::boolean then now() else pairing_rotated_at end
        where id = $1 returning *`,
      [id, newCode, newCode ? await freePairingCode(db) : null],
    )
  ).rows[0];
  if (!m) return undefined;
  await db.query("update viewer_sessions set revoked_at = now() where machine_id = $1 and revoked_at is null", [m.id]);
  await live.refresh();
  const ch = live.get(m.code);
  const removed = ch ? await removeViewers(relay, ch.room, m.code).catch(() => 0) : 0;
  return { machine: m, removed };
}

/** Always-on machines whose code was last changed before today's rotation time (server local time) get a new one. */
export async function rotateDueCodes(cfg: Config, db: Db, now = new Date()): Promise<number> {
  if (!cfg.pairing || cfg.PAIRING_ROTATE_AT === "off") return 0;
  const [h, min] = cfg.PAIRING_ROTATE_AT.split(":").map(Number) as [number, number];
  const due = new Date(now);
  due.setHours(h, min, 0, 0);
  if (due > now) return 0;
  const rows = (
    await db.query<{ id: string }>(
      `select id from machines where mode = 'auto' and revoked_at is null
          and (pairing_rotated_at is null or pairing_rotated_at < $1)`,
      [due],
    )
  ).rows;
  for (const { id } of rows) await rotatePairingCode(db, id);
  return rows.length;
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
