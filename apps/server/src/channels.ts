import { randomInt } from "node:crypto";
import type { Config } from "./config.ts";
import type { Db, MachineRow, RoomRow, ViewerSessionRow } from "./db.ts";
import type { LiveState } from "./live.ts";
import type { Relay } from "./livekit.ts";
import { codesFor, currentPin, newPairingSecret, roomForCode, roomForExpiredCode, windowOf } from "./pairing.ts";

export const CODE_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
// No 0/o, 1/l/i: easy to read off a screen and to type.
const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

export function randomCode(length = 4): string {
  let s = "";
  for (let i = 0; i < length; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

/** A free random code in `table` (4 characters, 5 if the 4-character space gets crowded). */
async function freeIn(db: Db, table: "machines" | "rooms"): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const code = randomCode(i < 10 ? 4 : 5);
    const taken = (await db.query(`select 1 from ${table} where code = $1`, [code])).rowCount;
    if (!taken) return code;
  }
  return randomCode(8);
}

/** A free machine code (the machine's id in LiveKit, src-<code>; people never see it). */
export const freeCode = (db: Db) => freeIn(db, "machines");
/** A free room code: the room's link /s/<code>. */
export const freeRoomCode = (db: Db) => freeIn(db, "rooms");

// Pairing codes: 4 characters, upper case, no 0/O, 1/I/L, rolling every minute (src/pairing.ts). Guessing is held
// back by the per-address, per-room and global limits in routes/viewer.ts; a code is only good until the minute ends.
export const PAIRING_RE = /^[2-9A-HJKMNP-Z]{4}$/;

/** Every room's id and pairing secret (the input of the rolling codes). */
export async function pairingRooms(db: Db): Promise<{ id: string; pairing_secret: string | null }[]> {
  return (await db.query<{ id: string; pairing_secret: string | null }>("select id, pairing_secret from rooms")).rows;
}

/** The current code of every room (room id -> code) and when they change. */
export async function pinsNow(db: Db, now = Date.now()): Promise<Pins> {
  return { codes: codesFor(await pairingRooms(db), windowOf(now)), changesAt: (windowOf(now) + 1) * 60_000 };
}

export interface Pins {
  codes: Map<string, string>;
  changesAt: number;
}

/** One room's current code. */
export async function pinOf(db: Db, roomId: string, now = Date.now()): Promise<Pins> {
  const { code, changesAt } = currentPin(await pairingRooms(db), roomId, now);
  return { codes: new Map(code ? [[roomId, code]] : []), changesAt };
}

/** What a viewer typed (any case, spaces or dashes) -> the code, or null if it cannot be one. */
export function normalizePairingCode(input: string): string | null {
  const c = input.replace(/[\s-]/g, "").toUpperCase();
  return PAIRING_RE.test(c) ? c : null;
}

/** The room whose code (this minute's) this is (start page), if any. */
export async function roomByPin(db: Db, pin: string, now = Date.now()): Promise<RoomRow | undefined> {
  const id = roomForCode(await pairingRooms(db), pin, now);
  return id ? roomById(db, id) : undefined;
}

/** Is this the room's code right now (this minute's)? */
export async function pinValidFor(db: Db, roomId: string, pin: string, now = Date.now()): Promise<boolean> {
  return roomForCode(await pairingRooms(db), pin, now) === roomId;
}

/** Was this the code of a room (this room, if given) in the minute that just ended? ("That code just changed".) */
export async function pinJustExpired(db: Db, pin: string, roomId?: string, now = Date.now()): Promise<boolean> {
  const id = roomForExpiredCode(await pairingRooms(db), pin, now);
  return id !== undefined && (roomId === undefined || id === roomId);
}

export async function roomByCode(db: Db, code: string): Promise<RoomRow | undefined> {
  return (await db.query<RoomRow>("select * from rooms where code = $1", [code])).rows[0];
}

export async function roomById(db: Db, id: string): Promise<RoomRow | undefined> {
  return (await db.query<RoomRow>("select * from rooms where id = $1", [id])).rows[0];
}

