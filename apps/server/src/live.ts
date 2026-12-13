import { EventEmitter } from "node:events";
import type { Db, RoomRow, Source } from "./db.ts";
import type { PathState, Relay } from "./mediamtx.ts";

export interface SourceState {
  online: boolean;
  viewers: number;
}

export interface RoomLive {
  slug: string;
  /** what the admin selected */
  selected: Source;
  /** what viewers should play right now (selected, or the other one when failover kicks in) */
  effective: Source;
  open: boolean;
  epoch: number;
  sources: Record<Source, SourceState>;
  viewers: number;
}

/** Picks the source viewers play: the selected one, or with failover the other one while the selected is offline. */
export function effectiveSource(selected: Source, failover: boolean, online: Record<Source, boolean>): Source {
  if (online[selected] || !failover) return selected;
  const other: Source = selected === "laptop" ? "pc" : "laptop";
  return online[other] ? other : selected;
}

export function computeLive(room: Pick<RoomRow, "slug" | "live_source" | "failover" | "is_open" | "epoch">, paths: Map<string, PathState>): RoomLive {
  const st = (s: Source): SourceState => {
    const p = paths.get(`${room.slug}/${s}`);
    return { online: Boolean(p?.ready), viewers: p?.readerCount ?? 0 };
  };
  const sources = { laptop: st("laptop"), pc: st("pc") };
  return {
    slug: room.slug,
    selected: room.live_source,
    effective: effectiveSource(room.live_source, room.failover, { laptop: sources.laptop.online, pc: sources.pc.online }),
    open: room.is_open,
    epoch: room.epoch,
    sources,
    viewers: sources.laptop.viewers + sources.pc.viewers,
  };
}

const key = (l: RoomLive) => `${l.selected}|${l.effective}|${l.open}|${l.epoch}|${l.sources.laptop.online}|${l.sources.pc.online}`;

/**
 * Polls the relay and the rooms table once a second and emits "room:<slug>" when what viewers should play changes.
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

  all(): RoomLive[] {
    return [...this.#rooms.values()];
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
        await this.db.query<RoomRow>("select slug, live_source, failover, is_open, epoch from rooms")
      ).rows;
      let paths = new Map<string, PathState>();
      try {
        paths = await this.relay.paths();
        this.#relayOk = true;
      } catch {
        this.#relayOk = false;
      }
      const seen = new Set<string>();
      for (const room of rooms) {
        seen.add(room.slug);
        const next = computeLive(room, paths);
        const prev = this.#rooms.get(room.slug);
        this.#rooms.set(room.slug, next);
        if (!prev || key(prev) !== key(next)) this.emit(`room:${room.slug}`, next);
      }
      for (const slug of this.#rooms.keys()) if (!seen.has(slug)) this.#rooms.delete(slug);
    } finally {
      this.#running = false;
    }
  }
}
