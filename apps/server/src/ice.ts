import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { isIPv4 } from "node:net";
import type { Config } from "./config.ts";

/**
 * ICE settings handed to viewers with their join token, for phones that are not on the venue network.
 *
 * - TURN (`TURN_PROVIDER`): phones off the LAN cannot reach the media server's private address, so they relay through
 *   a TURN server. `cloudflare` mints short-lived credentials from a Cloudflare Realtime TURN key (the key never
 *   reaches browsers); `static` hands out fixed URLs and credentials (your own coturn, for example).
 * - NAT addresses (`MEDIA_NAT_IPS`): LiveKit advertises only its private LAN address. A TURN relay forwards packets
 *   only from addresses the phone has a permission for, and the phone makes permissions for the addresses in the
 *   media server's candidates. So the viewer adds a copy of each private candidate with the public address the media
 *   server's traffic leaves from: the phone's relay then accepts LiveKit's connectivity checks (LiveKit sends them
 *   out to the relay itself, so no inbound port is needed) and ICE connects through the relay. `auto` looks the
 *   address up over STUN.
 */
export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface ViewerIce {
  iceServers: IceServer[];
  natIps: string[];
}

export interface IceSource {
  get(): Promise<ViewerIce | null>;
}

type Fetch = typeof fetch;

/** Cloudflare's list includes TURN on port 53, which browsers block; leave it out (Cloudflare's own advice). */
export function browserUrls(urls: string[]): string[] {
  return urls.filter((u) => !/:53(\?|$)/.test(u));
}

export class CloudflareTurn {
  #cached: { servers: IceServer[]; until: number } | null = null;
  #inflight: Promise<IceServer[]> | null = null;

