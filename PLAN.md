# roomcast — plan

Audience members in an event room scan a QR code and watch, on their own phone, exactly what the room's LED wall
shows, with under half a second of latency. **Zero-touch**: nobody on staff operates anything during an event.

- Scale: ~10 rooms, 3–4 live at once, ~30 viewers each; designed for 100+ per room.
- Sources per room: a presentation laptop (Intel Core Ultra, 9:16 area) and a media-server PC (Resolume Arena 7,
  RTX 5080), both feeding a NovaStar VX2000 Pro. No capture cards: the screen is captured on the machine itself.
- **Local-first**: default deployment is a small server on the venue LAN, phones on the venue Wi-Fi, no port
  forwarding, no internet. A **cloud mode** (public VPS) is a config switch on the same code.

Versions were looked up from the registries on 2026-12-13/14.

## 1. Architecture

```
 laptop ─┐ WHIP, simulcast q/h/f (via the app)        LiveKit 1.14 (SFU)        per-phone layer choice
 PC     ─┼──────────────────────────────────────────►  no transcoding  ──────►  (bandwidth + player size)
         │                                              ▲                        phones: livekit-client
         └─ tray app ── heartbeat ── roomcast app ──────┘ tokens, room API, presence
            (QR overlay, test pattern)   (Node, Postgres, admin, auto source selection, SSE)
```

- **Sender** (`sender/`, Rust, Windows tray app): Windows Graphics Capture → D3D11 video processor (crop, scale,
  BGRA→NV12, one blit per layer) → hardware H.264 (Media Foundation hardware MFT: Quick Sync / NVENC / AMF), three
  simulcast layers (360p ~0.4 Mbps, 720p ~1.5 Mbps, 1080p ~3 Mbps for a 1080×1920 wall) → WebRTC (`str0m`) WHIP.
  Starts with Windows, publishes and reconnects on its own; no staff controls.
- **Relay**: **LiveKit server 1.14** (single node, no Redis). Senders publish with WHIP straight into LiveKit
  (native WHIP endpoint, simulcast rids from the SDP), no Ingress and no transcoding. One LiveKit room per roomcast
  room; sender identities `src-laptop` / `src-pc`; viewers are hidden subscribers `v-<id>`.
- **App** (`apps/server`, `apps/web`): Node 26 + Hono 5, React 19 + shadcn/ui, Postgres 19. Issues LiveKit tokens,
  proxies sender WHIP (device token → publisher token), reads presence from LiveKit's room API, picks the live
  source, pushes it to phones (server-sent events), stores sender health and viewer stats; admin for setup and
  monitoring only.

### Relay decision: LiveKit (switched from MediaMTX)

The user asked for adaptive quality (simulcast, each phone gets the layer its connection can take).

- **MediaMTX 1.22.1** accepts simulcast WHIP (OBS multitrack), but each rid becomes a separate track of the path;
  readers get tracks, there is **no per-reader layer selection** and no bandwidth estimation driving it. Adaptive
  quality would need one path per layer and our own client-side switching heuristics.
