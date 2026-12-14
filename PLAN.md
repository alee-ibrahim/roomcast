# roomcast — plan (v5)

**Meeting-style screen share to phones.** A presenter clicks *Share* in the roomcast tray app; everyone in the room
scans the QR code (or opens the short link) and watches that screen on their phone, with under half a second of
delay. Fixed installs (e.g. the PC driving an LED wall) share all the time. Nobody on staff operates anything
during an event.

- Scale: ~10 rooms, 3–4 live shares at once, 30–100 viewers each.
- Local-first: one central server on the venue LAN; a cloud mode (public VPS) is a config switch on the same code.
- Versions looked up from the registries on 2026-12-13/14.

## 1. Model: machines and their channels (no rooms)

- A **machine** is a Windows PC/laptop with the roomcast tray app. Each machine owns one **channel**: a permanent
  short link `/s/<code>` (4 readable characters such as `k7m2`, or a custom name like `hall-pc`) and its QR code,
  printable and reusable. The QR always shows whatever that machine shares.
- **Mode per machine** (set in the admin): **presenter** (tray Share/Stop) or **always-on** (shares its configured
  display all the time, for fixed installs).
- **Takeover** (the LED-wall pair): a machine can be set to *take over* another machine's channel. While the laptop
  shares, the PC's channel shows the laptop; when it stops, the PC's picture comes back. One printed QR on the wall
  keeps working. One level only, most recent share wins if several take over the same channel.
- No ad-hoc links, no rooms, no multiple shares per channel, no audio, no Q&A (out of scope for now).

## 2. Architecture

```
 tray app (presenter or always-on) ─ WHIP, simulcast h/f ─► roomcast app ─► LiveKit 1.14 (SFU, no transcoding)
   Share / Stop, LIVE · N watching,          (machine token → publisher token)        │ per-phone layer
   link + QR (copy / show on screen)                                                    ▼ (bandwidth, size)
 phones: /s/<code> ── join (token) + SSE (what to show) ──────────────────────── livekit-client player
 admin web: machines, modes, takeover, links/QR, versions, health, viewers
```

- **Sender** (`sender/`, Rust, Windows tray app): Windows Graphics Capture of a display, part of it or a window →
  D3D11 video processor (crop/scale/NV12, one blit per layer) → hardware H.264 per simulcast layer (Media
  Foundation: Quick Sync / NVENC / AMF) → `str0m` WHIP. Low priority, frames never leave the GPU.
- **Relay**: LiveKit server 1.14, single node, no Redis. One LiveKit room per channel (`c-<code>`); a takeover machine
  publishes into the taken-over channel's room. Publishers `src-<code>`, viewers hidden `v-<channel>.<id>`.
- **App** (`apps/server`, `apps/web`): Node 26 + Hono 5, React 19 + shadcn/ui, Postgres 19. Issues tokens, proxies
  WHIP, reads presence from LiveKit, decides what each channel shows, pushes it to phones (SSE), stores machine
  health and viewer stats. Admin is for setup and monitoring only.

### Relay decision: LiveKit (MediaMTX dropped in v4)

MediaMTX 1.22 accepts simulcast WHIP but exposes each layer as a separate track with no per-viewer layer selection.
LiveKit selects the layer per subscriber from bandwidth estimation (and the requested size), has a native
WHIP endpoint (simulcast rids, no Ingress, no Redis on one node), room APIs for presence/viewer counts/disconnect, an
embedded TURN server and a load tester. The sender keeps `str0m` + Media Foundation hardware encoders (LiveKit's Rust
SDK would bring libwebrtc and its own encoders).

### Layers: 1080p + 720p only (v0.1.2)

