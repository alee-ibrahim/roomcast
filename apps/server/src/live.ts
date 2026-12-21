import { EventEmitter } from "node:events";
import type { Db } from "./db.ts";
import { type LkRoomPresence, type Publisher, type Relay, lkRoom } from "./livekit.ts";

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
 * Picks what each room shows: the machine that most recently started sharing into it, or nothing. "Most recently"
 * is the server's own record of when each machine's publish was accepted (`publishedAt`, ms; the same on every
 * replica), then LiveKit's join time (whole seconds), then the code: a strict order, so the choice cannot flip
 * between two live publishers from one poll to the next.
 */
export function computeChannels(
  rooms: RoomInput[],
  presence: Map<string, LkRoomPresence>,
  publishedAt: Map<string, number> = new Map(),
): Map<string, ChannelLive> {
  const out = new Map<string, ChannelLive>();
  const started = (x: { code: string; joinedAt: number }) => publishedAt.get(x.code) ?? x.joinedAt * 1000;
  for (const r of rooms) {
    const room = lkRoom(r.code);
    const p = presence.get(room);
    // One entry per machine (LiveKit can briefly list two participants for one identity while a session is replaced).
    const byCode = new Map<string, Publisher>();
    for (const x of p?.publishers ?? []) {
      const seen = byCode.get(x.code);
      if (!seen || x.joinedAt > seen.joinedAt) byCode.set(x.code, x);
    }
    const pubs = [...byCode.values()].sort(
      (a, b) => started(b) - started(a) || b.joinedAt - a.joinedAt || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0),
    );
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
      const publishedAt = new Map(
        (
          await this.db.query<{ code: string; published_at: Date | null }>(
            "select code, published_at from machines where revoked_at is null and published_at is not null",
          )
        ).rows.map((x) => [x.code, new Date(x.published_at!).getTime()]),
      );
      let presence = new Map<string, LkRoomPresence>();
      try {
        presence = await this.relay.presence();
        this.#relayOk = true;
      } catch {
        this.#relayOk = false;
      }
      const next = computeChannels(rooms, presence, publishedAt);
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
