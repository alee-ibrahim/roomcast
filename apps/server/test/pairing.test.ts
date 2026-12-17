import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePairingCode } from "../src/channels.ts";
import { loadConfig } from "../src/config.ts";
import { type Deps, PairGuard, clientIp } from "../src/context.ts";
import type { Db } from "../src/db.ts";
import { WINDOW_MS, codesFor, currentPin, newPairingSecret, rawCode, roomForCode, roomForExpiredCode, windowOf } from "../src/pairing.ts";
import { viewerRoutes } from "../src/routes/viewer.ts";
import { Signer } from "../src/tokens.ts";

const env = {
  DATABASE_URL: "postgres://x",
  PUBLIC_URL: "https://cast.example.org/",
  SESSION_SECRET: "s".repeat(32),
  LIVEKIT_API_KEY: "key",
  LIVEKIT_API_SECRET: "k".repeat(32),
};

describe("pairing codes", () => {
  it("are 4 characters without look-alikes", () => {
    for (let w = 0; w < 300; w++) expect(rawCode(newPairingSecret(), w)).toMatch(/^[2-9A-HJKMNP-Z]{4}$/);
  });
  it("accept what people type (any case, spaces, dashes); only 4-character codes", () => {
    expect(normalizePairingCode("7kph")).toBe("7KPH");
    expect(normalizePairingCode("7k-p h")).toBe("7KPH");
    expect(normalizePairingCode("7KP")).toBeNull();
    expect(normalizePairingCode("7KPH3D")).toBeNull();
    expect(normalizePairingCode("7KPI")).toBeNull();
  });
});