export async function machineById(db: Db, id: string): Promise<MachineRow | undefined> {
  return (await db.query<MachineRow>("select * from machines where id = $1", [id])).rows[0];
}

/** A new room (named after a PC for a newly enrolled machine); returns it. */
export async function createRoom(db: Db, name: string, code?: string): Promise<RoomRow> {
  return (
    await db.query<RoomRow>(
      `insert into rooms (id, code, name, pairing_secret) values (gen_random_uuid(), $1, $2, $3) returning *`,
      [code ?? (await freeRoomCode(db)), name, newPairingSecret()],
    )
  ).rows[0]!;
}

/**
 * The link people get (QR, copy link, entrance display). Pairing mode: the room's current code is part of the link,
 * /s/<room>/<code>: opening it pairs at once. The code rolls every minute and works only until then: `changesIn` =
 * seconds until it expires, `changesAt` = when (displays show the expiry and fetch the next code then). /s/<room>?c=
 * keeps working, and the bare /s/<room> asks for the code. Access off: the plain link.
 * `rotating` / `expiresIn` are what tray apps up to 0.1.2 read.
 */
export function qrInfo(cfg: Config, r: Pick<RoomRow, "id" | "code">, pins: Pins, now = Date.now()) {
  const base = `${cfg.PUBLIC_URL}/s/${r.code}`;
  const code = cfg.pairing ? (pins.codes.get(r.id) ?? null) : null;
  const url = code ? `${base}/${code}` : base;
  const changesIn = Math.max(0, Math.ceil((pins.changesAt - now) / 1000));
  return {
    url,
    link: url,
    base,
    code,
    rolling: Boolean(code),
    changesAt: code ? new Date(pins.changesAt).toISOString() : null,
    changesIn: code ? changesIn : null,
    validFor: code ? changesIn : null,
    rotating: Boolean(code),
    expiresIn: code ? changesIn : null,
  };
}

/** A viewer session is valid until it is disconnected: revoked, or the room moved to a new epoch. No time limit. */
export function sessionValid(r: RoomRow, s: ViewerSessionRow | undefined, epoch: number): s is ViewerSessionRow {
  return Boolean(s && s.room_id === r.id && !s.revoked_at && s.epoch === r.epoch && epoch === r.epoch);
}

/** New pairing secret: every code handed out so far stops working; viewers who are in keep watching. */
export async function rotatePairingCode(db: Db, id: string): Promise<RoomRow | undefined> {
  return (await db.query<RoomRow>("update rooms set pairing_secret = $2 where id = $1 returning *", [id, newPairingSecret()])).rows[0];
}

/** Gives rooms without a pairing secret one (rooms made before rolling codes). */
export async function ensurePairingSecrets(db: Db): Promise<void> {
  const ids = (await db.query<{ id: string }>("select id from rooms where pairing_secret is null")).rows;
  for (const { id } of ids) {
    await db.query("update rooms set pairing_secret = $2 where id = $1 and pairing_secret is null", [id, newPairingSecret()]);
  }
}

/**
 * "Disconnect everyone" (optionally with a new link): a new epoch ends every viewer session of the room, and
 * everyone watching is removed from the relay now. They need the link or PIN again.
 */
export async function disconnectViewers(
  deps: { db: Db; relay: Relay; live: LiveState },
  id: string,
  newCode: boolean,
): Promise<{ room: RoomRow; removed: number } | undefined> {
  const { db, relay, live } = deps;
  const r = (
    await db.query<RoomRow>(
      `update rooms set epoch = epoch + 1,
              pairing_secret = case when $2::boolean then $3 else pairing_secret end
        where id = $1 returning *`,
      [id, newCode, newCode ? newPairingSecret() : null],
    )
  ).rows[0];
  if (!r) return undefined;
  await db.query("update viewer_sessions set revoked_at = now() where room_id = $1 and revoked_at is null", [r.id]);
  await live.refresh();
  const ch = live.get(r.code);
  const removed = ch ? await removeViewers(relay, ch.room, r.code).catch(() => 0) : 0;
  return { room: r, removed };
}

/** Disconnects a room's viewers from the relay: all of them, or one viewer id. */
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
