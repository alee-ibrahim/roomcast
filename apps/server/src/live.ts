import { EventEmitter } from "node:events";
import type { Db, Source, SourceMode } from "./db.ts";
import type { RoomPresence, Relay } from "./livekit.ts";

export interface SourceState {
  online: boolean;
  layers: number;
}

export interface RoomLive {
  slug: string;
  /** auto, or a manual override from the admin */
  mode: SourceMode;
  /** what viewers play right now */
  effective: Source;
  epoch: number;
  sources: Record<Source, SourceState>;
  viewers: number;
  /** why the effective source was chosen (shown in the admin) */
  reason: string;
}

interface RoomInput {
  slug: string;
  live_source: SourceMode;
  auto_idle_minutes: number;
  epoch: number;
  /** last picture change of the room's laptop sender */
  laptop_changed_at: Date | null;
}

/**
 * Picks what phones show.
 * - manual laptop/pc: that source (or the other one while it is offline, so phones never sit on a dead source)
 * - auto: the laptop while it publishes (it only does while its wall output is connected), unless it has shown the
 *   same picture for `idleMinutes` and the PC is live; otherwise the PC.
 */
export function chooseSource(
  mode: SourceMode,
  online: Record<Source, boolean>,
  idleMinutes: number,
  laptopChangedAt: Date | null,
  now = Date.now(),
): { source: Source; reason: string } {
  if (mode !== "auto") {
    const other: Source = mode === "laptop" ? "pc" : "laptop";
    if (online[mode] || !online[other]) return { source: mode, reason: "manual" };
    return { source: other, reason: `manual ${mode} is offline` };
  }
  if (online.laptop) {
    const idle =
      idleMinutes > 0 && laptopChangedAt !== null && now - laptopChangedAt.getTime() > idleMinutes * 60_000;
    if (idle && online.pc) return { source: "pc", reason: `laptop picture unchanged for ${idleMinutes} min` };
    return { source: "laptop", reason: "laptop is connected" };
  }
  if (online.pc) return { source: "pc", reason: "laptop not connected" };
  return { source: "pc", reason: "nothing live" };
}

export function computeLive(room: RoomInput, presence: RoomPresence | undefined, now = Date.now()): RoomLive {
  const st = (s: Source): SourceState => ({
    online: Boolean(presence?.sources[s]),
    layers: presence?.sources[s]?.layers ?? 0,
  });
  const sources = { laptop: st("laptop"), pc: st("pc") };
  const pick = chooseSource(
    room.live_source,
    { laptop: sources.laptop.online, pc: sources.pc.online },
    room.auto_idle_minutes,
    room.laptop_changed_at,
    now,
  );
  return {
    slug: room.slug,
    mode: room.live_source,
    effective: pick.source,
    reason: pick.reason,
    epoch: room.epoch,
    sources,
    viewers: presence?.viewers ?? 0,
  };
}

const key = (l: RoomLive) => `${l.effective}|${l.epoch}|${l.sources.laptop.online}|${l.sources.pc.online}`;

/**
 * Polls LiveKit and the rooms table and emits "room:<slug>" when what viewers should play changes.
 * Every replica runs its own loop from the same sources of truth, so no cross-replica messaging is needed.
 */
export class LiveState extends EventEmitter {
  #rooms = new Map<string, RoomLive>();
  #relayOk = false;
  #timer: NodeJS.Timeout | undefined;
  #running = false;

  constructor(
    private readonly db: Db,
    private readonly relay: Relay,
  ) {
    super();
    this.setMaxListeners(0);
  }

  get relayOk() {
    return this.#relayOk;
  }

  get(slug: string): RoomLive | undefined {
    return this.#rooms.get(slug);
  }

  start(intervalMs = 1000) {
    const loop = async () => {
      await this.refresh().catch((err: unknown) => console.error("live state refresh failed", err));
      this.#timer = setTimeout(loop, intervalMs);
    };
    void loop();
  }

  stop() {
    clearTimeout(this.#timer);
  }

  async refresh(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      const rooms = (
        await this.db.query<RoomInput & { id: string }>(
          `select r.id, r.slug, r.live_source, r.auto_idle_minutes, r.epoch,
                  (select max(d.content_changed_at) from devices d
                    where d.room_id = r.id and d.source = 'laptop' and d.revoked_at is null) as laptop_changed_at
             from rooms r order by r.name`,
        )
      ).rows;
      let presence = new Map<string, RoomPresence>();
      try {
        presence = await this.relay.presence(rooms.map((r) => r.slug));
        this.#relayOk = true;
      } catch {
        this.#relayOk = false;
      }
      const seen = new Set<string>();
      const active: string[] = [];
      for (const room of rooms) {
        seen.add(room.slug);
        const next = computeLive(room, presence.get(room.slug));
        if (next.sources.laptop.online || next.sources.pc.online) active.push(room.id);
        const prev = this.#rooms.get(room.slug);
        this.#rooms.set(room.slug, next);
        if (!prev || key(prev) !== key(next)) this.emit(`room:${room.slug}`, next);
      }
      if (active.length) {
        await this.db.query("update rooms set last_active_at = now() where id = any($1::uuid[])", [active]);
      }
      for (const slug of this.#rooms.keys()) if (!seen.has(slug)) this.#rooms.delete(slug);
    } finally {
      this.#running = false;
    }
  }
}