describe("rolling codes (every minute)", () => {
  const rooms = [
    { id: "a", pairing_secret: "1".repeat(64) },
    { id: "b", pairing_secret: "2".repeat(64) },
  ];
  const t0 = 1_800_000_000_000 - (1_800_000_000_000 % WINDOW_MS); // a minute boundary

  it("stay the same within a minute and change at the boundary", () => {
    const first = currentPin(rooms, "a", t0).code;
    expect(currentPin(rooms, "a", t0 + 59_999).code).toBe(first);
    expect(currentPin(rooms, "a", t0 + 60_000).code).not.toBe(first);
    expect(currentPin(rooms, "a", t0 + 30_000).changesAt).toBe(t0 + 60_000);
  });

  it("are accepted only in their own minute; the previous minute's code is known as just expired", () => {
    const code = currentPin(rooms, "a", t0 + 59_000).code!;
    expect(roomForCode(rooms, code, t0)).toBe("a");
    expect(roomForCode(rooms, code, t0 + 59_999)).toBe("a");
    expect(roomForCode(rooms, code, t0 + 60_000)).toBeUndefined(); // the next minute: gone
    expect(roomForExpiredCode(rooms, code, t0 + 60_000)).toBe("a"); // "that code just changed"
    expect(roomForExpiredCode(rooms, code, t0 + 120_000)).toBeUndefined();
  });

  it("differ per room and stop working when the secret is replaced (New link)", () => {
    const a = currentPin(rooms, "a", t0).code!;
    expect(currentPin(rooms, "b", t0).code).not.toBe(a);
    const renewed = [{ id: "a", pairing_secret: newPairingSecret() }, rooms[1]!];
    expect(roomForCode(renewed, a, t0)).not.toBe("a");
  });

  it("are unique per minute with many rooms, and cheap (one pass per minute, cached)", () => {
    // 3,000 rooms in 923,521 codes: several natural clashes per minute, resolved with variants.
    const many = Array.from({ length: 3000 }, (_, i) => ({ id: `r${String(i).padStart(5, "0")}`, pairing_secret: `secret-${i}` }));
    const w = windowOf(t0);
    const started = performance.now();
    for (let k = 0; k < 5; k++) {
      const now = codesFor(many, w + k);
      expect(now.size).toBe(many.length);
      expect(new Set(now.values()).size).toBe(many.length);
      // lookups reuse the minute's assignment
      for (const [room, code] of [...now].slice(0, 50)) expect(roomForCode(many, code, (w + k) * WINDOW_MS)).toBe(room);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("PairGuard", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  it("allows 10 wrong codes a minute per address", () => {
    const g = new PairGuard(10, 30, 60_000);
    for (let i = 0; i < 10; i++) {
      expect(g.mayTry("1.1.1.1", "m")).toBe(true);
      g.wrong("1.1.1.1", "m");
    }
    expect(g.mayTry("1.1.1.1", "m")).toBe(false);
    expect(g.mayTry("2.2.2.2", "m")).toBe(true);
    vi.advanceTimersByTime(60_001);
    expect(g.mayTry("1.1.1.1", "m")).toBe(true);
  });

  it("locks a channel for 60 s after 30 wrong codes from many addresses; clean addresses still pair", () => {
    const g = new PairGuard(10, 30, 60_000);
    for (let i = 0; i < 30; i++) {
      expect(g.mayTry(`10.0.0.${i}`, "m")).toBe(true);
      g.wrong(`10.0.0.${i}`, "m");
    }
    expect(g.channelLocked("m")).toBe(true);
    // Guessers are shut out of this channel, other channels are not affected.
    expect(g.mayTry("10.0.0.1", "m")).toBe(false);
    expect(g.mayTry("10.0.0.1", "other")).toBe(true);
    // A phone with no wrong code (QR scan, link) may still try; one wrong code shuts it out as well.
    expect(g.mayTry("192.0.2.7", "m")).toBe(true);
    g.wrong("192.0.2.7", "m");
    expect(g.mayTry("192.0.2.7", "m")).toBe(false);
    vi.advanceTimersByTime(59_000);
    expect(g.channelLocked("m")).toBe(true);
    vi.advanceTimersByTime(1_001);
    expect(g.channelLocked("m")).toBe(false);
    expect(g.mayTry("10.0.0.1", "m")).toBe(true);
  });
});

describe("client address", () => {
  const app = (trust: boolean) => {
    const a = new Hono();
    a.get("/", (c) => c.text(clientIp(c, trust)));
    return a;
  };
  it("behind Cloudflare uses CF-Connecting-IP, not the proxy hops in X-Forwarded-For", async () => {
    const res = await app(true).request("/", {
      headers: { "cf-connecting-ip": "198.51.100.9", "x-forwarded-for": "198.51.100.9, 172.68.1.1, 10.244.0.5" },
    });
    expect(await res.text()).toBe("198.51.100.9");
  });
  it("without Cloudflare takes the first X-Forwarded-For address", async () => {
    const res = await app(true).request("/", { headers: { "x-forwarded-for": "203.0.113.4, 10.244.0.5" } });
    expect(await res.text()).toBe("203.0.113.4");
  });
  it("ignores the headers when the proxy is not trusted", async () => {
    const res = await app(false).request("/", { headers: { "cf-connecting-ip": "198.51.100.9" } });
    expect(await res.text()).not.toBe("198.51.100.9");
  });
});

const roomA = { id: "m1", code: "lounge", name: "Lounge", pairing_secret: "1".repeat(64), epoch: 1 };
const roomB = { id: "m2", code: "hall", name: "Hall", pairing_secret: "2".repeat(64), epoch: 1 };
const fakeDb = (rooms: (typeof roomA)[]) =>
  ({
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("select id, pairing_secret from rooms")) return { rows: rooms, rowCount: rooms.length };
      if (sql.includes("from rooms where code = $1")) {
        const rows = rooms.filter((r) => r.code === params[0]);
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("from rooms where id = $1")) {
        const rows = rooms.filter((r) => r.id === params[0]);
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 1 };
    },
  }) as unknown as Db;
const codeNow = (roomId: string, now = Date.now()) => currentPin([roomA, roomB], roomId, now).code!;

describe("POST /api/channels/:code/pair", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  const db = fakeDb([roomA, roomB]);
  const routes = () =>
    viewerRoutes({ cfg: loadConfig(env), db, relay: {} as Deps["relay"], live: {} as Deps["live"], signer: new Signer("s".repeat(32)) });
  const pair = (app: Hono, ip: string, code: string) =>
    app.request("/api/channels/lounge/pair", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ code }),
    });

  it("pairs with the right code and refuses a wrong one, or another room's", async () => {
    const app = routes();
    expect((await pair(app, "198.51.100.1", codeNow("m1").toLowerCase())).status).toBe(200);
    expect((await pair(app, "198.51.100.1", "AAAA")).status).toBe(401);
    expect((await pair(app, "198.51.100.1", codeNow("m2"))).status).toBe(401);
  });

  it("refuses the previous minute's code and says it just changed", async () => {
    const app = routes();
    const shown = codeNow("m1");
    vi.setSystemTime(Date.now() + 60_000);
    const res = await pair(app, "198.51.100.2", shown);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "code_changed" });
    expect((await pair(app, "198.51.100.2", codeNow("m1"))).status).toBe(200);
  });

  it("locks the channel's code entry after 30 wrong codes from different addresses; the QR link still pairs", async () => {
    const app = routes();
    for (let i = 0; i < 30; i++) expect((await pair(app, `203.0.113.${i}`, "AAAA")).status).toBe(401);
    // A guesser from a fresh address gets one try, then is refused.
    expect((await pair(app, "198.51.100.50", "BBBB")).status).toBe(401);
    expect((await pair(app, "198.51.100.50", "CCCC")).status).toBe(429);
    expect((await pair(app, "203.0.113.3", codeNow("m1"))).status).toBe(429);
    // A phone scanning the QR (right code, no wrong ones) is not affected.
    expect((await pair(app, "198.51.100.77", codeNow("m1"))).status).toBe(200);
    vi.setSystemTime(1_000_000 + 61_000);
    expect((await pair(app, "203.0.113.3", codeNow("m1"))).status).toBe(200);
  });
});

