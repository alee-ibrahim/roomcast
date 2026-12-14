import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export type Db = pg.Pool;

export function createDb(url: string): Db {
  return new pg.Pool({ connectionString: url, max: 10 });
}

function migrationsDir(): string {
  if (process.env.MIGRATIONS_DIR) return process.env.MIGRATIONS_DIR;
  // src/db.ts and dist/index.mjs are both one level below the package root.
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
}

/** Applies migrations/*.sql in name order, each once, under an advisory lock (safe with several replicas). */
export async function migrate(db: Db): Promise<void> {
  const client = await db.connect();
  try {
    await client.query("select pg_advisory_lock(727274)");
    await client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    const done = new Set(
      (await client.query<{ name: string }>("select name from schema_migrations")).rows.map((r) => r.name),
    );
    const dir = migrationsDir();
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(path.join(dir, file), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [file]);
        await client.query("commit");
        console.log(`migration applied: ${file}`);
      } catch (err) {
        await client.query("rollback");
        throw err;
      }
    }
  } finally {
    await client.query("select pg_advisory_unlock(727274)").catch(() => undefined);
    client.release();
  }
}

export type Mode = "presenter" | "auto";

export interface SenderStats {
  status?: string;
  sharing?: string | null;
  cpuPct?: number | null;
  gpuEncodePct?: number | null;
  encodeMs?: number | null;
  fps?: number | null;
  layers?: { rid: string; width: number; height: number; kbps: number }[];
  encoder?: string | null;
  display?: string | null;
  droppedFrames?: number | null;
  /** connected screens (stable id, friendly name, size, position, primary) */
  screens?: SenderScreen[];
  /** id of the screen being shared */
  screen?: string | null;
  /** the chosen screen is not connected: sharing the primary instead */
  screenFallback?: boolean;
  /** following a slideshow to another screen */
  following?: boolean;
}

export interface SenderScreen {
  id: string;
  name: string;
  number: number;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
}

export interface MachineRow {
  id: string;
  code: string;
  name: string;
  mode: Mode;
  publish_into: string | null;
  token_hash: string;
  token_prefix: string;
  created_at: Date;
  last_seen_at: Date | null;
  last_ip: string | null;
  revoked_at: Date | null;
  epoch: number;
  display_key_hash: string | null;
  overlay_enabled: boolean;
  pairing_code: string | null;
  pairing_rotated_at: Date | null;
  version: string | null;
  update_channel: "stable" | "beta";
  update_hold: boolean;
  update_pin: string | null;
  update_idle_minutes: number | null;
  update_window: string | null;
  screen_id: string | null;
  stats: SenderStats | null;
  stats_at: Date | null;
}

export interface ViewerSessionRow {
  id: string;
  machine_id: string;
  epoch: number;
  created_at: Date;
  revoked_at: Date | null;
  ip: string | null;
  user_agent: string | null;
  last_seen_at: Date | null;
}

export interface ViewerStats {
  latencyMs?: number | null;
  rttMs?: number | null;
  /** direct (LAN) or relay (TURN) */
  route?: "direct" | "relay" | null;
  jitterMs?: number | null;
  lossPct?: number | null;
  fps?: number | null;
  kbps?: number | null;
  jitterBufferMs?: number | null;
  framesDropped?: number | null;
  freezes?: number | null;
  reconnects?: number | null;
  startupMs?: number | null;
  width?: number | null;
  height?: number | null;
  codec?: string | null;
  layer?: string | null;
  source?: string | null;
}

export interface ViewerStatsRow {
  id: string;
  machine_id: string;
  session_id: string | null;
  ip: string | null;
  user_agent: string | null;
  first_seen_at: Date;
  last_seen_at: Date;
  stats: ViewerStats;
}