  constructor(
    private readonly keyId: string,
    private readonly apiToken: string,
    private readonly ttlSeconds: number,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  /** Credentials are shared by viewers and renewed when half their lifetime is gone (one API call per renewal). */
  async servers(now = Date.now()): Promise<IceServer[]> {
    if (this.#cached && this.#cached.until > now) return this.#cached.servers;
    this.#inflight ??= this.#mint(now).finally(() => (this.#inflight = null));
    return this.#inflight;
  }

  async #mint(now: number): Promise<IceServer[]> {
    const res = await this.fetchFn(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(this.keyId)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiToken}`, "content-type": "application/json", "user-agent": "roomcast" },
        body: JSON.stringify({ ttl: this.ttlSeconds }),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) throw new Error(`Cloudflare TURN credentials: HTTP ${res.status}`);
    const j = (await res.json()) as { iceServers?: { urls: string | string[]; username?: string; credential?: string }[] };
    const servers = (j.iceServers ?? [])
      .map((s) => ({ ...s, urls: browserUrls(([] as string[]).concat(s.urls)) }))
      .filter((s) => s.urls.length > 0);
    this.#cached = { servers, until: now + (this.ttlSeconds * 1000) / 2 };
    return servers;
  }
}

/** Public IPv4 address of this host's NAT, from a STUN binding request (RFC 5389). */
export function stunLookup(server: string, timeoutMs = 3000): Promise<string> {
  const i = server.lastIndexOf(":");
  const host = i > 0 ? server.slice(0, i) : server;
  const port = i > 0 ? Number(server.slice(i + 1)) : 3478;
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    const txid = randomBytes(12);
    const done = (err: Error | null, ip?: string) => {
      clearTimeout(timer);
      sock.close();
      if (err) reject(err);
      else resolve(ip!);
    };
    const timer = setTimeout(() => done(new Error(`STUN ${server}: no answer`)), timeoutMs);
    sock.on("error", (e) => done(e));
    sock.on("message", (msg) => {
      const ip = parseBindingResponse(msg, txid);
      if (ip) done(null, ip);
    });
    const req = Buffer.alloc(20);
    req.writeUInt16BE(0x0001, 0); // Binding Request
    req.writeUInt16BE(0, 2);
    req.writeUInt32BE(0x2112a442, 4); // magic cookie
    txid.copy(req, 8);
    sock.send(req, port, host);
  });
}

export function parseBindingResponse(msg: Buffer, txid: Buffer): string | null {
  if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0101 || !msg.subarray(8, 20).equals(txid)) return null;
  const end = Math.min(msg.length, 20 + msg.readUInt16BE(2));
  let mapped: string | null = null;
  for (let o = 20; o + 4 <= end; ) {
    const type = msg.readUInt16BE(o);
    const len = msg.readUInt16BE(o + 2);
    const v = o + 4;
    if (v + len > end) break;
    if ((type === 0x0020 || type === 0x0001) && len >= 8 && msg[v + 1] === 0x01) {
      const raw = msg.readUInt32BE(v + 4);
      const n = type === 0x0020 ? (raw ^ 0x2112a442) >>> 0 : raw;
      const ip = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
      if (type === 0x0020) return ip; // XOR-MAPPED-ADDRESS wins
      mapped = ip;
    }
    o = v + len + ((4 - (len % 4)) % 4);
  }
  return mapped;
}

/** MEDIA_NAT_IPS: fixed addresses plus, with `auto`, the STUN-discovered one (refreshed every 10 minutes). */
export class NatAddresses {
  #auto: string | null = null;
  #timer: NodeJS.Timeout | null = null;
  readonly fixed: string[];
  readonly wantsAuto: boolean;

  constructor(
    list: string[],
    private readonly stunServer: string,
    private readonly lookup: (server: string) => Promise<string> = stunLookup,
  ) {
    this.wantsAuto = list.includes("auto");
    this.fixed = list.filter((s) => s !== "auto" && isIPv4(s));
  }

  start() {
    if (!this.wantsAuto || this.#timer) return;
    const refresh = () =>
      void this.lookup(this.stunServer)
        .then((ip) => {
          if (ip !== this.#auto) console.log(`media NAT address (STUN ${this.stunServer}): ${ip}`);
          this.#auto = ip;
        })
        .catch((err: unknown) => console.warn("media NAT address lookup failed", err instanceof Error ? err.message : err));
    refresh();
    this.#timer = setInterval(refresh, 10 * 60_000);
    this.#timer.unref();
  }

  stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  list(): string[] {
    return [...new Set([...this.fixed, ...(this.#auto ? [this.#auto] : [])])];
  }
}

export class ViewerIceSource implements IceSource {
  constructor(
    private readonly turn: (() => Promise<IceServer[]>) | null,
    private readonly nat: NatAddresses | null,
  ) {}

  static fromConfig(cfg: Config): ViewerIceSource {
    let turn: (() => Promise<IceServer[]>) | null = null;
    if (cfg.TURN_PROVIDER === "cloudflare") {
      const cf = new CloudflareTurn(cfg.CLOUDFLARE_TURN_KEY_ID!, cfg.CLOUDFLARE_TURN_KEY_API_TOKEN!, cfg.TURN_TTL_SECONDS);
      turn = () => cf.servers();
    } else if (cfg.TURN_PROVIDER === "static") {
      const server: IceServer = { urls: cfg.turnUrls };
      if (cfg.TURN_USERNAME) server.username = cfg.TURN_USERNAME;
      if (cfg.TURN_CREDENTIAL) server.credential = cfg.TURN_CREDENTIAL;
      turn = async () => [server];
    }
    const nat = cfg.mediaNatIps.length ? new NatAddresses(cfg.mediaNatIps, cfg.STUN_SERVER) : null;
    return new ViewerIceSource(turn, nat);
  }

  start() {
    this.nat?.start();
  }

  stop() {
    this.nat?.stop();
  }

  /** null: nothing configured (viewers use LiveKit's defaults). A TURN failure is logged and leaves TURN out. */
  async get(): Promise<ViewerIce | null> {
    if (!this.turn && !this.nat) return null;
    let iceServers: IceServer[] = [];
    if (this.turn) {
      try {
        iceServers = await this.turn();
      } catch (err) {
        console.warn("TURN credentials unavailable", err instanceof Error ? err.message : err);
      }
    }
    return { iceServers, natIps: this.nat?.list() ?? [] };
  }
}
