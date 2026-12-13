import { ActivityIcon, Loader2Icon, MonitorOffIcon, QrCodeIcon, Volume2Icon, VolumeXIcon } from "lucide-react";
import { type MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError, api, type Source } from "@/lib/api";
import { STRIP, latencyFrom, readStrip } from "@/lib/barcode";
import { syncClock } from "@/lib/clock";
import { kbps, ms, pct, sourceLabel } from "@/lib/format";
import { type PlayerStats, StatsSampler, WhepError, WhepSession } from "@/lib/whep";

interface ViewerInfo {
  room: { name: string; slug: string };
  session: { id: string; expiresAt: string };
  iceServers: RTCIceServer[];
  liveSource: Source;
  online: boolean;
}

type Phase = "loading" | "error" | "waiting" | "connecting" | "playing" | "ended";

const ERRORS: Record<string, { title: string; body: string }> = {
  expired: { title: "This QR code has expired", body: "Scan the QR code shown in the room again." },
  no_session: { title: "Scan the QR code in the room", body: "This stream is only for people in the room." },
  ended: { title: "The session has ended", body: "Scan the QR code in the room to watch again." },
  closed: { title: "This room is not streaming", body: "Check back when the session starts." },
  not_found: { title: "Room not found", body: "Check the QR code and try again." },
  unknown: { title: "Room not found", body: "Check the QR code and try again." },
  busy: { title: "Too many attempts", body: "Wait a minute, then scan the QR code again." },
};

declare global {
  interface Window {
    __roomcast?: {
      latencies: number[];
      startupMs: number | null;
      reconnects: number;
      stats: PlayerStats | null;
      phase: Phase;
    };
  }
}

