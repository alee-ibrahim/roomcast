import { SignJWT } from "jose";
import type { Config } from "./config.ts";

/**
 * LiveKit naming:
 *  - LiveKit room `c-<code>`: the room a machine's channel lives in. A machine publishes into its own room, or into
 *    the room of the machine it takes over (publish_into).
 *  - publisher identity `src-<code>`; viewer identity `v-<channel code>.<viewer id>` (hidden subscribers).
 */
export const lkRoom = (code: string) => `c-${code}`;
export const sourceIdentity = (code: string) => `src-${code}`;
export const viewerIdentity = (channel: string, viewerId: string) => `v-${channel}.${viewerId}`;

export interface Publisher {
  code: string;
  layers: number;
  /** unix seconds the publisher joined (takeover: most recent wins) */
  joinedAt: number;
}

export interface LkRoomPresence {
  publishers: Publisher[];
  /** viewers per channel code */
  viewers: Map<string, number>;
}

export interface Relay {
  /** Every active LiveKit room with its publishers and viewers. */
  presence(): Promise<Map<string, LkRoomPresence>>;
  removeParticipant(room: string, identity: string): Promise<void>;
  listIdentities(room: string): Promise<string[]>;
  /** Forwards a WHIP request to LiveKit's /whip/v1 endpoint. */
  forward(method: string, path: string, init: { body?: string; headers: Record<string, string> }): Promise<Response>;
  token(grant: TokenGrant): Promise<string>;
}

export interface TokenGrant {
  identity: string;
  room: string;
  name?: string;
  publish?: boolean;
  subscribe?: boolean;
  hidden?: boolean;
  ttlSeconds: number;
}

interface LkTrack {
  type?: string | number;
  muted?: boolean;
  layers?: unknown[];
}
interface LkParticipant {
  identity?: string;
  joinedAt?: string | number;
  tracks?: LkTrack[];
}
interface LkRoomInfo {
  name?: string;
  numParticipants?: number;
  num_participants?: number;
}

export class LiveKit implements Relay {
  readonly #url: string;
  readonly #key: string;
  readonly #secret: Uint8Array;

  constructor(cfg: Config) {
    this.#url = cfg.LIVEKIT_URL.replace(/\/+$/, "");
    this.#key = cfg.LIVEKIT_API_KEY;
    this.#secret = new TextEncoder().encode(cfg.LIVEKIT_API_SECRET);
  }

  token(g: TokenGrant): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      name: g.name ?? g.identity,
      video: {
        room: g.room,
        roomJoin: true,
        canPublish: Boolean(g.publish),
        canPublishData: false,
        canSubscribe: Boolean(g.subscribe),
        hidden: Boolean(g.hidden),
      },
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(this.#key)
      .setSubject(g.identity)
      .setNotBefore(now - 10)
      .setExpirationTime(now + g.ttlSeconds)
      .sign(this.#secret);
  }

  async #adminToken(room?: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ video: { ...(room ? { room } : {}), roomAdmin: true, roomList: true } })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(this.#key)
      .setSubject("roomcast-server")
      .setNotBefore(now - 10)
      .setExpirationTime(now + 60)
      .sign(this.#secret);
  }

  async #twirp<T>(method: string, room: string | undefined, body: unknown): Promise<T> {
    const res = await fetch(`${this.#url}/twirp/livekit.RoomService/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await this.#adminToken(room)}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    if (res.status === 404) return {} as T;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (/not.?found|does not exist/i.test(text)) return {} as T;
      throw new Error(`LiveKit ${method}: HTTP ${res.status} ${text.slice(0, 120)}`);
    }
    return (await res.json()) as T;
  }

  async listIdentities(room: string): Promise<string[]> {
    const r = await this.#twirp<{ participants?: LkParticipant[] }>("ListParticipants", room, { room });
    return (r.participants ?? []).map((p) => p.identity ?? "");
  }

  async presence(): Promise<Map<string, LkRoomPresence>> {
    const rooms = (await this.#twirp<{ rooms?: LkRoomInfo[] }>("ListRooms", undefined, {})).rooms ?? [];
    const out = new Map<string, LkRoomPresence>();
    await Promise.all(
      rooms
        .filter((r) => r.name?.startsWith("c-") && (r.numParticipants ?? r.num_participants ?? 1) > 0)
        .map(async (r) => {
          const ps = await this.#twirp<{ participants?: LkParticipant[] }>("ListParticipants", r.name, { room: r.name });
          out.set(r.name!, summarize(ps.participants ?? []));
        }),
    );
    return out;
  }

  async removeParticipant(room: string, identity: string): Promise<void> {
    await this.#twirp("RemoveParticipant", room, { room, identity });
  }

  forward(method: string, path: string, init: { body?: string; headers: Record<string, string> }): Promise<Response> {
    return fetch(`${this.#url}${path}`, {
      method,
      body: init.body,
      headers: init.headers,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
  }
}

const isVideo = (t: LkTrack) => t.type === "VIDEO" || t.type === 1;

export function summarize(ps: LkParticipant[]): LkRoomPresence {
  const publishers: Publisher[] = [];
  const viewers = new Map<string, number>();
  for (const p of ps) {
    const id = p.identity ?? "";
    if (id.startsWith("v-")) {
      const channel = id.slice(2).split(".")[0] ?? "";
      viewers.set(channel, (viewers.get(channel) ?? 0) + 1);
    } else if (id.startsWith("src-")) {
      const video = (p.tracks ?? []).find((t) => isVideo(t) && !t.muted);
      if (video) publishers.push({ code: id.slice(4), layers: video.layers?.length ?? 1, joinedAt: Number(p.joinedAt ?? 0) });
    }
  }
  return { publishers, viewers };
}

/** Fake relay for demos/screenshots: a fixed set of machines is "live", no media. */
export class DemoRelay implements Relay {
  constructor(private readonly live: () => Promise<{ code: string; home: string; viewers: number }[]>) {}
  async presence(): Promise<Map<string, LkRoomPresence>> {
    const out = new Map<string, LkRoomPresence>();
    for (const m of await this.live()) {
      const room = lkRoom(m.home);
      const p: LkRoomPresence = out.get(room) ?? { publishers: [], viewers: new Map<string, number>() };
      p.publishers.push({ code: m.code, layers: 2, joinedAt: m.home === m.code ? 1 : 2 });
      p.viewers.set(m.home, (p.viewers.get(m.home) ?? 0) + m.viewers);
      out.set(room, p);
    }
    return out;
  }
  async removeParticipant(): Promise<void> {}
  async listIdentities(): Promise<string[]> {
    return [];
  }
  async forward(): Promise<Response> {
    return new Response("demo mode: no relay", { status: 503 });
  }
  token(): Promise<string> {
    return Promise.resolve("demo");
  }
}
