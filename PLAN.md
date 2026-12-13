# roomcast — plan

Audience members in an event room scan a QR code and watch, on their own phone, exactly what the room's LED wall
shows, with under half a second of latency.

- Scale target: ~10 rooms, 3–4 live at the same time, ~30 viewers each; designed for 100+ viewers per room.
- Sources: per room, a presentation laptop (Intel Core Ultra, portrait 9:16 area) and a media-server PC (Resolume
  Arena 7, RTX 5080). No capture cards: the screen is captured on the source machine itself.
- **Local-first**: the default deployment is a small server on the venue LAN, viewers on the venue Wi-Fi, no port
  forwarding and no internet traffic. A **cloud mode** (relay on a public VPS) is a config switch on the same code.

Versions below were looked up from the registries on 2026-12-13.

## 1. Architecture

```
 room laptop ─┐  WHIP (HTTPS signalling via the app; media UDP/TCP 8189)
 room PC     ─┼──────────────────────────────►  MediaMTX (relay, no transcoding)
              │                                     ▲  │  WHEP (HTTPS signalling via the app;
              │                                     │  │        media UDP/TCP 8189)
              │      HTTP auth hook + control API   │  ▼
              └── tray app ──── roomcast app (Node) ─┴── phones (browser viewer page)
                 QR / test overlay   Postgres           admin (browser)
```

- **Not peer-to-peer.** Each sender uploads one stream to the relay; the relay forwards RTP packets to every viewer
  without decoding or transcoding. Sender upload is constant however many people watch.
- **Sender** (`sender/`, Rust, Windows tray app): Windows Graphics Capture of a chosen display (optionally a region),
  GPU crop/scale/colour conversion with the D3D11 video processor, hardware H.264 through the Media Foundation
  hardware encoder MFT (NVENC on NVIDIA, Quick Sync on Intel, AMF on AMD — one code path), WebRTC with `str0m`,
  pushed with WHIP. Autostart, one-time config.
- **Relay**: MediaMTX (one container). Paths are `<room-slug>/<laptop|pc>`.
- **App** (`apps/server` + `apps/web`): Node 26 + Hono 5 API, React 19 + Vite 8 + shadcn/ui, Postgres 19. Owns rooms,
  devices, viewer sessions, the QR and the stats; it is MediaMTX's auth hook and drives MediaMTX's control API.
  WHIP and WHEP signalling go through the app (device token / viewer cookie checked there, then forwarded to MediaMTX
  with a short-lived internal token), so MediaMTX's HTTP ports are never exposed; only its ICE port is.

### Why MediaMTX and not LiveKit

| | MediaMTX 1.22.1 | LiveKit 1.14.0 (+ Ingress 1.6.0) |
|---|---|---|
| WHIP in, no transcoding | built in, track forwarded as is | separate Ingress service with `bypass_transcoding` |
| Playback | WHEP; plain `RTCPeerConnection` in the browser, no SDK | LiveKit client SDK + room/participant model |
| Moving parts | one Go binary | server + Ingress + Redis |
| Auth | HTTP hook per publish/read; the reply's `expireAt` closes the session at expiry; API lists and kicks sessions | JWT access tokens, webhooks, server API |
| Ports | one UDP + one TCP port for ICE; TURN advertised via `webrtcICEServers2` | UDP mux + TCP + embedded TURN |
| Live state / viewer counts | `/v3/paths/list` (`ready`, `readerCount`) | room/participant APIs |

One H.264 layer per source, forwarding, auth, kick and counts: MediaMTX does all of it in one container and needs no
client SDK, which also matters for a small LAN box. LiveKit's strengths (simulcast, adaptive layers, many-to-many
rooms, embedded TURN) are not needed; its Ingress adds a second service and Redis. TURN, if ever needed in cloud
mode, is an optional coturn 4.19.2 container.

### Sender details (Rust 1.100.1)

