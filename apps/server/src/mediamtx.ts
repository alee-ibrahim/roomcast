import type { Config } from "./config.ts";

export interface PathState {
  name: string;
  ready: boolean;
  readerCount: number;
  inboundBytes: number;
  tracks: string[];
}

export interface WebrtcSession {
  id: string;
  path: string;
  query: string;
  state: string;
  remoteAddr: string;
}

export interface Relay {
  paths(): Promise<Map<string, PathState>>;
  sessions(): Promise<WebrtcSession[]>;
  kick(id: string): Promise<void>;
  /** Forwards a WHIP/WHEP request to MediaMTX's WebRTC listener. */
  forward(method: string, path: string, init: { body?: string; headers: Record<string, string> }): Promise<Response>;
}

interface ListResponse<T> {
  pageCount?: number;
  items?: T[];
}

export class MediaMtx implements Relay {
  readonly #api: string;
  readonly #webrtc: string;
  readonly #auth: string;

  constructor(cfg: Config) {
    this.#api = cfg.MEDIAMTX_API_URL.replace(/\/+$/, "");
    this.#webrtc = cfg.MEDIAMTX_URL.replace(/\/+$/, "");
    this.#auth = `Basic ${Buffer.from(`${cfg.MEDIAMTX_API_USER}:${cfg.MEDIAMTX_API_PASSWORD}`).toString("base64")}`;
  }

  async #list<T>(endpoint: string): Promise<T[]> {
    const out: T[] = [];
    for (let page = 0; page < 50; page++) {
      const res = await fetch(`${this.#api}${endpoint}?itemsPerPage=500&page=${page}`, {
        headers: { authorization: this.#auth },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw new Error(`MediaMTX ${endpoint}: HTTP ${res.status}`);
      const body = (await res.json()) as ListResponse<T>;
      out.push(...(body.items ?? []));
      if (page + 1 >= (body.pageCount ?? 1)) break;
    }
    return out;
  }

  async paths(): Promise<Map<string, PathState>> {
    const items = await this.#list<{
      name: string;
      ready?: boolean;
      readerCount?: number;
      readers?: unknown[];
      inboundBytes?: number;
      bytesReceived?: number;
      tracks?: string[];
    }>("/v3/paths/list");
    const map = new Map<string, PathState>();
    for (const p of items) {
      map.set(p.name, {
        name: p.name,
        ready: Boolean(p.ready),
        readerCount: p.readerCount ?? p.readers?.length ?? 0,
        inboundBytes: p.inboundBytes ?? p.bytesReceived ?? 0,
        tracks: p.tracks ?? [],
      });
    }
    return map;
  }

  async sessions(): Promise<WebrtcSession[]> {
    const items = await this.#list<Partial<WebrtcSession>>("/v3/webrtc/sessions/list");
    return items.map((s) => ({
      id: s.id ?? "",
      path: s.path ?? "",
      query: s.query ?? "",
      state: s.state ?? "",
      remoteAddr: s.remoteAddr ?? "",
    }));
  }

  async kick(id: string): Promise<void> {
    const res = await fetch(`${this.#api}/v3/webrtc/sessions/kick/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { authorization: this.#auth },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok && res.status !== 404) throw new Error(`MediaMTX kick: HTTP ${res.status}`);
  }

  forward(method: string, path: string, init: { body?: string; headers: Record<string, string> }): Promise<Response> {
    return fetch(`${this.#webrtc}${path}`, {
      method,
      body: init.body,
      headers: init.headers,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
  }
}

/** Fake relay for demos/screenshots: deterministic live state, no media. */
export class DemoRelay implements Relay {
  constructor(private readonly slugs: () => Promise<string[]>) {}

  async paths(): Promise<Map<string, PathState>> {
    const map = new Map<string, PathState>();
    const slugs = await this.slugs();
    slugs.forEach((slug, i) => {
      const laptop = i % 4 !== 3;
      const pc = i % 2 === 0;
      const viewers = laptop || pc ? [27, 64, 12, 0, 103, 8][i % 6]! : 0;
      map.set(`${slug}/laptop`, { name: `${slug}/laptop`, ready: laptop, readerCount: viewers, inboundBytes: 0, tracks: ["H264"] });
      map.set(`${slug}/pc`, { name: `${slug}/pc`, ready: pc, readerCount: 0, inboundBytes: 0, tracks: ["H264"] });
    });
    return map;
  }
  async sessions(): Promise<WebrtcSession[]> {
    return [];
  }
  async kick(): Promise<void> {}
  async forward(): Promise<Response> {
    return new Response("demo mode: no relay", { status: 503 });
  }
}
