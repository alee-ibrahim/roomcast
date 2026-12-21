import {
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type RemoteVideoTrack,
  Room,
  RoomEvent,
  Track,
} from "livekit-client";
import { setMediaNatIps } from "./nat-twins";

/** TURN servers and media NAT addresses from the join response (server TURN_PROVIDER / MEDIA_NAT_IPS). */
export interface ViewerIce {
  iceServers: RTCIceServer[];
  natIps: string[];
}

/**
 * Plays one source of a LiveKit room into two stacked <video> elements. Switching source subscribes the new
 * source into the hidden element, swaps on its first frame, then drops the old one: no black gap.
 * Every viewer asks for the full layer; the SFU's bandwidth estimation still drops a viewer to 720p when its link
 * cannot carry 1080p. No adaptiveStream sizing: it requests the layer from the element's box in device pixels, and
 * in landscape full screen on a phone with a 1.875 DPR (Samsung HD+ setting, 384 px tall) that box is 720 px tall, so
 * full screen got the 720p layer. Text needs the full layer even when the screen is near 720 px (a 1080p picture
 * scaled down stays sharper than the 720p encode). A hidden tab pauses the video (what adaptiveStream did).
 *
 * Two peer connections (LiveKit's subscriber PC, offered by the server), not the client's default single PC: in single
 * PC mode the viewer offers 3 audio + 3 video receive slots; the relay has no audio codec enabled, so it rejects the
 * audio m-lines, including the first one, the BUNDLE tag. When the source is subscribed, WebKit (Safari, every
 * iPhone browser) recycles that rejected first m-line for the new video transceiver and offers it as the new BUNDLE
 * tag with new ICE credentials: a new transport. LiveKit takes it as an ICE restart and keeps its old DTLS session,
 * so WebKit's DTLS handshake on the new transport never completes: ICE connected, DTLS "connecting" forever, no
 * picture. Chromium keeps the existing transport, which is why only Apple devices failed.
 */
export class RoomPlayer {
  readonly room: Room;
  #videos: [HTMLVideoElement, HTMLVideoElement];
  #active = 0;
  #want: string | null = null;
  #current: { identity: string; pub: RemoteTrackPublication; track: RemoteVideoTrack } | null = null;
  #pending: string | null = null;
  #onChange: () => void;
  firstFrameAt: number | null = null;
  startedAt = performance.now();
  /** Last subscription/track events, newest last (diagnostics: why a layer changed). */
  readonly events: string[] = [];
  /** Subscribed, but no frame yet since this time (performance.now()); null otherwise. */
  waitingSince: number | null = null;
  /** The track waiting for its first frame (diagnostics / fallback decisions). */
  #waitingTrack: RemoteVideoTrack | null = null;
  /** Last media path seen for that track: kept when the pair drops out of the stats (ICE consent lost). */
  #waitingRoute: "direct" | "relay" | null = null;
  /** Connect steps (diagnostics): connect = ms after page load; signal, media, track, frame = ms after connect. */
  timeline: Record<string, number> = {};

