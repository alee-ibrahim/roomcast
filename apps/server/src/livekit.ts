import { SignJWT } from "jose";
import type { Config } from "./config.ts";
import type { Source } from "./db.ts";

/** What the relay knows about one room. */
export interface RoomPresence {
  /** sources publishing a video track, with the simulcast layers LiveKit sees */
  sources: Partial<Record<Source, { layers: number; width: number; height: number }>>;
  viewers: number;
}

export interface Relay {
  /** Presence for these room names (LiveKit room = roomcast slug). */
  presence(slugs: string[]): Promise<Map<string, RoomPresence>>;
  removeParticipant(slug: string, identity: string): Promise<void>;
  listIdentities(slug: string): Promise<string[]>;
  /** Forwards a WHIP request to LiveKit's /whip/v1 endpoint. */
  forward(method: string, path: string, init: { body?: string; headers: Record<string, string> }): Promise<Response>;
  /** Access token for one participant. */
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

export const SOURCE_IDENTITY: Record<Source, string> = { laptop: "src-laptop", pc: "src-pc" };
export const VIEWER_PREFIX = "v-";

interface LkTrack {
  type?: string | number;
  muted?: boolean;
  width?: number;
  height?: number;
  simulcast?: boolean;
  layers?: unknown[];
}
interface LkParticipant {
  identity?: string;
  tracks?: LkTrack[];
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

  async #adminToken(room: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ video: { room, roomAdmin: true, roomList: true } })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(this.#key)
      .setSubject("roomcast-server")
      .setNotBefore(now - 10)
      .setExpirationTime(now + 60)
      .sign(this.#secret);
  }

  async #twirp<T>(method: string, room: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.#url}/twirp/livekit.RoomService/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await this.#adminToken(room)}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    if (res.status === 404) return {} as T;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      // A room that does not exist yet is not an error for us.
      if (/not.?found|does not exist/i.test(text)) return {} as T;
      throw new Error(`LiveKit ${method}: HTTP ${res.status} ${text.slice(0, 120)}`);
    }
    return (await res.json()) as T;
  }

  async #participants(slug: string): Promise<LkParticipant[]> {
    const r = await this.#twirp<{ participants?: LkParticipant[] }>("ListParticipants", slug, { room: slug });
    return r.participants ?? [];
  }

  async presence(slugs: string[]): Promise<Map<string, RoomPresence>> {
    const out = new Map<string, RoomPresence>();
    await Promise.all(
      slugs.map(async (slug) => {
        const ps = await this.#participants(slug);
        out.set(slug, summarize(ps));
      }),
    );
    return out;
  }

  async listIdentities(slug: string): Promise<string[]> {
    return (await this.#participants(slug)).map((p) => p.identity ?? "");
  }

  async removeParticipant(slug: string, identity: string): Promise<void> {
    await this.#twirp("RemoveParticipant", slug, { room: slug, identity });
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

export function summarize(ps: LkParticipant[]): RoomPresence {
  const sources: RoomPresence["sources"] = {};
  let viewers = 0;
  for (const p of ps) {
    const id = p.identity ?? "";
    if (id.startsWith(VIEWER_PREFIX)) viewers++;
    for (const s of ["laptop", "pc"] as const) {
      if (id !== SOURCE_IDENTITY[s]) continue;
      const video = (p.tracks ?? []).find((t) => isVideo(t) && !t.muted);
      if (video) sources[s] = { layers: video.layers?.length ?? 1, width: video.width ?? 0, height: video.height ?? 0 };
    }
  }
  return { sources, viewers };
}

/** Fake relay for demos/screenshots: deterministic live state, no media. */
export class DemoRelay implements Relay {
  async presence(slugs: string[]): Promise<Map<string, RoomPresence>> {
    const map = new Map<string, RoomPresence>();
    // Fixed pattern by position (rooms come in name order): some live on both, one on the PC only, some offline.
    const laptopOn = [1, 0, 1, 1, 0, 0];
    const pcOn = [1, 1, 1, 0, 0, 0];
    const viewers = [27, 64, 12, 103, 0, 0];
    slugs.forEach((slug, i) => {
      const sources: RoomPresence["sources"] = {};
      if (laptopOn[i % 6]) sources.laptop = { layers: 3, width: 1080, height: 1920 };
      if (pcOn[i % 6]) sources.pc = { layers: 3, width: 1080, height: 1920 };
      map.set(slug, { sources, viewers: viewers[i % 6]! });
    });
    return map;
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
