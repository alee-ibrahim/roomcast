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
