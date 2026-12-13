# roomcast

Watch a room's LED wall on your phone. Scan the QR code in the room and your phone shows exactly what the wall shows,
with about a quarter to half a second of delay.

- **Sender** (`sender/`, Rust, Windows tray app): captures a display (or part of it) with Windows Graphics Capture,
  encodes three simulcast layers (1080p/720p/360p) of H.264 on the GPU (Quick Sync, NVENC or AMF through Media
  Foundation) and publishes them with WHIP. Low priority, no CPU copies of frames, never touches the show output.
  Optional QR overlay on the wall that is left out of the stream. Signed auto-updates that never restart while the
  room is watching it. Starts with Windows; nobody presses anything.
- **Relay**: [LiveKit](https://github.com/livekit/livekit) server; each phone gets the layer its connection and
  screen can take, no transcoding.
- **App** (`apps/server`, `apps/web`): zero-touch viewer page, automatic Laptop/PC selection, admin for setup and
  monitoring (rooms, senders with health and versions, viewers with quality and latency), QR codes (static or
  rolling), entrance-display page. Node + Hono, React + shadcn/ui, Postgres.

```
 laptop / media PC ──WHIP simulcast──► LiveKit ──adaptive layer──► phones
          ▲                               ▲
          └─────── roomcast app ──────────┘  (tokens, rooms, QR, source selection, admin)
```

See [PLAN.md](PLAN.md) for the design, bandwidth and network requirements.

## Run it

Local mode (a small server on the venue LAN, phones on the venue Wi-Fi) or cloud mode (a public VPS), same images:

```sh
cd deploy/compose
cp .env.example .env     # set DOMAIN, MEDIA_HOST, secrets, admin login
docker compose up -d
```

Then open `https://<DOMAIN>/admin`, create a room, add its senders, and install the sender on the room's machines.
Details: [docs/deploy.md](docs/deploy.md). Kubernetes: [deploy/kubernetes](deploy/kubernetes).

## Sender

Download `roomcast-sender.exe` from the [releases](https://github.com/alee-ibrahim/roomcast/releases) and run it once
on the laptop / media PC: it installs itself for the current user, starts with Windows and opens its config file.
Paste the values the admin shows when you add a sender. Details: [docs/sender.md](docs/sender.md).

## Testing latency

- In the field: tray → *Measurement pattern* on the sender, and open the viewer with `?diag=1` (or triple-tap the
  video) for glass-to-glass latency, bitrate, loss, jitter and RTT. Guide: [docs/testing.md](docs/testing.md).
- In CI: `.github/workflows/latency.yml` runs a synthetic simulcast publisher, 3 measuring viewers and up to 97
  LiveKit load-test subscribers against the real stack, with and without `tc netem` impairment, and uploads a report.

## Development

Tooling is pinned in `mise.toml` (Node, pnpm, Rust). `pnpm install`, then `pnpm dev:server` (needs Postgres and the
env from `apps/server/src/config.ts`) and `pnpm dev:web`. `DEMO_MEDIA=true` fakes LiveKit for UI work;
`pnpm --filter @roomcast/server seed:demo` adds demo rooms.

## License

Apache-2.0