| Concern | Choice |
|---|---|
| Capture | Windows Graphics Capture (`windows` 0.101), monitor item, free-threaded frame pool, cursor off, border off, `MinUpdateInterval` = 1/fps; frames stay on the GPU |
| Region / scale / colour | `ID3D11VideoProcessor` blit: crop to region, scale, BGRA → NV12 in one GPU pass |
| Encode | hardware H.264 MFT (`MFT_ENUM_FLAG_HARDWARE`), D3D11-aware via `IMFDXGIDeviceManager`, async event loop; CBR, low-latency mode, no B-frames, GOP 2 s, forced keyframe on viewer PLI |
| WebRTC | `str0m` 0.26 (sans-IO, pure Rust, `rust-crypto` DTLS backend); one UDP socket; WHIP over HTTP(S) with `ureq` 3.6 |
| Tray | `tray-icon` 0.28 on a plain Win32 message loop (same thread as the overlay windows) |
| Low impact | `BELOW_NORMAL` process priority, lowered DXGI GPU thread priority, own D3D11 device, no CPU readback, capped fps |
| QR overlay | topmost, layered, click-through, no-activate window on the wall display; `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` keeps it out of our own capture; toggled from the tray |
| Test pattern | "measurement mode": a small overlay window that IS captured, drawing a binary barcode of the server-synced clock (ms) every frame, for glass-to-glass measurement |
| Config | `%APPDATA%\roomcast\sender.toml`; first run writes a template and opens it; autostart via `HKCU\…\Run` |

## 2. Deployment modes

`ROOMCAST_MODE=local` (default) or `cloud`. Same images, same compose file; the mode only changes defaults.

| | local (default) | cloud |
|---|---|---|
| Where | mini PC / VM on the venue LAN | public VPS (e.g. a 2–4 vCPU droplet) |
| Who connects | senders + phones on the venue networks, LAN only | senders and phones connect outbound over the internet |
| Media address | the server's LAN IP (`MEDIA_HOSTS=192.168.x.y`) | the VPS public IP / DNS name |
| HTTPS | Caddy with a real domain pointed at the LAN IP and a DNS-01 certificate (or bring your own cert); plain HTTP works for playback but is not recommended | Caddy with automatic TLS (HTTP-01) |
| Rolling QR | **off** (being on the venue Wi-Fi is the gate; static per-room QR) | **on** |
| TURN | none | optional coturn profile |

`QR_ROTATION=true|false` overrides the mode default.

### LAN requirements (local mode)

1. A server (any x86-64/arm64 box with Docker, 2 cores, 2 GB RAM is plenty) with a fixed LAN IP.
2. Guest/venue Wi-Fi **must be allowed to reach the server**: client isolation usually only blocks client↔client,
   but check that the guest VLAN can reach the server's IP on TCP 443 (and 80 for the redirect) and **UDP + TCP 8189**.
   Senders (laptop / PC) need the same.
3. Wi-Fi capacity: ~2.5–3 Mbps per viewer (default bitrate) → 30 viewers ≈ 90 Mbps of airtime per room, 100 viewers
   ≈ 300 Mbps; spread across APs/rooms, use 5/6 GHz, enable multicast-to-unicast is not needed (WebRTC is unicast).