describe("POST /api/pair (start page: PIN only)", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  const db = fakeDb([roomA, roomB]);
  const routes = () =>
    viewerRoutes({ cfg: loadConfig(env), db, relay: {} as Deps["relay"], live: {} as Deps["live"], signer: new Signer("s".repeat(32)) });
  const pin = (app: Hono, ip: string, code: string) =>
    app.request("/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ code }),
    });

  it("finds the channel by its PIN, pairs it and names it", async () => {
    const app = routes();
    const res = await pin(app, "198.51.100.1", codeNow("m1").toLowerCase());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, channel: { code: "lounge", name: "Lounge" } });
    expect(res.headers.get("set-cookie")).toContain("rc_v_lounge=");
    const hall = await pin(app, "198.51.100.1", codeNow("m2"));
    expect(await hall.json()).toMatchObject({ channel: { code: "hall" } });
    expect((await pin(app, "198.51.100.1", "AAAA")).status).toBe(401);
  });

  it("pauses after 30 wrong PINs a minute across all addresses; addresses without wrong PINs still get in", async () => {
    const app = routes();
    for (let i = 0; i < 30; i++) expect((await pin(app, `203.0.113.${i}`, "AAAA")).status).toBe(401);
    expect((await pin(app, "203.0.113.5", codeNow("m1"))).status).toBe(429);
    // A fresh guesser gets one try, then is refused.
    expect((await pin(app, "198.51.100.60", "BBBB")).status).toBe(401);
    expect((await pin(app, "198.51.100.60", codeNow("m1"))).status).toBe(429);
    // Someone typing the right PIN with no wrong ones is not affected.
    expect((await pin(app, "198.51.100.77", codeNow("m1"))).status).toBe(200);
    vi.setSystemTime(1_000_000 + 61_000);
    expect((await pin(app, "203.0.113.5", codeNow("m1"))).status).toBe(200);
  });

  it("per address: 10 wrong PINs a minute", async () => {
    const app = routes();
    for (let i = 0; i < 10; i++) expect((await pin(app, "192.0.2.9", "AAAA")).status).toBe(401);
    expect((await pin(app, "192.0.2.9", codeNow("m1"))).status).toBe(429);
  });
});
