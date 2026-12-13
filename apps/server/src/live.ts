import { EventEmitter } from "node:events";
import type { Db } from "./db.ts";
import { type LkRoomPresence, type Publisher, type Relay, lkRoom } from "./livekit.ts";

/** What a channel (/s/<code>) shows right now. */
export interface ChannelLive {
  code: string;
  /** code of the machine on screen (the owner, or a machine taking over), null when nothing is live */
  source: string | null;
  /** LiveKit room the viewer joins to see `source` */
  room: string;
  online: boolean;
  /** live machines that take this channel over (publish_into = this machine) */
  takeover: boolean;
  viewers: number;
  layers: number;
  epoch: number;
}

export interface MachineInput {
  id: string;
  code: string;
  publish_into_code: string | null;
  epoch: number;
}

/**
 * Picks what each channel shows:
 *  - a live machine that takes this channel over (publish_into), the most recently started one if several;
 *  - else the channel's own machine if it is live (it publishes into its own room, or into the room it takes over);
 *  - else nothing (offline).
 */
export function computeChannels(machines: MachineInput[], presence: Map<string, LkRoomPresence>): Map<string, ChannelLive> {
  const live = new Map<string, Publisher & { room: string }>();
  for (const [room, p] of presence) for (const pub of p.publishers) live.set(pub.code, { ...pub, room });
  const out = new Map<string, ChannelLive>();
  for (const m of machines) {
    const takers = machines
      .filter((x) => x.publish_into_code === m.code && live.has(x.code))
      .map((x) => live.get(x.code)!)
      .sort((a, b) => b.joinedAt - a.joinedAt);
    const own = live.get(m.code);
    const shown = takers[0] ?? own ?? null;
    const room = shown ? shown.room : lkRoom(m.publish_into_code ?? m.code);
    out.set(m.code, {
      code: m.code,
      source: shown?.code ?? null,
      room,
      online: Boolean(shown),
      takeover: Boolean(takers[0]),
      viewers: presence.get(room)?.viewers.get(m.code) ?? 0,
      layers: shown?.layers ?? 0,
      epoch: m.epoch,
    });
  }
  return out;
}

const key = (c: ChannelLive) => `${c.source}|${c.room}|${c.online}|${c.epoch}`;

/**
 * Polls LiveKit and the machines table once a second and emits "ch:<code>" when what a channel shows changes.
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

  /** Viewers currently watching a machine (in any channel showing it). */
  watching(code: string): number {
    let n = 0;
    for (const c of this.#channels.values()) if (c.source === code) n += c.viewers;
    return n;
  }

  /** Is this machine on screen in its own or its takeover channel? */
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
      const machines = (
        await this.db.query<MachineInput>(
          `select m.id, m.code, t.code as publish_into_code, m.epoch
             from machines m left join machines t on t.id = m.publish_into and t.revoked_at is null
            where m.revoked_at is null order by m.name`,
        )
      ).rows;
      let presence = new Map<string, LkRoomPresence>();
      try {
        presence = await this.relay.presence();
        this.#relayOk = true;
      } catch {
        this.#relayOk = false;
      }
      const next = computeChannels(machines, presence);
      const active: string[] = [];
      for (const m of machines) {
        const c = next.get(m.code)!;
        if (c.online) active.push(m.id);
        const prev = this.#channels.get(m.code);
        if (!prev || key(prev) !== key(c)) this.emit(`ch:${m.code}`, c);
      }
      this.#channels = next;
      if (active.length) await this.db.query("update machines set last_active_at = now() where id = any($1::uuid[])", [active]);
    } finally {
      this.#running = false;
    }
  }
}