4. HTTPS: a real domain (e.g. `cast.example.org`) with an A record pointing at the LAN IP, and a certificate via
   DNS-01 (Caddy built with your DNS provider's module, or any ACME client) — phones then get a trusted lock.
5. Optional: captive-portal redirect to the room list, and a Wi-Fi-join QR (`WIFI:T:WPA;S:<ssid>;P:<pass>;;`) next to
   the room QR on the entrance display so people can join the Wi-Fi and the stream with two scans.

### Network requirements (cloud mode)

| # | What | Why |
|---|---|---|
| 1 | Public IPv4 on the VPS | ICE media cannot go through an HTTP tunnel |
| 2 | Inbound **UDP 8189** and **TCP 8189** | WebRTC media (one port for all sessions) + ICE-TCP fallback |
| 3 | Inbound TCP 80/443 | HTTPS (Caddy, automatic certificates) |
| 4 | Optional TURN: UDP/TCP 3478, TLS 5349 | very restrictive networks only |
| 5 | Egress: viewers × bitrate (≈ 360 Mbps for 4×30 at 3 Mbps; ≈ 1.2 Gbps for 4×100) | relay egress |
| 6 | Venue: outbound HTTPS + UDP 8189 (or TCP 8189) for senders | |

## 3. QR access

Each room has a QR code that points to `/j/<room>`.

- **Static (local default)**: the QR is fixed per room. `/j/<room>` creates a viewer session (cookie) without a
  token check; it still exists so admins can see and revoke sessions and end a room session.
- **Rolling (cloud default)**: the QR encodes `/j/<room>?t=<w>.<mac>`, `w = floor(unix_time / 30)`,
  `mac = base64url(HMAC-SHA256(qr_secret, "<room>.<epoch>.<w>"))[0..16 bytes]`; current or previous window accepted
  (≤ 60 s old), compared in constant time, rate-limited per IP. A valid scan creates a viewer session and sets an
  HttpOnly, Secure, SameSite=Lax cookie (signed JWT `{sid, room, epoch, exp}`), then redirects to `/r/<room>` so the
  token is not left in the address bar. A forwarded link dies within a minute.
- Session lifetime: until the room session ends or the max duration (default 4 h). Every WHEP request checks the
  cookie and the session row; MediaMTX's auth hook gets `expireAt` = session end, so the relay itself cuts the stream.
- **End room session** (admin): bumps the room epoch (all cookies and QR codes of that epoch stop working) and kicks
  every WebRTC reader of the room's paths through the MediaMTX API. Single sessions can be revoked too.
- QR display: the sender's overlay on the wall (excluded from capture), and a full-screen page for an entrance
  tablet at `/display/<room>#<display key>` (per-room key, rotatable).

Honest limits of the rolling QR: someone in the room can forward a photo of it; it works for at most ~60 s. A viewer
can copy their own cookie. Both are acceptable for "people in the room".

## 4. Bandwidth and latency

| Item | Default | Range |
|---|---|---|
| Sender upload per source | 3 Mbps (1080×1920, 30 fps) | 1.5–8 Mbps |
| Ingest, 4 live rooms × 2 sources | 24 Mbps | |
| Per viewer | 3 Mbps (≈ 1.35 GB/hour on mobile data) | |
| Relay egress, 4 × 30 viewers | 360 Mbps | |
| Relay egress, 4 × 100 viewers | 1.2 Gbps | |

Latency budget on a LAN: capture ≤ 33 ms, GPU convert + hardware encode 5–15 ms, network 2–20 ms, browser jitter
buffer (`jitterBufferTarget = 0`) 30–100 ms, display 16–33 ms → **target < 500 ms glass-to-glass, expected
150–300 ms**. Late joiners wait for the next keyframe (≤ 2 s; immediately when a PLI reaches the sender).

## 5. Measurement and testing (priority)

### Built-in measurement

- **Clock sync**: `/api/time` (NTP-style: 5 round trips, take the lowest-RTT sample) on viewers and senders.
- **Sender test pattern**: tray → "Measurement pattern" shows a small captured barcode (40 bits of
  server-synced milliseconds, black/white cells + guard cells) in a corner of the captured area.
- **Viewer diagnostics overlay** (`?diag=1` or triple-tap): glass-to-glass estimate (decodes the barcode from the
  video via a canvas each frame: `now_synced − barcode_ms`), decoded/dropped frames, fps, bitrate, jitter, packet
  loss, RTT, jitter-buffer delay, resolution, codec, reconnect count, time to first frame.
- **Stats upload**: every viewer posts a stats sample every 5 s; the admin room page shows per-room aggregates and
  per-viewer rows (latency, loss, bitrate, RTT, reconnects).

### Automated test in CI (`.github/workflows/latency.yml`)

Runs the real stack (app + MediaMTX + Postgres in Docker) on a GitHub runner:

1. **Synthetic WHIP publisher**: a headless Chromium page draws the same barcode of `Date.now()` on a 1080×1920
   canvas at 30 fps, `captureStream()` → WebRTC (H.264 preferred, VP8 fallback) → WHIP through the app with a
   seeded device token. Same machine clock as the viewers, so no sync error.
2. **Viewers**: N measuring viewers (headless Chromium pages decoding the barcode → glass-to-glass samples, startup
   time = WHEP POST → first frame) plus load viewers (receive-only peer connections, stats only) to reach 30 and 100.
3. **Scenarios**: baseline (1 viewer), 30 viewers, 100 viewers, impaired network with `tc netem` on the loopback
   (40 ms ± 10 ms delay, 1 % loss; and 3 % loss).
4. **Report**: `report.json` + `report.md` (p50/p95/max latency, startup p50/p95, fps, loss, freeze count per
   scenario) uploaded as a CI artifact and written to the job summary; sent via Telegram.

Note: the CI publisher is a browser software encoder, so CI numbers measure relay + network + player, not the
hardware-encode path; the manual test covers the real sender.

### Manual test on real hardware (`docs/testing.md`)

Windows sender in measurement mode + phones (iOS Safari, Android Chrome) on the venue Wi-Fi with `?diag=1`.
Targets on the LAN: glass-to-glass p95 **< 500 ms** (expect 150–300), startup < 2 s, no freezes over 10 minutes,
source switch < 1 s, reconnect after Wi-Fi drop < 5 s, sender CPU < 5 % and GPU encode < 5 %, no dropped frames in
Resolume. Also a phone-camera check: film the wall and the phone together with a stopwatch on the wall.

## 6. Deployment artefacts

- Images on GHCR: `ghcr.io/alee-ibrahim/roomcast` (app + built web UI); MediaMTX upstream `bluenviron/mediamtx:1.22.1`
  with our config; Caddy 2.11.9 for TLS; Postgres 19.
- `deploy/compose/`: compose file (app, Postgres, MediaMTX, Caddy; optional coturn profile) + `.env.example` for
  local and cloud.
- `deploy/kubernetes/`: plain manifests with kustomize (app, MediaMTX with a UDP/TCP LoadBalancer, secrets template).
- Config via env/secrets only. Admin login: local admin (env) and/or any OIDC provider (email or group allow-list).
- State is only Postgres (rooms, devices, sessions, stats): back it up with `pg_dump` (documented).

## 7. Updates

### Windows sender: signed auto-update

Options looked at: Velopack 1.2 (installer + delta updates, SHA checks, Authenticode; no own signature key, its
own install layout), `self_update` 1.4 (GitHub releases, zipsign signatures, no "hold while live" or rollback),
cargo-dist's updater (needs its installer). We need two things none of them gives us: never swapping the binary
while the room is live, and a server-controlled channel/pin. So the sender has a small updater of its own
(~300 lines) on proven parts:

- **Signature**: every release exe is signed with **minisign 2** (`minisign -S`; SLH-DSA-SHA2-128s, post-quantum,
  over the SHA-256 of the file and a trusted comment `roomcast-sender <version>`). The public key is compiled into the
  sender; the sender verifies with `minisign-verify` 0.3.2 and checks the trusted comment names the version it
  expects (no downgrade/replay of an older signed build). The secret key is only a GitHub Actions secret
  (`SENDER_SIGNING_KEY`), never in the repo.
- **Where**: GitHub Releases of `alee-ibrahim/roomcast`. Each tag `vX.Y.Z[-beta.N]` publishes
  `roomcast-sender.exe` (also the installer: run it once and it installs itself per-user + autostart),
  `roomcast-sender.exe.minisig` and `roomcast-sender-update.json` (version, channel, URLs, SHA-256).
  Stable = `releases/latest/download/roomcast-sender-update.json` (no API rate limit); beta = newest release incl.
  pre-releases (GitHub API). `update_url` in the config can point at a local mirror for venues without internet.
- **Control from the web admin**: each sender reports its version (header on its heartbeat); the admin shows it
  per sender and can set **channel** (stable/beta) and **hold** (pin to the installed version) or **pin** a
  version. The server returns that policy on every heartbeat.
- **When**: check at startup and every 6 h; download + verify in the background; **apply only when the sender is
  not the room's live source** (or at the next launch). Never restarts while streaming.
- **Swap and rollback**: the running exe is renamed to `roomcast-sender.old.exe` (Windows allows renaming a
  running exe), the new one takes its name and is started with `--updated-from <old>`; the old process waits up
  to 90 s for the new one to report healthy (config loaded, capture + encoder started). If it exits or stays
  silent, the old process restores its own exe, marks that version bad (skipped from then on) and carries on.
- **Future**: Authenticode signing of the exe (SmartScreen reputation) needs a code-signing certificate.

### Server (Docker images)

Images are tagged `X.Y.Z`, `X.Y`, `latest` and `main`. Pin `ROOMCAST_VERSION` in `.env` and update with
`docker compose pull && docker compose up -d` **between events**: restarting MediaMTX drops every stream, and
restarting the app briefly interrupts signalling. With Watchtower or similar, use monitor-only/notify mode or a
schedule outside event hours; never auto-restart during live sessions. Database migrations run at app start.

## 8. Web app

- **Viewer** `/r/<room>`: full-screen video, tap to unmute, auto-reconnect with backoff, follows the live source
  (server-sent events; the new WHEP session is opened and swapped in on its first frame, then the old one closes, no
  black gap), "waiting for the room to go live", "scan the QR in the room", diagnostics overlay.
- **Admin** (shadcn, sidebar shell, phone-first): Overview, Rooms (per-source live state, Laptop/PC switch, viewers,
  open/closed), Room detail (switch, QR, display link, devices with one-time tokens, viewer sessions + stats + revoke,
  end/start session), Devices, Sessions.
- **Entrance display** `/display/<room>#key`: full-screen QR (rotating or static).

## 9. Milestones

| # | Scope | Done when |
|---|---|---|
| M1 | Repo, PLAN, CI (lint/typecheck/test/build, Docker, Windows sender build) | CI green |
| M2 | App: rooms, devices, QR (static + rolling), sessions, WHIP/WHEP proxy, hook + API, SSE switching, stats, admin UI, OIDC + local login | CI green, screenshots at 360–1920 px clean |
| M3 | Latency CI: synthetic publisher, viewers, 30/100 load, netem, report | report artifact; numbers sent |
| M4 | Sender: capture → GPU convert → HW encode → WHIP, tray, autostart, QR overlay, measurement pattern | Windows build green |
| M5 | Deploy: compose (local + cloud), kustomize, docs (LAN guide, testing guide) | `docker compose up` works end-to-end |
| M6 | Field test in one room with the manual guide | p95 < 500 ms on venue Wi-Fi |
| M7 | Sender auto-update: signed releases, channel/hold from the admin, rollback | release workflow publishes signed exe + manifest |
| M8 | Hardening: second low-bitrate layer if needed, Authenticode, metrics | |

## 10. Open decisions

1. Default bitrate / resolution (3 Mbps 1080×1920 vs 2 Mbps 720×1280): Wi-Fi airtime and mobile data vs sharpness.
2. Second low-bitrate encode for data-saver viewers.
3. Audio: MVP is video only (room audio comes from the PA); WASAPI loopback → Opus later if wanted.
4. Authenticode code signing for the sender `.exe` (SmartScreen) — needs a certificate.
5. Viewer session max duration (default 4 h).
6. Domain and DNS provider for local-mode HTTPS (DNS-01).
