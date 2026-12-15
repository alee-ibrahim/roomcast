import { ActivityIcon, Loader2Icon, Maximize2Icon, Minimize2Icon, MonitorOffIcon, QrCodeIcon, ZoomOutIcon } from "lucide-react";
import { ConnectionError, RoomEvent } from "livekit-client";
import { useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { Badge } from "@/components/ui/badge";
import { PairForm, type PairResult, pair } from "@/components/pair-form";
import { Button } from "@/components/ui/button";
import { STRIP, latencyFrom, readStrip } from "@/lib/barcode";
import { syncClock } from "@/lib/clock";
import { kbps, ms, pct } from "@/lib/format";
import { useViewerFullscreen } from "@/lib/fullscreen";
import { type PlayerStats, RoomPlayer, StatsSampler, type ViewerIce } from "@/lib/player";
import { useZoomPan } from "@/lib/zoom";

interface ChannelState {
  /** LiveKit room the picture is in */
  room: string;
  /** machine code on screen and its identity */
  source: string | null;
  identity: string | null;
  online: boolean;
  /** the machine's screen is locked (it sends nothing until it is unlocked) */
  locked?: boolean;
}

interface JoinInfo extends ChannelState {
  channel: { name: string; code: string };
  viewerId: string;
  livekitUrl: string;
  token: string;
  ice?: ViewerIce | null;
}

type Phase = "loading" | "error" | "pair" | "waiting" | "connecting" | "playing";

const ERRORS: Record<string, { title: string; body: string }> = {
  not_found: { title: "Link not found", body: "Check the QR code or the link and try again." },
  unknown: { title: "Link not found", body: "Check the QR code or the link and try again." },
};

declare global {
  interface Window {
    __roomcast?: {
      latencies: number[];
      startupMs: number | null;
      reconnects: number;
      stats: PlayerStats | null;
      phase: Phase;
      /** player events (subscribe, pause/resume, SFU stream state) */
      events: string[];
    };
  }
}

function viewerId(): string {
  try {
    const existing = localStorage.getItem("roomcast-viewer");
    if (existing && /^[a-z0-9-]{8,40}$/.test(existing)) return existing;
    const id = crypto.randomUUID();
    localStorage.setItem("roomcast-viewer", id);
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

/** Why "Connecting…" does not end, by the step that fails (shown after a few failed tries). */
type Issue = "unsupported" | "server" | "signal" | "media";

const ISSUES: Record<Issue, { title: string; body: string }> = {
  unsupported: { title: "This browser cannot play the stream", body: "Open the link in Safari or Chrome." },
  server: { title: "Can't reach the server", body: "Check that the phone is on the venue Wi-Fi. Still trying\u2026" },
  signal: {
    title: "Can't reach the video server",
    body: "The page loads but the video connection is refused. On a test server the phone may need to trust its certificate. Still trying\u2026",
  },
  media: {
    title: "Connected, but no picture arrives",
    body: "The network may block the video traffic (UDP 7882 / TCP 7881). Still trying\u2026",
  },
};

function issueOf(e: unknown): Issue {
  if (typeof RTCPeerConnection === "undefined") return "unsupported";
  if (e instanceof ConnectionError) return /pc connection/i.test(e.message) ? "media" : "signal";
  return "server";
}

/** Mobile data, where the browser says so (Chrome on Android; Safari has no navigator.connection). */
function onMobileData(): boolean {
  const c = (navigator as Navigator & { connection?: { type?: string } }).connection;
  return c?.type === "cellular";
}

const TLS_KEY = "roomcast-relay-tls";

/** UDP relay carried no picture on mobile data on this phone in the last 7 days. */
function rememberedTls(): boolean {
  try {
    const t = Number(localStorage.getItem(TLS_KEY) ?? 0);
    return Date.now() - t < 7 * 24 * 3600_000;
  } catch {
    return false;
  }
}

function rememberTls(on: boolean) {
  try {
    if (on) localStorage.setItem(TLS_KEY, String(Date.now()));
    else localStorage.removeItem(TLS_KEY);
  } catch {
    // private mode: no memory, the 5 s fallback still applies
  }
}

class JoinError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function join(code: string): Promise<JoinInfo> {
  const res = await fetch(`/api/channels/${encodeURIComponent(code)}/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ viewerId: viewerId() }),
    cache: "no-store",
  });
  const body = (await res.json().catch(() => ({}))) as JoinInfo & { error?: string };
  if (!res.ok) throw new JoinError(body.error ?? (res.status === 429 ? "busy" : "unknown"));
  return body;
}

/**
 * The phone page: joins, plays whatever the shared screen shows and recovers by itself forever (network changes, server
 * restarts, sender restarts). The picture is muted video only; pinch to zoom into small text, and a full-screen button
 * that turns landscape sources sideways (orientation lock, or a CSS rotation where that is not available).
 */
export function ViewerPage() {
  const { code: slug = "", pair: linkCode } = useParams();
  const [params] = useSearchParams();
  const [info, setInfo] = useState<JoinInfo | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [error, setError] = useState<string>(params.get("e") ?? "");
  const [live, setLive] = useState<ChannelState | null>(null);
  const [online, setOnline] = useState(false);
  const [chrome, setChrome] = useState(true);
  const [diag, setDiag] = useState(params.get("diag") === "1");
  const [stats, setStats] = useState<PlayerStats | null>(null);
  const [latency, setLatency] = useState<number | null>(null);
  const [active, setActive] = useState(0);

  const videoA = useRef<HTMLVideoElement>(null);
  const videoB = useRef<HTMLVideoElement>(null);
  const player = useRef<RoomPlayer | null>(null);
  const reconnects = useRef(0);
  const clockOffset = useRef(0);
  const latencies = useRef<number[]>([]);
  const taps = useRef<number[]>([]);
  const joinedRoom = useRef<string | null>(null);
  const [rejoin, setRejoin] = useState(0);
  // TURN transport: ?relay=udp|tcp from the link, else TLS on mobile data where UDP failed before, else normal ICE.
  const relayMode = useRef<"udp" | "tcp" | null>(
    params.get("relay") === "udp" || params.get("relay") === "tcp"
      ? (params.get("relay") as "udp" | "tcp")
      : onMobileData() && rememberedTls()
        ? "tcp"
        : null,
  );
  // Pairing: the code in the link (/s/<slug>/<code>, or ?c= from older links) is tried once; a wrong one shows up
  // in the code form, which is otherwise only a fallback (cookie cleared, link typed without the code).
  const qrTried = useRef(false);
  const [pairError, setPairError] = useState<PairResult | null>(null);
  // Consecutive failed connection attempts and the step that failed last (cleared once playing).
  const [issue, setIssue] = useState<{ kind: Issue; tries: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [landscape, setLandscape] = useState(true);
  const fs = useViewerFullscreen(() => root.current, landscape);
  const zp = useZoomPan(stage, fs.rotate);

  // Source shape (for the landscape lock / rotation): follow the visible video's size.
  useEffect(() => {
    const v = (active === 0 ? videoA : videoB).current;
    if (!v) return;
    const update = () => {
      if (v.videoWidth && v.videoHeight) setLandscape(v.videoWidth >= v.videoHeight);
    };
    update();
    v.addEventListener("resize", update);
    v.addEventListener("loadedmetadata", update);
    return () => {
      v.removeEventListener("resize", update);
      v.removeEventListener("loadedmetadata", update);
    };
  }, [active, phase]);

  // A new layout (rotation, full screen) starts unzoomed.
  const { reset } = zp;
  useEffect(() => reset(), [fs.rotate, fs.active, reset]);

  // 1. Join + connect, and reconnect forever with backoff.
  useEffect(() => {
    if (params.get("e")) {
      setPhase("error");
      return;
    }
    let stopped = false;
    let backoff = 1000;
    let timer: number | undefined;
    const run = async () => {
      if (stopped) return;
      try {
        const qrCode = linkCode ?? params.get("c");
        if (qrCode && !qrTried.current) {
          qrTried.current = true;
          const r = await pair(slug, qrCode);
          if (r !== "ok") setPairError(r);
          // Keep the code out of the address bar (and out of links people forward): /s/<slug> from here on.
          const url = new URL(location.href);
          url.searchParams.delete("c");
          history.replaceState(history.state, "", `/s/${encodeURIComponent(slug)}${url.search}`);
        }
        const j = await join(slug);
        if (stopped) return;
        setInfo(j);
        joinedRoom.current = j.room;
        setLive(j);
        setOnline(j.online);
        const p = new RoomPlayer([videoA.current!, videoB.current!], () => {
          setActive(p.activeIndex);
          setPhase("playing");
          setIssue(null);
          backoff = 1000;
        });
        p.room.on(RoomEvent.Disconnected, () => {
          if (stopped || player.current !== p) return;
          reconnects.current++;
          setPhase("connecting");
          timer = window.setTimeout(run, backoff);
          backoff = Math.min(15_000, backoff * 2);
        });
        const old = player.current;
        player.current = p;
        old?.disconnect().catch(() => undefined);
        await p.connect(j.livekitUrl, j.token, j.ice, relayMode.current);
        if (j.identity) p.show(j.identity);
      } catch (e) {
        if (stopped) return;
        if (e instanceof JoinError && (e.code === "no_session" || e.code === "ended")) {
          setError(e.code);
          setPhase("pair");
          return;
        }
        if (e instanceof JoinError && e.code === "not_found") {
          setError(e.code);
          setPhase("error");
          return;
        }
        reconnects.current++;
        setPhase("connecting");
        const kind = issueOf(e);
        setIssue((i) => ({ kind, tries: (i?.tries ?? 0) + 1 }));
        timer = window.setTimeout(run, backoff);
        backoff = Math.min(15_000, backoff * 2);
      }
    };
    void run();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      void player.current?.disconnect();
      player.current = null;
    };
  }, [slug, params, rejoin]);

  // 2. Follow what the channel shows: another machine in the same LiveKit room -> seamless switch;
  //    a different LiveKit room (the room's link changed) -> join again.
  useEffect(() => {
    if (!info || !live) return;
    if (joinedRoom.current && live.room !== joinedRoom.current) {
      setRejoin((n) => n + 1);
      return;
    }
    if (live.identity) player.current?.show(live.identity);
    if (!online && phase !== "error" && phase !== "pair") setPhase("waiting");
    if (online && phase === "waiting") setPhase("connecting");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, live, online]);

  // 3. Server-sent events: what the channel shows now. EventSource reconnects by itself.
  useEffect(() => {
    if (!info) return;
    const es = new EventSource(`/api/channels/${encodeURIComponent(slug)}/events`);
    es.addEventListener("state", (ev) => {
      const s = JSON.parse((ev as MessageEvent<string>).data) as ChannelState;
      setLive(s);
      setOnline(s.online);
    });
    es.addEventListener("ended", () => {
      es.close();
      void player.current?.disconnect();
      setError("ended");
      setPhase("pair");
    });
    return () => es.close();
  }, [info, slug]);

  // 4. Clock sync for the glass-to-glass estimate.
  useEffect(() => {
    void syncClock().then((c) => (clockOffset.current = c.offsetMs));
  }, []);

  // 4c. TURN over UDP that carries no picture (seen on mobile data: ICE and DTLS complete, then no media arrives,
  //     while TURN over TLS on 443 plays): after 5 s without a first frame on a relayed path, join again over TLS.
  //     Remembered for mobile data (navigator.connection, where the browser has it) so the next visit starts on TLS.
  useEffect(() => {
    if (phase !== "connecting" && phase !== "loading") return;
    if (relayMode.current === "tcp" || params.get("relay")) return;
    const t = window.setInterval(async () => {
      const p = player.current;
      const since = p?.waitingSince;
      if (!p || since == null) return;
      // Sample the route every second while waiting: the pair can drop out of the stats (ICE consent lost) before
      // the 5 s mark, and the player keeps the last route it saw.
      const route = await p.waitingRoute();
      if (performance.now() - since < 5_000 || route !== "relay" || relayMode.current === "tcp") return;
      relayMode.current = "tcp";
      if (onMobileData()) rememberTls(true);
      setRejoin((n) => n + 1);
    }, 1000);
    return () => window.clearInterval(t);
  }, [phase, params]);

  // 4b. Subscribed but no picture for a while (weak link: the first keyframe is slow to get through).
  const [weak, setWeak] = useState(false);
  useEffect(() => {
    if (phase !== "connecting" && phase !== "loading") {
      setWeak(false);
      return;
    }
    const t = window.setInterval(() => {
      const since = player.current?.waitingSince;
      setWeak(since != null && performance.now() - since > 4_000);
    }, 1000);
    return () => window.clearInterval(t);
  }, [phase]);

  // 5. Stall watchdog: no new frames for 8 s while the source is live -> re-subscribe.
  useEffect(() => {
    if (phase !== "playing") return;
    let last = -1;
    let stalled = 0;
    const t = window.setInterval(() => {
      const v = (active === 0 ? videoA : videoB).current;
      const n = v?.getVideoPlaybackQuality?.().totalVideoFrames ?? -1;
      stalled = n === last ? stalled + 1 : 0;
      last = n;
      if (stalled >= 8 && online) {
        stalled = 0;
        reconnects.current++;
        player.current?.refresh();
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, [phase, active, online]);

  // 6. Stats: sample every second, upload every 5 s.
  useEffect(() => {
    const sampler = new StatsSampler();
    let n = 0;
    let lastTrack: unknown = null;
    const t = window.setInterval(async () => {
      const track = player.current?.track;
      if (track !== lastTrack) {
        sampler.reset();
        lastTrack = track;
      }
      const st = track ? sampler.sample(await track.getRTCStatsReport().catch(() => undefined)) : null;
      setStats(st);
      const recent = latencies.current.slice(-90);
      const med = recent.length ? [...recent].sort((a, b) => a - b)[Math.floor(recent.length / 2)]! : null;
      setLatency(med);
      const startup = player.current?.firstFrameAt ?? null;
      window.__roomcast = {
        latencies: latencies.current,
        startupMs: startup,
        reconnects: reconnects.current,
        stats: st,
        phase,
        events: player.current?.events ?? [],
      };
      if (++n % 5 === 0 && st) {
        const source = player.current?.identity?.replace(/^src-/, "") ?? null;
        void fetch(`/api/channels/${encodeURIComponent(slug)}/stats`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            viewerId: info?.viewerId ?? viewerId(),
            latencyMs: med,
            rttMs: st.rttMs,
            route: st.route,
            jitterMs: st.jitterMs,
            lossPct: st.lossPct,
            fps: st.fps,
            kbps: st.kbps,
            jitterBufferMs: st.jitterBufferMs,
            framesDropped: st.framesDropped,
            freezes: st.freezes,
            reconnects: reconnects.current,
            startupMs: startup === null ? null : Math.round(startup),
            width: st.width,
            height: st.height,
            codec: st.codec,
            layer: st.layer,
            source,
          }),
        }).catch(() => undefined);
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, [slug, phase, info]);

  // 7. Glass-to-glass: decode the measurement barcode from rendered frames (diagnostics on).
  useEffect(() => {
    if (!diag || phase !== "playing") return;
    const video = (active === 0 ? videoA : videoB).current!;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx || !("requestVideoFrameCallback" in video)) return;
    let handle = 0;
    let stop = false;
    const onFrame = () => {
      if (stop) return;
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (w && h) {
        const sx = Math.floor(STRIP.x0 * w);
        const sy = Math.floor(STRIP.y0 * h);
        const sw = Math.max(1, Math.floor((STRIP.x1 - STRIP.x0) * w));
        const sh = Math.max(1, Math.floor((STRIP.y1 - STRIP.y0) * h));
        canvas.width = sw;
        canvas.height = sh;
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
        const ts = readStrip(ctx.getImageData(0, 0, sw, sh).data, sw, sh);
        if (ts !== null) {
          const l = latencyFrom(ts, Date.now() + clockOffset.current);
          if (l > -1000 && l < 60_000) {
            latencies.current.push(l);
            if (latencies.current.length > 3000) latencies.current.shift();
          }
        }
      }
      handle = video.requestVideoFrameCallback(onFrame);
    };
    handle = video.requestVideoFrameCallback(onFrame);
    return () => {
      stop = true;
      video.cancelVideoFrameCallback(handle);
    };
  }, [diag, phase, active]);

  // Auto-hide the top bar.
  useEffect(() => {
    if (!chrome || phase !== "playing") return;
    const t = window.setTimeout(() => setChrome(false), 3500);
    return () => window.clearTimeout(t);
  }, [chrome, phase]);

  const onTap = () => {
    if (zp.consumeMoved()) return;
    setChrome(true);
    const now = Date.now();
    taps.current = [...taps.current.filter((t) => now - t < 600), now];
    if (taps.current.length >= 3) {
      taps.current = [];
      setDiag((d) => !d);
    }
  };

  const err = ERRORS[error] ?? ERRORS.unknown!;
  const showMessage = phase === "error" || phase === "pair";

  return (
    <div ref={root} className="dark fixed inset-0 overflow-hidden bg-black text-foreground select-none" onClick={onTap}>
      <div
        ref={stage}
        className={`absolute touch-none overflow-hidden ${fs.rotate ? "" : "inset-0"}`}
        style={
          fs.rotate
            ? { top: 0, left: fs.size.w, width: fs.size.h, height: fs.size.w, transform: "rotate(90deg)", transformOrigin: "0 0" }
            : undefined
        }
        {...zp.handlers}
      >
        <div
          className="absolute inset-0"
          style={{ transform: `translate(${zp.zoom.x}px, ${zp.zoom.y}px) scale(${zp.zoom.scale})`, transformOrigin: "0 0" }}
        >
          {[videoA, videoB].map((ref, i) => (
            <video
              key={i}
              ref={ref}
              className={`absolute inset-0 h-full w-full object-contain transition-opacity duration-200 ${
                phase === "playing" && active === i ? "opacity-100" : "opacity-0"
              }`}
              autoPlay
              playsInline
              muted
            />
          ))}
        </div>

        {!showMessage && (
          <div
            className={`absolute inset-x-0 top-0 flex items-center gap-2 bg-gradient-to-b from-black/80 to-transparent px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-6 transition-opacity duration-300 ${
              chrome || phase !== "playing" ? "opacity-100" : "pointer-events-none opacity-0"
            }`}
          >
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-white">{info?.channel.name ?? "roomcast"}</p>
              {live?.source && live.source !== slug && <p className="text-xs text-white/60">showing {live.source}</p>}
            </div>
            {phase === "playing" ? (
              <Badge className="gap-1 bg-red-600 text-white">
                <span className="size-1.5 animate-pulse rounded-full bg-white" />
                LIVE
              </Badge>
            ) : (
              <Badge variant="secondary">{phase === "waiting" ? "Offline" : "Connecting"}</Badge>
            )}
            <Button
              variant="ghost"
              size="icon"
              className="size-11 text-white hover:bg-white/15 hover:text-white"
              aria-label={fs.active ? "Exit full screen" : "Full screen"}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                setChrome(true);
                void (fs.active ? fs.exit() : fs.enter());
              }}
            >
              {fs.active ? <Minimize2Icon className="size-5" /> : <Maximize2Icon className="size-5" />}
            </Button>
          </div>
        )}

        {(phase === "loading" || phase === "connecting" || phase === "waiting") && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
            {phase === "waiting" ? (
              <>
                <MonitorOffIcon className="size-8 text-white/50" />
                <p className="text-base font-medium text-white">
                  {live?.locked ? "The screen is locked" : "Waiting for the screen to be shared"}
                </p>
                <p className="max-w-xs text-sm text-white/60">
                  {live?.locked
                    ? "The picture comes back by itself when the computer is unlocked."
                    : "The picture appears here by itself as soon as the screen is shared."}
                </p>
              </>
            ) : (
              <>
                <Loader2Icon className="size-8 animate-spin text-white/60" />
                {issue && (issue.tries >= 3 || issue.kind === "unsupported") ? (
                  <>
                    <p className="text-base font-medium text-white">{ISSUES[issue.kind].title}</p>
                    <p className="max-w-xs text-sm text-white/60">{ISSUES[issue.kind].body}</p>
                  </>
                ) : weak ? (
                  <>
                    <p className="text-base font-medium text-white">Weak connection — waiting for video</p>
                    <p className="max-w-xs text-sm text-white/60">The picture appears as soon as it gets through.</p>
                  </>
                ) : (
                  <p className="text-sm text-white/70">Connecting…</p>
                )}
              </>
            )}
          </div>
        )}

        {phase === "pair" && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
            <PairForm
              key={error}
              channel={slug}
              ended={error === "ended"}
              initialError={pairError}
              onPaired={() => {
                setPairError(null);
                setError("");
                setPhase("loading");
                setRejoin((n) => n + 1);
              }}
            />
          </div>
        )}

        {phase === "error" && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <QrCodeIcon className="size-10 text-white/60" />
            <h1 className="text-lg font-semibold text-white">{err.title}</h1>
            <p className="max-w-xs text-sm text-white/60">{err.body}</p>
          </div>
        )}

        {diag && !showMessage && (
          <div
            className="absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-3 w-56 rounded-lg bg-black/75 p-3 font-mono text-[11px] leading-5 text-white shadow-lg backdrop-blur"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <p className="mb-1 flex items-center gap-1.5 font-sans text-xs font-semibold">
              <ActivityIcon className="size-3.5" /> Diagnostics
            </p>
            <Row k="glass-to-glass" v={latency === null ? "no pattern" : ms(latency)} />
            <Row k="startup" v={ms(player.current?.firstFrameAt)} />
            <p className="break-words">
              <span className="text-white/60">steps </span>
              {steps(player.current?.timeline)}
            </p>
            <Row k="layer" v={stats?.layer ? { f: "1080p (full)", h: "720p" }[stats.layer] ?? stats.layer : "–"} />
            <Row k="video" v={stats?.width ? `${stats.width}×${stats.height} ${stats.codec ?? ""}` : "–"} />
            <Row k="fps" v={stats?.fps?.toFixed(0) ?? "–"} />
            <Row k="bitrate" v={kbps(stats?.kbps)} />
            <Row k="route" v={`${stats?.route ?? "–"}${relayMode.current ? ` · TURN ${relayMode.current === "tcp" ? "TLS" : "UDP"} only` : ""}`} />
            <Row k="rtt" v={ms(stats?.rttMs)} />
            <Row k="jitter" v={ms(stats?.jitterMs)} />
            <Row k="jitter buffer" v={ms(stats?.jitterBufferMs)} />
            <Row k="loss" v={pct(stats?.lossPct)} />
            <Row k="decoded / dropped" v={`${stats?.framesDecoded ?? 0} / ${stats?.framesDropped ?? 0}`} />
            <Row k="freezes" v={String(stats?.freezes ?? 0)} />
            <Row k="reconnects" v={String(reconnects.current)} />
            <Row k="clock offset" v={ms(clockOffset.current)} />
          </div>
        )}

        {zp.zoom.scale > 1.01 && !showMessage && (
          <Button
            variant="secondary"
            size="sm"
            className="absolute right-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] h-11 gap-1.5 bg-black/70 text-white backdrop-blur hover:bg-black/80"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              zp.reset();
            }}
          >
            <ZoomOutIcon className="size-4" /> {zp.zoom.scale.toFixed(1)}× · Reset
          </Button>
        )}
      </div>
    </div>
  );
}

/** Connect steps for the diagnostics panel: page-load offset, then signal / media / track / frame in ms after it. */
function steps(t: Record<string, number> | undefined): string {
  if (!t) return "–";
  const order: [string, string][] = [["signal", "sig"], ["media", "pc"], ["track", "trk"], ["frame", "img"]];
  const parts = order.filter(([k]) => k in t).map(([k, l]) => `${l} ${t[k]}`);
  return `+${t.connect ?? 0} ${parts.join(" ")}`;
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-2">
      <span className="text-white/60">{k}</span>
      <span className="truncate">{v}</span>
    </div>
  );
}
