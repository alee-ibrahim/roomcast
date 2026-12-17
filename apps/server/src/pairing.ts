import { createHmac, randomBytes } from "node:crypto";

/**
 * Rolling pairing codes. Every room's 4-character code changes every minute: it is derived from the room's secret
 * and the minute, so nothing has to be stored or pushed and every server replica computes the same code. A code is
 * accepted in its own minute and the next one (up to 2 minutes, for scanning or typing it a little late). Phones that
 * paired keep watching (their cookie, not the code); only joining needs a fresh code. "New link" replaces the secret,
 * which ends every code handed out so far.
 *
 * Codes are unique among rooms within a minute, and a room never gets a code another room had in the minute before
 * (the start page finds the room by the code alone, from the current or the previous minute). On a clash the later
 * room (by id) takes the next variant of its code.
 */
export const WINDOW_MS = 60_000;
/** How long a code shown at the start of its minute is accepted (its minute + the next). */
export const VALID_MS = 2 * WINDOW_MS;

// 31 characters: no 0/O, 1/I/L (read off a screen, typed on a phone). 31^4 = 923,521 codes.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const LENGTH = 4;

export interface PairingRoom {
  id: string;
  pairing_secret: string | null;
}

export const windowOf = (t: number) => Math.floor(t / WINDOW_MS);

export function newPairingSecret(): string {
  return randomBytes(32).toString("hex");
}

/** The code a secret gives for one minute (variant 0, or the next ones after a clash). */
export function rawCode(secret: string, window: number, variant = 0): string {
  const mac = createHmac("sha256", secret).update(`${window}:${variant}`).digest();
  let s = "";
  for (let i = 0; i < LENGTH; i++) s += ALPHABET[mac.readUInt32BE(i * 4) % ALPHABET.length];
  return s;
}

/** Codes of the rooms for one minute, unique within it and not given to another room in `before` (code -> room). */
function assign(rooms: PairingRoom[], window: number, before?: Map<string, string>): Map<string, string> {
  const byRoom = new Map<string, string>();
  const taken = new Map<string, string>();
  for (const r of [...rooms].filter((x) => x.pairing_secret).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    for (let v = 0; v < 50; v++) {
      const code = rawCode(r.pairing_secret!, window, v);
      const prev = before?.get(code);
      if (taken.has(code) || (prev !== undefined && prev !== r.id)) continue;
      taken.set(code, r.id);
      byRoom.set(r.id, code);
      break;
    }
  }
  return byRoom;
}

const invert = (m: Map<string, string>) => new Map([...m].map(([room, code]) => [code, room]));

/** Each room's code in a minute (room id -> code). */
export function codesFor(rooms: PairingRoom[], window: number): Map<string, string> {
  return assign(rooms, window, invert(assign(rooms, window - 1)));
}

/** A room's code right now and when it stops being shown (the next code appears). */
export function currentPin(rooms: PairingRoom[], roomId: string, now: number): { code: string | null; changesAt: number } {
  const w = windowOf(now);
  return { code: codesFor(rooms, w).get(roomId) ?? null, changesAt: (w + 1) * WINDOW_MS };
}

/** Which room a typed code belongs to: this minute's codes first, then the previous minute's. */
export function roomForCode(rooms: PairingRoom[], code: string, now: number): string | undefined {
  const w = windowOf(now);
  for (const win of [w, w - 1]) {
    for (const [room, c] of codesFor(rooms, win)) if (c === code) return room;
  }
  return undefined;
}
