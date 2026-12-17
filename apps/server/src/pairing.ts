import { createHmac, randomBytes } from "node:crypto";

/**
 * Rolling pairing codes. Every room's 4-character code changes every minute: it is derived from the room's secret
 * and the minute, so nothing has to be stored or pushed and every server replica computes the same code. A code is
 * accepted only in its own minute; it dies at the minute boundary (displays show the expiry and fetch the next one).
 * Phones that paired keep watching (their cookie, not the code); only joining needs a fresh code. "New link" replaces
 * the secret, which ends every code handed out so far.
 *
 * Codes are unique among rooms within a minute (the start page finds the room by the code alone). On a clash the
 * later room (by id) takes the next variant of its code.
 */
export const WINDOW_MS = 60_000;
/** A code is accepted only in its own minute. */
export const VALID_MS = WINDOW_MS;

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

// The last few minutes' assignments (keyed by the minute and the rooms' ids + secrets): one HMAC per room per minute,
// however many lookups and QR requests come in.
const cache = new Map<string, Map<string, string>>();

/** Each room's code in a minute (room id -> code), unique within the minute. O(n) per minute, cached. */
export function codesFor(rooms: PairingRoom[], window: number): Map<string, string> {
  const key = `${window}|${rooms.map((r) => `${r.id}:${r.pairing_secret ?? ""}`).join(",")}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const codes = assign(rooms, window);
  cache.set(key, codes);
  while (cache.size > 8) cache.delete(cache.keys().next().value!);
  return codes;
}

function assign(rooms: PairingRoom[], window: number): Map<string, string> {
  const byRoom = new Map<string, string>();
  const taken = new Set<string>();
  for (const r of [...rooms].filter((x) => x.pairing_secret).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    for (let v = 0; v < 50; v++) {
      const code = rawCode(r.pairing_secret!, window, v);
      if (taken.has(code)) continue;
      taken.add(code);
      byRoom.set(r.id, code);
      break;
    }
  }
  return byRoom;
}

/** A room's code right now and when it stops being shown (the next code appears). */
export function currentPin(rooms: PairingRoom[], roomId: string, now: number): { code: string | null; changesAt: number } {
  const w = windowOf(now);
  return { code: codesFor(rooms, w).get(roomId) ?? null, changesAt: (w + 1) * WINDOW_MS };
}

/** Which room a typed code belongs to: this minute's codes only. */
export function roomForCode(rooms: PairingRoom[], code: string, now: number): string | undefined {
  for (const [room, c] of codesFor(rooms, windowOf(now))) if (c === code) return room;
  return undefined;
}

/** The room whose code this was in the previous minute (only to tell someone "that code just changed"). */
export function roomForExpiredCode(rooms: PairingRoom[], code: string, now: number): string | undefined {
  for (const [room, c] of codesFor(rooms, windowOf(now) - 1)) if (c === code) return room;
  return undefined;
}
