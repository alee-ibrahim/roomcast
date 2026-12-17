import { createHmac } from "node:crypto";

/**
 * The current rolling pairing code of a seeded demo room (seed-demo.ts: secret `demo-<room>-<seed PIN>`), computed like
 * the server does (apps/server/src/pairing.ts, variant 0; the few demo rooms do not clash). Codes change every
 * minute and are accepted for 2: compute right before opening the link. PAIRING_CODE overrides it for a real server.
 */
const SEED: Record<string, string> = { "hall-pc": "7KPH3D", k7m2: "K7M2QX", p4tz: "P4TZ9C", "press-pc": "R3SV", w9rd: "W9RD2F" };
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export function demoPin(room: string, now = Date.now()): string {
  if (process.env.PAIRING_CODE) return process.env.PAIRING_CODE;
  const mac = createHmac("sha256", `demo-${room}-${SEED[room] ?? ""}`).update(`${Math.floor(now / 60_000)}:0`).digest();
  let s = "";
  for (let i = 0; i < 4; i++) s += ALPHABET[mac.readUInt32BE(i * 4) % ALPHABET.length];
  return s;
}

/**
 * demoPin, but only once the current minute has room left: a code is accepted only in its own minute, so a code
 * computed at :59 would expire before the request lands. Waits until 3–50 s into the minute (never more than ~13 s),
 * then returns the code (`minutesAgo` = 1: the code that just expired, for the "That code just changed" state).
 */
export async function freshPin(room: string, minutesAgo = 0): Promise<string> {
  if (process.env.PAIRING_CODE) return process.env.PAIRING_CODE;
  for (;;) {
    const s = (Date.now() % 60_000) / 1000;
    if (s >= 3 && s <= 50) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  return demoPin(room, Date.now() - minutesAgo * 60_000);
}