Two simulcast layers, rids `h` (720p, 2.4 Mbps mean / 3.2 peak) and `f` (full, up to 1080p, 6 / 8 Mbps; v0.1.3:
peak-constrained VBR, long GOP with keyframes on request, so a static slide converges to sharp text at ~1–3.5 Mbps
instead of blurring with every 2 s keyframe at 3 Mbps CBR); no 360p layer and no option
for one (screen text is unreadable below 720p). Screen content keeps resolution under congestion and loses frame rate
instead: encoders get the display-remoting scenario, the sender drops frames rather than scaling, the CI publisher uses
`contentHint = "text"` + `maintain-resolution`, and viewers always request the full layer (v0.1.3: no
`adaptiveStream` sizing; it sized by the player box and gave 720p in landscape full screen on 1.875 DPR phones). LiveKit maps two rids to low/high and
switches a phone to 720p only when its own bandwidth estimate requires it. `simulcast = false` sends one layer.

## 3. Tray app (the main UI)

| | presenter | always-on |
|---|---|---|
| Share | *Share a screen* ▸ (each display, plus the config's region), *Share a window* ▸ (open windows), *Stop sharing* | shares `display` (+ `region`) from boot; *Pause* for maintenance |
| LIVE indicator | red tray icon + a topmost **"● LIVE · N watching"** pill on the shared screen (excluded from capture) | tray icon |
| Link and QR | menu shows the link; *Copy link*; *Show QR code on screen* (corner overlay, excluded from capture) | QR overlay optional (e.g. on the wall) |
| Viewer count | live from the server (5 s heartbeat) | same |

Setup without an admin per laptop: the config may hold the server's `ENROLL_KEY` instead of a token; the app
registers itself on first start (presenter mode, random 4-character link) and stores its token. Or the admin adds
the machine and pastes the token. Also: autostart, auto-reconnect forever, signed auto-update (§8), measurement
pattern for latency tests.

## 4. Zero-touch viewing and access

- The phone page auto-plays (muted video, no controls), follows takeovers without a black gap (same LiveKit room:
  subscribe new, swap on first frame; other room: rejoin) and recovers by itself forever.
- **Access (`ACCESS_MODE`, default `pairing`)**: every channel has a 6-character pairing code (no 0/O, 1/I/L) that is
  part of its link: `/s/<channel>/<code>`. The QR, Copy link, the tray overlay, the entrance display and the admin all
  give that full link and show no separate code. Opening it pairs at once, sets a signed cookie (bound to the channel
  and its session generation, no time limit: viewers keep watching until disconnected) and the address bar drops to
  `/s/<channel>` so a forwarded address does not carry the code. `/s/<channel>?c=<code>` (older links) still works;
  the bare `/s/<channel>` asks for the code only as a fallback (cookie cleared, link typed without the code).
  - New code: when a presenter starts a new share session (the previous audience is disconnected), on demand ("New
    code" in the admin), and for always-on machines daily at `PAIRING_ROTATE_AT` (default 04:00; viewers who are in
    keep watching).
  - Tray menu and admin: "Disconnect all viewers" and "Disconnect all & new code" (removes everyone from LiveKit and
    ends their sessions; they need the new link or QR).
  - `ACCESS_MODE=off`: anyone who can reach the server watches (`/s/<channel>` only, printable permanent QR).
  - Rolling (time-window) QR codes were dropped in v0.1.3 in favour of this.

## 5. One central server

All ~10 rooms use **one** server (LiveKit + app + Postgres + Caddy) on the venue LAN.

| | Sizing |
|---|---|
| Work | forwarding only (no decoding/encoding): SRTP + packet routing per viewer |
| Load | 4 live shares × 30–100 viewers × ~1–3.5 Mbps (slides; up to 8 Mbps peak for video) = 120 Mbps – 1.4 Gbps egress, worst case 3.2 Gbps; ingest ~10 Mbps peak per share |
| Box | 4–8 cores, 8 GB RAM, **2.5 GbE recommended** (1 GbE for slides-only rooms); SSD for Postgres |
| CPU budget | LiveKit forwards a few hundred 3 Mbps subscribers per core; ~2–4 cores busy at the 400-viewer peak |

**Standby / spare**: a second identical box (or VM) with the same compose files and `.env`, Postgres restored nightly
from the primary's `pg_dump`. Failover = move the DNS record / virtual IP of the domain and `MEDIA_HOST` to the
spare (or give the spare the primary's IP) and `docker compose up -d`; tray apps and phones reconnect by themselves
(links, QR codes and tokens live in the database, so they keep working). Everything is stateless except Postgres.

## 6. Deployment modes and network

`ROOMCAST_MODE=local` (default) or `cloud`.

| | local (default) | cloud |
|---|---|---|
| Where | central server on the venue LAN | public VPS |
| Media address (`MEDIA_HOST`) | the server's LAN IP | the VPS public IP |
| HTTPS | testing: `tls internal` (Caddy local CA); events: real domain → LAN IP with a DNS-01 certificate (domain decided later) | automatic certificates |
| Access | pairing code (default) or off | pairing code |

LAN: guest Wi-Fi and all machines reach the server on TCP 443/80, **UDP 7882**, **TCP 7881**; ~1–3.5 Mbps of Wi-Fi
airtime per viewer for slides, up to 8 Mbps for video (weaker phones get the 720p layer, ≤ 3.2 Mbps, automatically).
Cloud: public IPv4 with TCP 80/443, UDP 7882, TCP 7881 (+ optional TURN TLS 5349 / UDP 3478).

## 7. Measurement and testing (priority)

- Built-in: clock sync; sender measurement pattern (barcode of the synced clock); viewer diagnostics (`?diag=1` /
  triple-tap: glass-to-glass, layer, fps, bitrate, RTT, jitter, loss, freezes, reconnects, startup); viewer stats
  every 5 s → admin per channel; machine health (CPU %, GPU Video Encode %, encode time, layers) → admin.
- CI (`latency.yml`): real stack, Chromium publisher (1080×1920 barcode, simulcast WHIP as an always-on machine), 3
  measuring viewers, `lk perf load-test` to 30 / 100 viewers, `tc netem` impairment; report artifact; fails without
  samples.
- Manual (`docs/testing.md`): target p95 < 500 ms on venue Wi-Fi, startup < 2 s, takeover switch < 1 s without black,
  recovery < 5 s, sender GPU encode and CPU < 5 % with 2 layers on Quick Sync.

## 8. Updates

- **Tray app**: signed auto-update (minisign 2, key compiled in, secret only in Actions `SENDER_SIGNING_KEY`), from
  GitHub Releases (`roomcast-sender.exe` = installer + update, `.minisig`, `roomcast-sender-update.json`) or a mirror;
  channel stable/beta or hold per machine in the admin; check at start + every 6 h; applied only while the machine
  is not on screen; rename-swap with health check and rollback. No Authenticode signing (decided: not needed).
- **Server**: image tags `X.Y.Z` / `X.Y` / `latest` / `main`; `docker compose pull && up -d` between events; no
  auto-restart during live sessions (Watchtower in notify mode at most).

## 9. Admin web (setup and monitoring)

Overview (live shares, viewers, machines online, relay status), Machines (cards: status, link, viewers, takeover,
load, version; add machine with one-time token), Machine detail (mode, takeover, QR overlay, link/QR + print +
entrance-display link, health, update policy, viewers with layer/latency, revoke all in cloud mode), Viewers.

## 10. Milestones

| # | Scope | Status / done when |
|---|---|---|
| M1 | Repo, CI, plan | done |
| M2 | LiveKit relay, simulcast sender, zero-touch viewer | done in PR #1 (v4) |
| M3 | v5: machines/channels, takeover, tray presenter UI, enrollment, admin rework | PR #1, CI green + screenshots clean |
| M4 | Latency CI producing numbers | report with samples sent |
| M5 | Field test: ThinkPad Quick Sync 2-layer load, venue Wi-Fi latency | p95 < 500 ms, GPU < 5 % |
| M6 | First signed release; standby server drill | |

## 11. Open decisions

1. Domain + DNS provider for local-mode HTTPS (`tls internal` until then).
2. NovaStar VX Pro: no public read-input command (TCP 15200 protocol covers brightness/presets only); takeover makes
   it unnecessary for the laptop/PC case.
3. Later: audio, several shares per channel, Q&A.
