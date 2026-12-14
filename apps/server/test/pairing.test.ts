import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newPairingCode, normalizePairingCode } from "../src/channels.ts";
import { loadConfig } from "../src/config.ts";
import { type Deps, PairGuard, clientIp } from "../src/context.ts";
import type { Db } from "../src/db.ts";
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
    for (let i = 0; i < 200; i++) expect(newPairingCode()).toMatch(/^[2-9A-HJKMNP-Z]{4}$/);
  });
  it("accept 4-character codes and the older 6-character ones", () => {
    expect(normalizePairingCode("7kph")).toBe("7KPH");
    expect(normalizePairingCode("7k-ph 3d")).toBe("7KPH3D");
    expect(normalizePairingCode("7KP")).toBeNull();
    expect(normalizePairingCode("7KPH3")).toBeNull();
    expect(normalizePairingCode("7KPI")).toBeNull();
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

describe("POST /api/channels/:code/pair", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  const machine = { id: "m1", code: "lounge", pairing_code: "7KPH", epoch: 1, revoked_at: null };
  const db = {
    query: async (sql: string) =>
      sql.includes("from rooms") ? { rows: [machine], rowCount: 1 } : { rows: [], rowCount: 1 },
  } as unknown as Db;
  const routes = () =>
    viewerRoutes({ cfg: loadConfig(env), db, relay: {} as Deps["relay"], live: {} as Deps["live"], signer: new Signer("s".repeat(32)) });
  const pair = (app: Hono, ip: string, code: string) =>
    app.request("/api/channels/lounge/pair", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ code }),
    });

  it("pairs with the right code and refuses a wrong one", async () => {
    const app = routes();
    expect((await pair(app, "198.51.100.1", "7kph")).status).toBe(200);
    expect((await pair(app, "198.51.100.1", "AAAA")).status).toBe(401);
  });

  it("locks the channel's code entry after 30 wrong codes from different addresses; the QR link still pairs", async () => {
    const app = routes();
    for (let i = 0; i < 30; i++) expect((await pair(app, `203.0.113.${i}`, "AAAA")).status).toBe(401);
    // A guesser from a fresh address gets one try, then is refused.
    expect((await pair(app, "198.51.100.50", "BBBB")).status).toBe(401);
    expect((await pair(app, "198.51.100.50", "CCCC")).status).toBe(429);
    expect((await pair(app, "203.0.113.3", "7KPH")).status).toBe(429);
    // A phone scanning the QR (right code, no wrong ones) is not affected.
    expect((await pair(app, "198.51.100.77", "7KPH")).status).toBe(200);
    vi.setSystemTime(1_000_000 + 61_000);
    expect((await pair(app, "203.0.113.3", "7KPH")).status).toBe(200);
  });
});

describe("POST /api/pair (start page: PIN only)", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  const machines = [
    { id: "m1", code: "lounge", name: "Lounge", pairing_code: "7KPH", epoch: 1, revoked_at: null },
    { id: "m2", code: "hall", name: "Hall", pairing_code: "Q4XN8W", epoch: 1, revoked_at: null },
  ];
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("from rooms where pairing_code = $1")) {
        const rows = machines.filter((m) => m.pairing_code === params[0]);
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Db;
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
    const res = await pin(app, "198.51.100.1", "7kph");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, channel: { code: "lounge", name: "Lounge" } });
    expect(res.headers.get("set-cookie")).toContain("rc_v_lounge=");
    // Older 6-character codes work too.
    expect((await pin(app, "198.51.100.1", "q4xn8w")).status).toBe(200);
    expect((await pin(app, "198.51.100.1", "AAAA")).status).toBe(401);
  });

  it("pauses after 30 wrong PINs a minute across all addresses; addresses without wrong PINs still get in", async () => {
    const app = routes();
    for (let i = 0; i < 30; i++) expect((await pin(app, `203.0.113.${i}`, "AAAA")).status).toBe(401);
    expect((await pin(app, "203.0.113.5", "7KPH")).status).toBe(429);
    // A fresh guesser gets one try, then is refused.
    expect((await pin(app, "198.51.100.60", "BBBB")).status).toBe(401);
    expect((await pin(app, "198.51.100.60", "7KPH")).status).toBe(429);
    // Someone typing the right PIN with no wrong ones is not affected.
    expect((await pin(app, "198.51.100.77", "7KPH")).status).toBe(200);
    vi.setSystemTime(1_000_000 + 61_000);
    expect((await pin(app, "203.0.113.5", "7KPH")).status).toBe(200);
  });

  it("per address: 10 wrong PINs a minute", async () => {
    const app = routes();
    for (let i = 0; i < 10; i++) expect((await pin(app, "192.0.2.9", "AAAA")).status).toBe(401);
    expect((await pin(app, "192.0.2.9", "7KPH")).status).toBe(429);
  });
});
