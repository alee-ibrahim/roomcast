import { EventEmitter } from "node:events";
import type { Db } from "./db.ts";
import { type LkRoomPresence, type Relay, lkRoom } from "./livekit.ts";

/** What a room (/s/<code>) shows right now. */
export interface ChannelLive {
  /** room code */
  code: string;
  /** code of the machine on screen, null when nothing is live */
  source: string | null;
  /** LiveKit room the viewer joins (always the room's own, c-<code>) */
  room: string;
  online: boolean;
  /** live machines sharing into this room (the most recent one is shown) */
  sharing: string[];
  viewers: number;
  layers: number;
  epoch: number;
}

export interface RoomInput {
  id: string;
  code: string;
  epoch: number;
}

/**
 * Picks what each room shows: the machine that most recently started sharing into it (others stay connected and take
 * over again when it stops), or nothing.
 */
export function computeChannels(rooms: RoomInput[], presence: Map<string, LkRoomPresence>): Map<string, ChannelLive> {
  const out = new Map<string, ChannelLive>();
  for (const r of rooms) {
    const room = lkRoom(r.code);
    const p = presence.get(room);
    const pubs = [...(p?.publishers ?? [])].sort((a, b) => b.joinedAt - a.joinedAt);
    const shown = pubs[0] ?? null;
    out.set(r.code, {
      code: r.code,
      source: shown?.code ?? null,
      room,
      online: Boolean(shown),
      sharing: pubs.map((x) => x.code),
      viewers: p?.viewers.get(r.code) ?? 0,
      layers: shown?.layers ?? 0,
      epoch: r.epoch,
    });
  }
  return out;
}

const key = (c: ChannelLive) => `${c.source}|${c.room}|${c.online}|${c.epoch}`;

/**
 * Polls LiveKit and the machines table once a second and emits "ch:<code>" when what a room shows changes.
 * Every replica runs its own loop from the same sources of truth, so no cross-replica messaging is needed.
 */
export class LiveState extends EventEmitter {
  #channels = new Map<string, ChannelLive>();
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

  get(code: string): ChannelLive | undefined {
    return this.#channels.get(code);
  }

  /** Viewers currently watching a machine (in the room showing it). */
  watching(code: string): number {
    let n = 0;
    for (const c of this.#channels.values()) if (c.source === code) n += c.viewers;
    return n;
  }

  /** Is this machine on screen in some room? */
  isShown(code: string): boolean {
    for (const c of this.#channels.values()) if (c.source === code) return true;
    return false;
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
      const rooms = (await this.db.query<RoomInput>("select id, code, epoch from rooms order by name")).rows;
      let presence = new Map<string, LkRoomPresence>();
      try {
        presence = await this.relay.presence();
        this.#relayOk = true;
      } catch {
        this.#relayOk = false;
      }
      const next = computeChannels(rooms, presence);
      for (const r of rooms) {
        const c = next.get(r.code)!;
        const prev = this.#channels.get(r.code);
        if (!prev || key(prev) !== key(c)) this.emit(`ch:${r.code}`, c);
      }
      this.#channels = next;
    } finally {
      this.#running = false;
    }
  }
}
