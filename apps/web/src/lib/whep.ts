/**
 * Minimal WHEP player: one RTCPeerConnection per source, non-trickle (waits briefly for ICE gathering), receive-only.
 * Signalling goes to the roomcast app (POST /api/rooms/<room>/whep?source=...), which checks the viewer cookie and
 * forwards to the relay; teardown is DELETE on the returned resource URL.
 */
export interface WhepOptions {
  slug: string;
  source: "laptop" | "pc";
  iceServers: RTCIceServer[];
  video: HTMLVideoElement;
  onState?: (state: RTCPeerConnectionState) => void;
}

export class WhepError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class WhepSession {
  readonly pc: RTCPeerConnection;
  readonly startedAt = performance.now();
  firstFrameMs: number | null = null;
  #resource: string | null = null;
  #closed = false;

  constructor(private readonly opts: WhepOptions) {
    this.pc = new RTCPeerConnection({ iceServers: opts.iceServers, bundlePolicy: "max-bundle" });
    this.pc.addTransceiver("video", { direction: "recvonly" });
    this.pc.addTransceiver("audio", { direction: "recvonly" });
    this.pc.addEventListener("track", (ev) => {
      // Lowest latency: ask the jitter buffer to hold as little as possible.
      const r = ev.receiver as unknown as { jitterBufferTarget?: number | null; playoutDelayHint?: number };
      try {
        if (Object.prototype.hasOwnProperty.call(Object.getPrototypeOf(r), "jitterBufferTarget")) r.jitterBufferTarget = 0;
        else r.playoutDelayHint = 0;
      } catch {
        // not supported
      }
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      if (opts.video.srcObject !== stream) opts.video.srcObject = stream;
    });
    this.pc.addEventListener("connectionstatechange", () => opts.onState?.(this.pc.connectionState));
  }

  get source() {
    return this.opts.source;
  }

  async start(): Promise<void> {
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    await waitForIceGathering(this.pc, 1200);
    const res = await fetch(`/api/rooms/${encodeURIComponent(this.opts.slug)}/whep?source=${this.opts.source}`, {
      method: "POST",
      headers: { "content-type": "application/sdp" },
      body: this.pc.localDescription?.sdp ?? offer.sdp ?? "",
      credentials: "same-origin",
    });
    if (!res.ok) throw new WhepError(`WHEP ${res.status}`, res.status);
    this.#resource = res.headers.get("location");
    const answer = await res.text();
    if (this.#closed) return;
    await this.pc.setRemoteDescription({ type: "answer", sdp: answer });
    const video = this.opts.video;
    const markFirst = () => {
      if (this.firstFrameMs === null) this.firstFrameMs = performance.now() - this.startedAt;
    };
    const v = video as HTMLVideoElement & { requestVideoFrameCallback?: HTMLVideoElement["requestVideoFrameCallback"] };
    if (typeof v.requestVideoFrameCallback === "function") v.requestVideoFrameCallback(() => markFirst());
    else video.addEventListener("playing", markFirst, { once: true });
  }

  /** Resolves when the first video frame is rendered (or rejects after timeoutMs). */
  firstFrame(timeoutMs: number): Promise<void> {
    const video = this.opts.video;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no video")), timeoutMs);
      const done = () => {
        clearTimeout(t);
        resolve();
      };
      const v = video as HTMLVideoElement & { requestVideoFrameCallback?: HTMLVideoElement["requestVideoFrameCallback"] };
      if (typeof v.requestVideoFrameCallback === "function") v.requestVideoFrameCallback(() => done());
      else video.addEventListener("playing", done, { once: true });
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#resource) {
      void fetch(this.#resource, { method: "DELETE", keepalive: true }).catch(() => undefined);
    }
    this.pc.close();
  }
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(t);
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    }
    function check() {
      if (pc.iceGatheringState === "complete") done();
    }
    pc.addEventListener("icegatheringstatechange", check);
  });
}

export interface PlayerStats {
  fps: number | null;
  kbps: number | null;
  jitterMs: number | null;
  lossPct: number | null;
  rttMs: number | null;
  jitterBufferMs: number | null;
  framesDecoded: number;
  framesDropped: number;
  freezes: number;
  width: number | null;
  height: number | null;
  codec: string | null;
}

/** Turns successive getStats() reports into rates. */
export class StatsSampler {
  #prev: { t: number; bytes: number; lost: number; recv: number; jbDelay: number; jbCount: number } | null = null;

  async sample(pc: RTCPeerConnection): Promise<PlayerStats | null> {
    const report = await pc.getStats();
    let inbound: Record<string, number | string | undefined> | undefined;
    let rtt: number | null = null;
    const codecs = new Map<string, string>();
    report.forEach((s: Record<string, unknown>) => {
      if (s.type === "inbound-rtp" && s.kind === "video") inbound = s as Record<string, number | string | undefined>;
      if (s.type === "candidate-pair" && s.nominated && typeof s.currentRoundTripTime === "number") {
        rtt = s.currentRoundTripTime * 1000;
      }
      if (s.type === "codec" && typeof s.id === "string" && typeof s.mimeType === "string") codecs.set(s.id, s.mimeType);
    });
    if (!inbound) return null;
    const num = (k: string) => (typeof inbound![k] === "number" ? (inbound![k] as number) : 0);
    const now = performance.now();
    const cur = {
      t: now,
      bytes: num("bytesReceived"),
      lost: num("packetsLost"),
      recv: num("packetsReceived"),
      jbDelay: num("jitterBufferDelay"),
      jbCount: num("jitterBufferEmittedCount"),
    };
    const p = this.#prev;
    this.#prev = cur;
    const dt = p ? (cur.t - p.t) / 1000 : 0;
    const dLost = p ? cur.lost - p.lost : 0;
    const dRecv = p ? cur.recv - p.recv : 0;
    const dJb = p ? cur.jbCount - p.jbCount : 0;
    const codecId = typeof inbound.codecId === "string" ? inbound.codecId : "";
    return {
      fps: typeof inbound.framesPerSecond === "number" ? inbound.framesPerSecond : null,
      kbps: p && dt > 0 ? Math.round(((cur.bytes - p.bytes) * 8) / 1000 / dt) : null,
      jitterMs: typeof inbound.jitter === "number" ? Math.round(inbound.jitter * 1000 * 10) / 10 : null,
      lossPct: p && dLost + dRecv > 0 ? Math.round((Math.max(0, dLost) / (dLost + dRecv)) * 1000) / 10 : p ? 0 : null,
      rttMs: rtt === null ? null : Math.round(rtt),
      jitterBufferMs: p && dJb > 0 ? Math.round(((cur.jbDelay - p.jbDelay) / dJb) * 1000) : null,
      framesDecoded: num("framesDecoded"),
      framesDropped: num("framesDropped"),
      freezes: num("freezeCount"),
      width: typeof inbound.frameWidth === "number" ? inbound.frameWidth : null,
      height: typeof inbound.frameHeight === "number" ? inbound.frameHeight : null,
      codec: codecs.get(codecId)?.replace(/^video\//, "") ?? null,
    };
  }
}
