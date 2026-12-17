# roomcast

Meeting-style screen share to phones. A presenter clicks **Share** in the tray app; everyone in the room scans the
QR code (or opens the short link, or types the room's PIN on the start page) and watches that screen on their phone,
a quarter to half a second behind. Fixed installs such as an LED-wall PC start sharing with Windows.

- **Tray app** (`sender/`, Rust, Windows, the main UI): Start sharing / a screen / a window / a region, Stop, Share to
  any room, LIVE indicator with the viewer count, the room's link, QR and PIN (copy, or show in a window). Captures with Windows Graphics Capture,
  encodes two simulcast layers (1080p and 720p) of H.264, tuned for screen content, on the GPU (Quick Sync, NVENC or AMF through Media
  Foundation) and publishes them with WHIP. Low priority, no CPU copies of frames, never touches the show output.
  QR card (QR, short link, PIN) in a window that can go full screen on any screen. Signed auto-updates that never restart while the
  machine is on screen. Starts with Windows; nobody has to set anything up during an event.
- **Relay**: [LiveKit](https://github.com/livekit/livekit) server; each phone gets the layer its connection and
  screen can take, no transcoding.
- **App** (`apps/server`, `apps/web`): zero-touch viewer page (`/s/<room>`), rooms (a room's link, QR and PIN; its
  machines share into it, the most recent one is shown), admin for setup and monitoring (rooms, machines, links/QR,
  versions, health, viewers with quality and latency), PINs that change every minute (or open links), start page PIN entry,
  entrance-display page. Node + Hono, React +
  shadcn/ui, Postgres. One central server for all rooms.

```
 laptop / media PC ──WHIP simulcast──► LiveKit ──adaptive layer──► phones
          ▲                               ▲
          └─────── roomcast app ──────────┘  (tokens, rooms, machines, links/QR, admin)
```

See [PLAN.md](PLAN.md) for the design, bandwidth and network requirements.

## Run it

Local mode (a small server on the venue LAN, phones on the venue Wi-Fi) or cloud mode (a public VPS), same images:

```sh
cd deploy/compose
cp .env.example .env     # set DOMAIN, MEDIA_HOST, secrets, admin login
docker compose up -d
```

Then open `https://<DOMAIN>/admin`, add machines (or set `ENROLL_KEY` and let tray apps register themselves) and
install the tray app on them.
Details: [docs/deploy.md](docs/deploy.md). Kubernetes: [deploy/kubernetes](deploy/kubernetes).

## Tray app

Download `roomcast-sender.exe` from the [releases](https://github.com/alee-ibrahim/roomcast/releases) and run it once:
it installs itself for the current user, starts with Windows and opens its config file (server URL + token or
enrollment key). Details: [docs/sender.md](docs/sender.md).

## Testing latency

- In the field: open the viewer with `?diag=1` (or triple-tap the video) for startup steps, bitrate, loss, jitter
  and RTT (the sender draws nothing on screen, so glass-to-glass comes from the CI publisher or a camera check). Guide: [docs/testing.md](docs/testing.md).
- In CI: `.github/workflows/latency.yml` runs a synthetic simulcast publisher, 3 measuring viewers and up to 97
  LiveKit load-test subscribers against the real stack, with and without `tc netem` impairment, and uploads a report.

## Development

Tooling is pinned in `mise.toml` (Node, pnpm, Rust). `pnpm install`, then `pnpm dev:server` (needs Postgres and the
env from `apps/server/src/config.ts`) and `pnpm dev:web`. `DEMO_MEDIA=true` fakes LiveKit for UI work;
`pnpm --filter @roomcast/server seed:demo` adds demo machines.

## License

Apache-2.0