  constructor(videos: [HTMLVideoElement, HTMLVideoElement], onChange: () => void) {
    this.#videos = videos;
    this.#onChange = onChange;
    this.room = new Room({ adaptiveStream: false, dynacast: false, disconnectOnPageLeave: true, singlePeerConnection: false });
    document.addEventListener("visibilitychange", this.#onVisibility);
    const kick = () => void this.#ensure();
    this.room
      .on(RoomEvent.ParticipantConnected, kick)
      .on(RoomEvent.TrackPublished, kick)
      .on(RoomEvent.TrackUnpublished, kick)
      .on(RoomEvent.ParticipantDisconnected, kick)
      .on(RoomEvent.Reconnected, kick)
      .on(RoomEvent.Reconnecting, () => this.#log("reconnecting"))
      .on(RoomEvent.TrackStreamStateChanged, (_pub, state) => this.#log(`stream ${state}`))
      .on(RoomEvent.TrackSubscriptionStatusChanged, (_pub, status) => this.#log(`subscription ${status}`));
  }

  get activeIndex() {
    return this.#active;
  }

  get track(): RemoteVideoTrack | null {
    return this.#current?.track ?? null;
  }

  get identity(): string | null {
    return this.#current?.identity ?? null;
  }

  /**
   * `relay`: which TURN transport to offer. `onlyRelay` (the ?relay=udp|tcp test switch) also forbids direct paths;
   * without it (mobile data, the no-picture fallback) direct paths stay allowed and win when reachable (Tailscale,
   * a phone that reports mobile data while on the venue Wi-Fi), and only the TURN fallback is limited to that
   * transport. Test switch: only TURN, and only over that transport (tcp = TURN over
   * TCP/TLS 443). Tells a network that drops or shapes UDP apart from one that is simply slow.
   */
  async connect(url: string, token: string, ice?: ViewerIce | null, relay?: "udp" | "tcp" | null, onlyRelay = false) {
    this.startedAt = performance.now();
    this.timeline = { connect: Math.round(this.startedAt) };
    setMediaNatIps(ice?.natIps);
    // Our own TURN servers replace LiveKit's defaults; "all" keeps the direct LAN path first.
    let rtcConfig: RTCConfiguration | undefined = ice?.iceServers.length ? { iceServers: ice.iceServers } : undefined;
    if (rtcConfig && relay) {
      const tcp = (u: string) => u.startsWith("turns:") || u.includes("transport=tcp");
      const iceServers = rtcConfig.iceServers!.flatMap((s) => {
        const urls = [s.urls]
          .flat()
          .filter((u) => (u.startsWith("turn") ? tcp(u) === (relay === "tcp") : !onlyRelay && u.startsWith("stun")));
        return urls.length ? [{ ...s, urls }] : [];
      });
      rtcConfig = onlyRelay ? { iceServers, iceTransportPolicy: "relay" } : { iceServers };
      this.#log(`${onlyRelay ? "relay only" : "TURN"} over ${relay}`);
    }
    this.room.once(RoomEvent.SignalConnected, () => this.#mark("signal"));
    await this.room.connect(url, token, { autoSubscribe: false, rtcConfig });
    this.#mark("media");
    await this.#ensure();
  }

  /** Which participant (source identity) to show. */
  show(identity: string) {
    this.#want = identity;
    void this.#ensure();
  }

  #videoPub(p: RemoteParticipant | undefined): RemoteTrackPublication | undefined {
    if (!p) return undefined;
    return [...p.videoTrackPublications.values()].find((pub) => pub.kind === Track.Kind.Video);
  }

  async #ensure() {
    const want = this.#want;
    if (!want || this.room.state !== "connected") return;
    if (this.#current?.identity === want && this.#current.pub.isSubscribed) return;
    if (this.#pending === want) return;
    const pub = this.#videoPub(this.room.remoteParticipants.get(want));
    if (!pub) return; // not published yet; TrackPublished will call us again
    this.#pending = want;
    try {
      const track = await this.#subscribe(pub, 15_000);
      // Ask for the top layer by size (the request adaptiveStream used to send, which LiveKit maps to the largest
      // layer); setVideoQuality(HIGH) did not: with two rids (h, f) the SFU kept this viewer on h.
      pub.setVideoDimensions({ width: 4096, height: 4096 });
      this.#log(`subscribed ${want}`);
      if (this.#want !== want) {
        pub.setSubscribed(false);
        return;
      }
      const target = this.#current ? 1 - this.#active : this.#active;
      const el = this.#videos[target]!;
      track.attach(el);
      el.muted = this.#videos[this.#active]!.muted;
      // Wait for the first frame as long as this subscription stands. On a weak link (mobile data through TURN) the
      // first keyframe can take far longer than any fixed timeout; giving up left the frames playing into a hidden
      // element with nothing to retry until the next room event, so the page sat on "Connecting…" for good.
      this.waitingSince = performance.now();
      this.#waitingTrack = track;
      this.#waitingRoute = null;
      this.#mark("track");
      for (;;) {
        try {
          await firstFrame(el, 5_000);
          break;
        } catch {
          if (this.#want !== want || !pub.isSubscribed || (this.room.state as string) === "disconnected") throw new Error("gone");
          this.#log("still waiting for the first frame");
        }
      }
      this.waitingSince = null;
      this.#waitingTrack = null;
      // The room switched to another source while this one was loading (a takeover right after a switch): do not show
      // it at all, so the picture changes once, to the latest source, instead of flicking through each one.
      if (this.#want !== want) {
        track.detach(el);
        if (this.#current?.pub !== pub) pub.setSubscribed(false);
        this.#log(`dropped ${want} (now ${this.#want})`);
        window.setTimeout(() => void this.#ensure(), 0);
        return;
      }
      if (this.firstFrameAt === null) this.#mark("frame");
      const old = this.#current;
      this.#current = { identity: want, pub, track };
      this.#active = target;
      if (this.firstFrameAt === null) this.firstFrameAt = performance.now() - this.startedAt;
      if (old && old.pub !== pub) {
        old.track.detach(this.#videos[1 - target]!);
        old.pub.setSubscribed(false);
      }
      this.#onChange();
    } catch {
      // try again on the next event / state update, and on a timer in case no event comes
      this.waitingSince = null;
      window.setTimeout(() => void this.#ensure(), 2_000);
    } finally {
      this.#pending = null;
    }
  }

  /** Media path of the track that is waiting for its first frame (null: unknown yet). */
  async waitingRoute(): Promise<"direct" | "relay" | null> {
    const track = this.#waitingTrack;
    if (!track) return null;
    const report = await track.getRTCStatsReport().catch(() => undefined);
    if (!report) return this.#waitingRoute;
    let local: string | null = null;
    report.forEach((s: Record<string, unknown>) => {
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded" && typeof s.localCandidateId === "string") {
        local = s.localCandidateId;
      }
    });
    const route = routeOf(report, local);
    if (route) this.#waitingRoute = route;
    return route ?? this.#waitingRoute;
  }

  #mark(step: string) {
    if (!(step in this.timeline)) this.timeline[step] = Math.round(performance.now() - this.startedAt);
  }

  #subscribe(pub: RemoteTrackPublication, timeoutMs: number): Promise<RemoteVideoTrack> {
    if (pub.isSubscribed && pub.track) return Promise.resolve(pub.track as RemoteVideoTrack);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.room.off(RoomEvent.TrackSubscribed, on);
        reject(new Error("subscribe timeout"));
      }, timeoutMs);
      const on = (track: RemoteTrack, p: RemoteTrackPublication) => {
        if (p !== pub) return;
        clearTimeout(t);
        this.room.off(RoomEvent.TrackSubscribed, on);
        resolve(track as RemoteVideoTrack);
      };
      this.room.on(RoomEvent.TrackSubscribed, on);
      pub.setSubscribed(true);
    });
  }

  #log(e: string) {
    this.events.push(`${Math.round(performance.now() - this.startedAt)} ${e}`);
    if (this.events.length > 40) this.events.shift();
  }

  /** Re-subscribes the current source (stall recovery). */
  refresh() {
    const cur = this.#current;
    if (!cur) return;
    this.#log("refresh (stall)");
    cur.pub.setSubscribed(false);
    this.#current = null;
    setTimeout(() => void this.#ensure(), 300);
  }

  /** Pause the video while the page is hidden (other tab, screen off); resume on return. */
  #onVisibility = () => {
    const pub = this.#current?.pub;
    if (!pub?.isSubscribed) return;
    this.#log(`page ${document.hidden ? "hidden: pause" : "visible: resume"}`);
    pub.setEnabled(!document.hidden);
  };

  async disconnect() {
    document.removeEventListener("visibilitychange", this.#onVisibility);
    this.#current = null;
    await this.room.disconnect();
  }
}

function firstFrame(video: HTMLVideoElement, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no video")), timeoutMs);
    const done = () => {
      clearTimeout(t);
      resolve();
    };
    void video.play().catch(() => undefined);
    const v = video as HTMLVideoElement & { requestVideoFrameCallback?: HTMLVideoElement["requestVideoFrameCallback"] };
    if (typeof v.requestVideoFrameCallback === "function") v.requestVideoFrameCallback(() => done());
    else video.addEventListener("playing", done, { once: true });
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
  /** simulcast layer the SFU sends this viewer: f (full) or h (720p), from the decoded size */
  layer: string | null;
  /** media path: direct (LAN) or relay (TURN) */
  route: "direct" | "relay" | null;
}

function routeOf(report: RTCStatsReport, localCandidateId: string | null): "direct" | "relay" | null {
  if (!localCandidateId) return null;
  const local = report.get(localCandidateId) as { candidateType?: string } | undefined;
  if (!local?.candidateType) return null;
  return local.candidateType === "relay" ? "relay" : "direct";
}

export function layerOf(width: number | null, height: number | null): string | null {
  if (!width || !height) return null;
  const short = Math.min(width, height);
  return short >= 900 ? "f" : "h";
}

/** Turns successive inbound-rtp stats into rates. */
export class StatsSampler {
  #prev: { t: number; bytes: number; lost: number; recv: number; jbDelay: number; jbCount: number } | null = null;

  sample(report: RTCStatsReport | undefined): PlayerStats | null {
    if (!report) return null;
    let inbound: Record<string, number | string | undefined> | undefined;
    let rtt: number | null = null;
    let localCandidateId: string | null = null;
    const codecs = new Map<string, string>();
    report.forEach((s: Record<string, unknown>) => {
      if (s.type === "inbound-rtp" && s.kind === "video") inbound = s as Record<string, number | string | undefined>;
      if (s.type === "candidate-pair" && s.nominated && typeof s.currentRoundTripTime === "number") {
        rtt = s.currentRoundTripTime * 1000;
      }
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded" && typeof s.localCandidateId === "string") {
        localCandidateId = s.localCandidateId;
      }
      if (s.type === "codec" && typeof s.id === "string" && typeof s.mimeType === "string") codecs.set(s.id, s.mimeType);
    });
    if (!inbound) return null;
    const num = (k: string) => (typeof inbound![k] === "number" ? (inbound![k] as number) : 0);
    const cur = {
      t: performance.now(),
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
    const width = typeof inbound.frameWidth === "number" ? inbound.frameWidth : null;
    const height = typeof inbound.frameHeight === "number" ? inbound.frameHeight : null;
    return {
      fps: typeof inbound.framesPerSecond === "number" ? inbound.framesPerSecond : null,
      kbps: p && dt > 0 && cur.bytes >= p.bytes ? Math.round(((cur.bytes - p.bytes) * 8) / 1000 / dt) : null,
      jitterMs: typeof inbound.jitter === "number" ? Math.round(inbound.jitter * 1000 * 10) / 10 : null,
      lossPct: p && dLost + dRecv > 0 ? Math.round((Math.max(0, dLost) / (dLost + dRecv)) * 1000) / 10 : p ? 0 : null,
      rttMs: rtt === null ? null : Math.round(rtt),
      jitterBufferMs: p && dJb > 0 ? Math.round(((cur.jbDelay - p.jbDelay) / dJb) * 1000) : null,
      framesDecoded: num("framesDecoded"),
      framesDropped: num("framesDropped"),
      freezes: num("freezeCount"),
      width,
      height,
      codec: codecs.get(codecId)?.replace(/^video\//, "") ?? null,
      layer: layerOf(width, height),
      route: routeOf(report, localCandidateId),
    };
  }

  reset() {
    this.#prev = null;
  }
}