export function ViewerPage() {
  const { slug = "" } = useParams();
  const [params] = useSearchParams();
  const [info, setInfo] = useState<ViewerInfo | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [error, setError] = useState<string>(params.get("e") ?? "");
  const [liveSource, setLiveSource] = useState<Source | null>(null);
  const [online, setOnline] = useState(false);
  const [muted, setMuted] = useState(true);
  const [hasAudio, setHasAudio] = useState(false);
  const [chrome, setChrome] = useState(true);
  const [diag, setDiag] = useState(params.get("diag") === "1");
  const [stats, setStats] = useState<PlayerStats | null>(null);
  const [latency, setLatency] = useState<number | null>(null);
  const [active, setActive] = useState(0);

  const videos = [useRef<HTMLVideoElement>(null), useRef<HTMLVideoElement>(null)];
  const current = useRef<WhepSession | null>(null);
  const activeIdx = useRef(0);
  const reconnects = useRef(0);
  const startupMs = useRef<number | null>(null);
  const clockOffset = useRef(0);
  const latencies = useRef<number[]>([]);
  const wanted = useRef<{ source: Source | null; online: boolean }>({ source: null, online: false });
  const connectSeq = useRef(0);
  const taps = useRef<number[]>([]);

  // 1. Session check (static QR mode: no cookie yet -> go through /j/<room> once).
  useEffect(() => {
    let cancelled = false;
    api<ViewerInfo>(`/api/rooms/${encodeURIComponent(slug)}/viewer`)
      .then((v) => {
        if (cancelled) return;
        setInfo(v);
        setLiveSource(v.liveSource);
        setOnline(v.online);
        setPhase(v.online ? "connecting" : "waiting");
      })
      .catch(async (e: unknown) => {
        if (cancelled) return;
        const code = e instanceof ApiError ? e.code : "unknown";
        if (code === "no_session" && !params.get("e")) {
          const r = await fetch(`/api/rooms/${encodeURIComponent(slug)}/viewer`).then((x) => x.json()).catch(() => ({}));
          if ((r as { qrRotation?: boolean }).qrRotation === false) {
            location.replace(`/j/${encodeURIComponent(slug)}`);
            return;
          }
        }
        setError(params.get("e") || code);
        setPhase("error");
      });
    return () => {
      cancelled = true;
    };
  }, [slug, params]);

  // 2. Clock sync for the glass-to-glass estimate.
  useEffect(() => {
    void syncClock().then((c) => (clockOffset.current = c.offsetMs));
  }, []);

  const startSession = useCallback(
    async (source: Source, isSwitch: boolean) => {
      if (!info) return;
      const seq = ++connectSeq.current;
      const target = isSwitch && current.current ? 1 - activeIdx.current : activeIdx.current;
      const video = videos[target]!.current!;
      const session = new WhepSession({
        slug,
        source,
        iceServers: info.iceServers,
        video,
        onState: (st) => {
          if (current.current !== session) return;
          if (st === "failed" || st === "closed") scheduleReconnect();
          if (st === "disconnected") {
            setTimeout(() => {
              if (current.current === session && session.pc.connectionState === "disconnected") scheduleReconnect();
            }, 4000);
          }
        },
      });
      try {
        await session.start();
        await session.firstFrame(10_000);
      } catch (e) {
        session.close();
        if (seq !== connectSeq.current) return;
        if (e instanceof WhepError && e.status === 401) {
          setError("ended");
          setPhase("ended");
          return;
        }
        scheduleReconnect();
        return;
      }
      if (seq !== connectSeq.current) {
        session.close();
        return;
      }
      const old = current.current;
      current.current = session;
      activeIdx.current = target;
      setActive(target);
      if (old && old !== session) {
        old.close();
        const oldVideo = videos[1 - target]!.current!;
        oldVideo.srcObject = null;
      }
      if (startupMs.current === null) startupMs.current = session.firstFrameMs;
      const stream = video.srcObject as MediaStream | null;
      setHasAudio(Boolean(stream?.getAudioTracks().length));
      video.muted = muted;
      void video.play().catch(() => undefined);
      setPhase("playing");
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [info, slug, muted],
  );

  const backoff = useRef(1000);
  const reconnectTimer = useRef<number | undefined>(undefined);
  const scheduleReconnect = useCallback(() => {
    window.clearTimeout(reconnectTimer.current);
    current.current?.close();
    current.current = null;
    const { source, online: on } = wanted.current;
    if (!source || !on) {
      setPhase("waiting");
      return;
    }
    setPhase("connecting");
    reconnects.current++;
    const delay = backoff.current;
    backoff.current = Math.min(10_000, backoff.current * 2);
    reconnectTimer.current = window.setTimeout(() => void startSession(source, false), delay);
  }, [startSession]);

  // 3. Follow the live source: connect, switch seamlessly, or wait.
  useEffect(() => {
    wanted.current = { source: liveSource, online };
    if (!info || !liveSource || phase === "ended" || phase === "error") return;
    if (!online) {
      if (!current.current) setPhase("waiting");
      return;
    }
    if (current.current?.source === liveSource) return;
    backoff.current = 1000;
    if (!current.current) setPhase("connecting");
    void startSession(liveSource, Boolean(current.current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, liveSource, online]);

  // 4. Server-sent events: live source changes and session end.
  useEffect(() => {
    if (!info) return;
    const es = new EventSource(`/api/rooms/${encodeURIComponent(slug)}/events`);
    es.addEventListener("state", (ev) => {
      const s = JSON.parse((ev as MessageEvent<string>).data) as { liveSource: Source; online: boolean };
      setLiveSource(s.liveSource);
      setOnline(s.online);
    });
    es.addEventListener("ended", () => {
      es.close();
      current.current?.close();
      current.current = null;
      setError("ended");
      setPhase("ended");
    });
    return () => es.close();
  }, [info, slug]);

  // Stall watchdog: no new frames for 6 s while "playing" -> reconnect.
  useEffect(() => {
    if (phase !== "playing") return;
    let last = -1;
    let stalled = 0;
    const t = window.setInterval(() => {
      const v = videos[activeIdx.current]!.current;
      const q = v?.getVideoPlaybackQuality?.();
      const n = q ? q.totalVideoFrames : -1;
      if (n === last) stalled++;
      else {
        stalled = 0;
        backoff.current = 1000;
      }
      last = n;
      if (stalled >= 6 && wanted.current.online) scheduleReconnect();
    }, 1000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // 5. Stats: sample every second, upload every 5 s.
  useEffect(() => {
    const sampler = new StatsSampler();
    let n = 0;
    const t = window.setInterval(async () => {
      const s = current.current;
      if (!s) return;
      const st = await sampler.sample(s.pc).catch(() => null);
      setStats(st);
      const lat = latencies.current;
      const recent = lat.slice(-90);
      const med = recent.length ? [...recent].sort((a, b) => a - b)[Math.floor(recent.length / 2)]! : null;
      setLatency(med);
      window.__roomcast = {
        latencies: lat,
        startupMs: startupMs.current,
        reconnects: reconnects.current,
        stats: st,
        phase,
      };
      if (++n % 5 === 0 && st) {
        void fetch(`/api/rooms/${encodeURIComponent(slug)}/stats`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            latencyMs: med,
            rttMs: st.rttMs,
            jitterMs: st.jitterMs,
            lossPct: st.lossPct,
            fps: st.fps,
            kbps: st.kbps,
            jitterBufferMs: st.jitterBufferMs,
            framesDropped: st.framesDropped,
            freezes: st.freezes,
            reconnects: reconnects.current,
            startupMs: startupMs.current === null ? null : Math.round(startupMs.current),
            width: st.width,
            height: st.height,
            codec: st.codec,
            source: s.source,
          }),
        }).catch(() => undefined);
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, [slug, phase]);

  // 6. Glass-to-glass: decode the measurement barcode from rendered frames (when diagnostics are on).
  useEffect(() => {
    if (!diag || phase !== "playing") return;
    const video = videos[active]!.current!;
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diag, phase, active]);

  // Auto-hide the top bar.
  useEffect(() => {
    if (!chrome || phase !== "playing") return;
    const t = window.setTimeout(() => setChrome(false), 3500);
    return () => window.clearTimeout(t);
  }, [chrome, phase]);

  useEffect(() => () => current.current?.close(), []);

  const onTap = () => {
    setChrome(true);
    const now = Date.now();
    taps.current = [...taps.current.filter((t) => now - t < 600), now];
    if (taps.current.length >= 3) {
      taps.current = [];
      setDiag((d) => !d);
    }
  };

  const toggleMute = (e: MouseEvent) => {
    e.stopPropagation();
    const next = !muted;
    setMuted(next);
    for (const v of videos) if (v.current) v.current.muted = next;
    if (!next) void videos[activeIdx.current]!.current?.play().catch(() => undefined);
  };

  const err = ERRORS[error] ?? ERRORS.no_session!;
  const showMessage = phase === "error" || phase === "ended";

  return (
    <div className="dark fixed inset-0 overflow-hidden bg-black text-foreground select-none" onClick={onTap}>
      {[0, 1].map((i) => (
        <video
          key={i}
          ref={videos[i]}
          className={`absolute inset-0 h-full w-full object-contain transition-opacity duration-200 ${
            phase === "playing" && active === i ? "opacity-100" : "opacity-0"
          }`}
          autoPlay
          playsInline
          muted
        />
      ))}

      {/* Top bar */}
      {!showMessage && (
        <div
          className={`absolute inset-x-0 top-0 flex items-center gap-2 bg-gradient-to-b from-black/80 to-transparent px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-6 transition-opacity duration-300 ${
            chrome || phase !== "playing" ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
        >
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-white">{info?.room.name ?? "roomcast"}</p>
            {liveSource && <p className="text-xs text-white/60">{sourceLabel(liveSource)}</p>}
          </div>
          {phase === "playing" ? (
            <Badge variant="destructive" className="gap-1">
              <span className="size-1.5 animate-pulse rounded-full bg-white" />
              LIVE
            </Badge>
          ) : (
            <Badge variant="secondary">{phase === "waiting" ? "Offline" : "Connecting"}</Badge>
          )}
        </div>
      )}

      {/* Waiting / connecting */}
      {(phase === "loading" || phase === "connecting" || phase === "waiting") && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
          {phase === "waiting" ? (
            <>
              <MonitorOffIcon className="size-8 text-white/50" />
              <p className="text-base font-medium text-white">Waiting for the room to go live</p>
              <p className="max-w-xs text-sm text-white/60">The picture appears here as soon as the screen in the room is shared.</p>
            </>
          ) : (
            <>
              <Loader2Icon className="size-8 animate-spin text-white/60" />
              <p className="text-sm text-white/70">Connecting…</p>
            </>
          )}
        </div>
      )}

      {/* Errors / ended */}
      {showMessage && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
          <QrCodeIcon className="size-10 text-white/60" />
          <h1 className="text-lg font-semibold text-white">{err.title}</h1>
          <p className="max-w-xs text-sm text-white/60">{err.body}</p>
        </div>
      )}

      {/* Unmute */}
      {phase === "playing" && hasAudio && (
        <div className="absolute inset-x-0 bottom-0 flex justify-center pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          <Button variant="secondary" size="lg" className="rounded-full shadow-lg" onClick={toggleMute}>
            {muted ? <VolumeXIcon /> : <Volume2Icon />}
            {muted ? "Tap to unmute" : "Mute"}
          </Button>
        </div>
      )}

      {/* Diagnostics */}
      {diag && !showMessage && (
        <div
          className="absolute top-[max(4rem,calc(env(safe-area-inset-top)+3.5rem))] left-3 w-56 rounded-lg bg-black/75 p-3 font-mono text-[11px] leading-5 text-white shadow-lg backdrop-blur"
          onClick={(e) => e.stopPropagation()}
        >
          <p className="mb-1 flex items-center gap-1.5 font-sans text-xs font-semibold">
            <ActivityIcon className="size-3.5" /> Diagnostics
          </p>
          <Row k="glass-to-glass" v={latency === null ? "no pattern" : ms(latency)} />
          <Row k="startup" v={ms(startupMs.current)} />
          <Row k="fps" v={stats?.fps?.toFixed(0) ?? "–"} />
          <Row k="bitrate" v={kbps(stats?.kbps)} />
          <Row k="rtt" v={ms(stats?.rttMs)} />
          <Row k="jitter" v={ms(stats?.jitterMs)} />
          <Row k="jitter buffer" v={ms(stats?.jitterBufferMs)} />
          <Row k="loss" v={pct(stats?.lossPct)} />
          <Row k="decoded / dropped" v={`${stats?.framesDecoded ?? 0} / ${stats?.framesDropped ?? 0}`} />
          <Row k="freezes" v={String(stats?.freezes ?? 0)} />
          <Row k="reconnects" v={String(reconnects.current)} />
          <Row k="video" v={stats?.width ? `${stats.width}×${stats.height} ${stats.codec ?? ""}` : "–"} />
          <Row k="clock offset" v={ms(clockOffset.current)} />
        </div>
      )}
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-2">
      <span className="text-white/60">{k}</span>
      <span className="truncate">{v}</span>
    </div>
  );
}
