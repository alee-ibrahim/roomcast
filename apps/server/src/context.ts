import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import type { IceSource } from "./ice.ts";
import type { LiveState } from "./live.ts";
import type { Relay } from "./livekit.ts";
import type { AdminClaims, Signer } from "./tokens.ts";

export interface Deps {
  cfg: Config;
  db: Db;
  relay: Relay;
  live: LiveState;
  signer: Signer;
  /** TURN servers and media NAT addresses for viewers (optional: tests and demo mode have none) */
  ice?: IceSource;
}

export type AppEnv = { Variables: { admin: AdminClaims } };

export function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const cf = c.req.header("cf-connecting-ip");
    if (cf) return cf.trim();
    const xff = c.req.header("x-forwarded-for");
    if (xff) return xff.split(",")[0]!.trim();
  }
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** Fixed-window in-memory rate limiter (per process). */
export class RateLimiter {
  #hits = new Map<string, { n: number; reset: number }>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string): boolean {
    const now = Date.now();
    const e = this.#hits.get(key);
    if (!e || e.reset <= now) {
      if (this.#hits.size > 50_000) this.#hits.clear();
      this.#hits.set(key, { n: 1, reset: now + this.windowMs });
      return true;
    }
    e.n++;
    return e.n <= this.limit;
  }

  /** True while `key` is over the limit; does not count as a hit (pair with `allow` to record only failures). */
  blocked(key: string): boolean {
    const e = this.#hits.get(key);
    return !!e && e.reset > Date.now() && e.n >= this.limit;
  }

  /** Hits for `key` in its current window (0 when none). */
  count(key: string): number {
    const e = this.#hits.get(key);
    return e && e.reset > Date.now() ? e.n : 0;
  }
}

/**
 * Wrong pairing codes. Per address: `perAddress` a minute. Per channel, across all addresses: after `perChannel`
 * wrong codes within a minute the channel's code entry is locked for `lockMs`. While locked, only an address with no
 * wrong code of its own in the last minute may try (a phone scanning the QR or opening the link still pairs); its
 * first wrong code shuts it out too. So a guesser spread over many addresses gets one try per address per lock.
 */
export class PairGuard {
  readonly #address: RateLimiter;
  readonly #channel = new Map<string, { n: number; reset: number; lockedUntil: number }>();

  constructor(
    perAddress = 10,
    private readonly perChannel = 30,
    private readonly lockMs = 60_000,
  ) {
    this.#address = new RateLimiter(perAddress, 60_000);
  }

  /** May this address try a code for this channel right now? (`channel` null: unknown channel.) */
  mayTry(ip: string, channel: string | null): boolean {
    if (this.#address.blocked(ip)) return false;
    if (channel !== null && this.channelLocked(channel) && this.#address.count(ip) > 0) return false;
    return true;
  }

  channelLocked(channel: string): boolean {
    return (this.#channel.get(channel)?.lockedUntil ?? 0) > Date.now();
  }

  /** Records a wrong code (or a code for an unknown channel when `channel` is null). */
  wrong(ip: string, channel: string | null) {
    this.#address.allow(ip);
    if (channel === null) return;
    const now = Date.now();
    let e = this.#channel.get(channel);
    if (!e || e.reset <= now) {
      if (this.#channel.size > 10_000) this.#channel.clear();
      e = { n: 0, reset: now + 60_000, lockedUntil: e?.lockedUntil ?? 0 };
      this.#channel.set(channel, e);
    }
    e.n++;
    if (e.n >= this.perChannel) {
      e.lockedUntil = now + this.lockMs;
      e.n = 0;
      e.reset = now + 60_000;
    }
  }
}

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;

export async function audit(db: Db, actor: string, action: string, machineId: string | null, detail?: unknown) {
  await db
    .query("insert into audit_log (actor, action, machine_id, detail) values ($1, $2, $3, $4)", [
      actor,
      action,
      machineId,
      detail === undefined ? null : JSON.stringify(detail),
    ])
    .catch((err: unknown) => console.error("audit insert failed", err));
}