- **LiveKit 1.14** is an SFU built for this: per-subscriber congestion control picks the simulcast layer from the
  receiver's bandwidth estimate, and `adaptiveStream` in the client also limits the layer to the player's size.
  Since 1.9+ the server has a **native WHIP endpoint** (`/whip/v1`, simulcast rids applied, #5004), so no Ingress
  service and no Redis for a single node. It also brings an embedded TURN server, token auth, room/participant
  APIs (presence, viewer counts, disconnect) and a load tester (`lk perf load-test`).
- Cost: the viewer page uses the LiveKit JS SDK (livekit-client 2.26) instead of a 150-line WHEP player; signalling
  needs a WebSocket path (`/lk` behind the reverse proxy). Ports: UDP 7882 (all media, muxed) + TCP 7881 fallback.
- Not used: the LiveKit Rust SDK for publishing (it would bring libwebrtc, ~100 MB of C++ build and its own
  encoders); the sender keeps `str0m` + Media Foundation hardware encoders and publishes with WHIP.

### Sender details (Rust 1.100.1)

| Concern | Choice |
|---|---|
| Capture | Windows Graphics Capture (`windows` 0.101), monitor item, cursor and border off, `MinUpdateInterval` = 1/fps; frames stay on the GPU |
| Layers | one `ID3D11VideoProcessor` blit per layer from one staging copy; NV12 out |
| Encode | one hardware H.264 MFT per layer (D3D11-aware, async), CBR, low-latency, no B-frames, GOP 2 s, keyframe per layer on PLI |
| WebRTC | `str0m` 0.26 (sans-IO, pure Rust), simulcast send with rids q/h/f, WHIP through the app |
| Low impact | `BELOW_NORMAL` priority, lowered DXGI GPU thread priority, own D3D11 device, no CPU readback, frame rate capped, static screens re-sent at 4 fps only |
| Measured | heartbeat reports process CPU %, GPU **Video Encode** engine % for our process (PDH, as Task Manager), encode time, fps, dropped frames, layers; shown per sender in the admin |
| QR overlay | topmost click-through window on the wall, `WDA_EXCLUDEFROMCAPTURE` keeps it out of the stream |
| Test pattern | small captured barcode of the server-synced clock for glass-to-glass measurement |
| Updates | signed auto-update, see §7 |

GPU budget: three encodes at 1080p+720p+360p ≈ 1.5× the pixels of one 1080p encode. Quick Sync on Core Ultra
encodes several 4K streams in real time, so the expected Video Encode load is single-digit %; the admin shows the
real number per sender (`gpuEncodePct`) and `simulcast = false` in the sender config falls back to one layer.

## 2. Zero-touch operation

| Who | What happens without anyone touching anything |
|---|---|
| Senders | start with Windows, publish as soon as their display exists, reconnect forever (backoff ≤ 15 s), auto-update only while not live |
| Live source | **automatic** (default per room): the laptop while it is publishing, otherwise the PC (see below); the admin can override per room |
| Viewers | scan once; the page auto-plays (muted video, no buttons), follows source changes without a black gap and recovers by itself forever (network changes, server or sender restarts); no time limit, no rescans |
| Access | local mode: **no gate** (being on the venue network is the gate), static QR per room; cloud mode: rolling QR, and a scan stays valid **as long as the room is in use** — it ends only after the room has had no live source for `ROOM_IDLE_EXPIRY_HOURS` (default 12) |
| Admin | setup and monitoring only (rooms, senders, versions, health, viewers, stats); optional manual override and "revoke all viewers" (cloud mode, for leaked links) |

### Automatic source selection

1. **NovaStar VX2000 Pro**: its published control protocol (VX Pro Series Control Protocol V1.0.0, TCP port 15200,
   frames `55 aa …` with a 0x5555-based checksum) documents only reading the device model ID, setting brightness and
   loading presets — **no command to read the current input or layer source**. The full protocol is confidential.
   So reading the wall's input over the network is not feasible with public documentation; if NovaStar provides
   a status command later, it plugs into the same selector (open item).
2. **Heuristic (implemented)**: the laptop sender captures the display that is the laptop's output to the VX2000 Pro
   and only publishes while that display exists, so "laptop is publishing" means "laptop is connected to the wall".
   Auto mode shows the laptop while it publishes, else the PC. Optional per-room setting: hand over to the PC when the
   laptop picture has not changed for N minutes (the sender reports when its picture last changed).
3. Manual override per room (Laptop / PC) for the rare case the heuristic is wrong; if the chosen source is offline,
   phones still fall back to the other one.

## 3. Deployment modes

`ROOMCAST_MODE=local` (default) or `cloud`; same images and compose file.

| | local (default) | cloud |
|---|---|---|
| Where | mini PC / VM on the venue LAN | public VPS |
| Media address (`MEDIA_HOST` → LiveKit `NODE_IP`) | the server's LAN IP | the VPS public IP |
| HTTPS | for testing: `tls internal` (Caddy local CA, install its root on test phones); for real events: a domain pointed at the LAN IP with a DNS-01 certificate | automatic certificates |
| Access | no gate, static QR | rolling QR, session valid while the room is in use |
| TURN | none | LiveKit's embedded TURN if needed |

Domain: decided later; until then `tls internal`.

### LAN requirements (local mode)

1. A server with Docker (2–4 cores, 4 GB RAM), fixed LAN IP.
2. Guest Wi-Fi and the room machines must reach it on TCP 443/80, **UDP 7882** and **TCP 7881** (client isolation
   usually blocks only client↔client; check guest-VLAN-to-LAN rules).
3. Wi-Fi capacity: phones on good Wi-Fi take the 3 Mbps layer; weak ones drop to 1.5 or 0.4 Mbps automatically.
   Plan ~3 Mbps per viewer of airtime (30 viewers ≈ 90 Mbps per room).
4. HTTPS for real events: a domain with an A record to the LAN IP and a DNS-01 certificate. Optional: captive-portal
   link and a Wi-Fi-join QR on the entrance display.

### Network requirements (cloud mode)

Public IPv4; inbound TCP 80/443, **UDP 7882**, **TCP 7881** (media cannot go through an HTTP tunnel); optional TURN
TLS 5349 / UDP 3478; egress ≈ viewers × their layer (≤ 360 Mbps for 4×30 at the top layer, ≤ 1.2 Gbps for 4×100).

## 4. Bandwidth and latency

| Item | Value |
|---|---|
| Sender upload per source | ~4.9 Mbps (3 + 1.5 + 0.4), constant regardless of viewers |
| Viewer download | 3 / 1.5 / 0.4 Mbps by layer (≈ 1.35 / 0.68 / 0.18 GB per hour) |
| Relay egress, 4 × 30 / 4 × 100 viewers | ≤ 360 Mbps / ≤ 1.2 Gbps |

Latency budget on a LAN: capture ≤ 33 ms, convert + hardware encode 5–15 ms, SFU forwarding < 5 ms, network 2–20 ms,
jitter buffer 30–100 ms, display 16–33 ms → **target < 500 ms glass-to-glass, expected 150–300 ms**.

## 5. Measurement and testing (priority)

- **Built-in**: clock sync (`/api/time`); sender measurement pattern (barcode of the synced clock); viewer
  diagnostics (`?diag=1` / triple-tap): glass-to-glass, layer, resolution, fps, bitrate, RTT, jitter, jitter
  buffer, loss, freezes, reconnects, startup; every viewer posts stats every 5 s; the admin shows per-viewer rows,
  room averages and the layer mix; senders report CPU, GPU encode %, encode time, fps, dropped frames.
- **CI** (`latency.yml`): the real stack on a GitHub runner with host networking; a Chromium publisher draws the
  barcode at 1080×1920/30 fps and publishes 3-layer simulcast with WHIP through the app; 3 measuring viewer pages;
  load from `lk perf load-test` subscribers to 30 and 100; `tc netem` scenarios (20±5 ms + 1 % loss,
  50±20 ms + 3 % loss on the loopback). Report artifact + job summary, sent via Telegram.
- **Manual** (`docs/testing.md`): real sender in measurement mode + iPhone/Android on the venue Wi-Fi; targets:
  p95 < 500 ms, startup < 2 s, source switch < 1 s with no black, recovery < 5 s, sender GPU encode and CPU < 5 %,
  no dropped frames in Resolume; plus a camera cross-check.

## 6. Deployment artefacts

- `ghcr.io/alee-ibrahim/roomcast` (app + web), `livekit/livekit-server:v1.14.0`, `caddy:2.11.9-alpine`,
  `postgres:19.0-alpine3.25`.
- `deploy/compose/` (app, Postgres, LiveKit, Caddy with `/lk` → LiveKit), `deploy/livekit.yaml`,
  `deploy/kubernetes/` (kustomize; LiveKit with a UDP/TCP LoadBalancer).
- Config via env; admin login local and/or OIDC. State is only Postgres: `pg_dump` backups documented.

## 7. Updates

### Windows sender: signed auto-update

Options looked at: Velopack 1.2, `self_update` 1.4, cargo-dist's updater. None gives "never swap while the room is
watching" or a server-controlled channel/pin, so the sender has a small updater on proven parts:

- Release exe signed with **minisign 2** (SLH-DSA, post-quantum) with trusted comment `roomcast-sender <version>`;
  public key compiled in; verified with `minisign-verify` 0.3.2; the secret key is only the Actions secret
  `SENDER_SIGNING_KEY`.
- GitHub Releases of `alee-ibrahim/roomcast`: `roomcast-sender.exe` (also the installer: installs per-user +
  autostart on first run), `.minisig`, `roomcast-sender-update.json`. Stable = latest release, beta = newest
  including pre-releases; `update_url` for a local mirror (venues without internet).
- Admin sets channel (stable/beta) or hold per sender and sees each sender's version.
- Check at start and every 6 h; download + verify in the background; apply only when the sender is **not the live
  source** (or paused / next launch). Rename-swap + start new + wait 90 s for its health report, else restore the old
  exe and never retry that version.
- Future: Authenticode signing (certificate needed).

### Server (Docker images)

Tags `X.Y.Z`, `X.Y`, `latest`, `main`. Pin `ROOMCAST_VERSION`; `docker compose pull && docker compose up -d`
**between events** (restarting LiveKit drops all streams for a few seconds; everything reconnects by itself).
Watchtower-style tools: notify/monitor-only or a schedule outside event hours.

## 8. Web app

- **Viewer** `/r/<room>`: full-screen muted video, no controls, auto-recovering, seamless source switch,
  diagnostics overlay.
- **Admin** (shadcn, sidebar, phone-first): Overview, Rooms (Auto / Laptop / PC, live state, viewers), Room detail
  (why this source, idle hand-over, QR on/off, QR + entrance link, senders with health, viewers with layer/latency),
  Senders (status, version, update policy, CPU/GPU load), Viewers.
- **Entrance display** `/display/<room>#key`: full-screen QR.

## 9. Milestones

| # | Scope | Done when |
|---|---|---|
| M1 | Repo, PLAN, CI | done |
| M2 | App on LiveKit: zero-touch access, auto source, tokens, presence, stats, admin | CI green, screenshots clean |
| M3 | Latency CI with simulcast publisher, lk load test, netem | report sent |
| M4 | Sender: simulcast hardware encode, WHIP to LiveKit, health metrics, overlays | Windows build green |
| M5 | Deploy docs (local + cloud, tls internal, DNS-01) | `docker compose up` works end-to-end |
| M6 | Field test with the manual guide; measure Quick Sync load with 3 layers | p95 < 500 ms on venue Wi-Fi, GPU < 5 % |
| M7 | Sender auto-update in use | first signed release |
| M8 | Hardening: Authenticode, metrics dashboards, NovaStar status if NovaStar provides a read command | |

## 10. Open decisions

1. Domain + DNS provider for local-mode HTTPS (decided later; `tls internal` meanwhile).
2. NovaStar: ask NovaStar for a status/read-input command of the VX Pro protocol (would replace the heuristic).
3. Idle hand-over default (off; per room).
4. Audio: video only for now.
5. Authenticode signing certificate.
