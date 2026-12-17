# Deploying roomcast

Four containers: the **app** (web + API), **LiveKit** (media relay, SFU), **Postgres** and **Caddy** (HTTPS; it also
routes `/lk/*` to LiveKit's WebSocket signalling). `ROOMCAST_MODE` picks defaults for where it runs.

## Local mode (default): a server on the venue LAN

Phones on the venue Wi-Fi and the room machines talk to a small box on the LAN. No internet, no port forwarding,
phones pair with the room's code (in the QR, on the screen) once and keep watching until disconnected; see
"Access" below. One central server serves all rooms; see PLAN.md §5 for sizing and a standby box.

> **LiveKit needs real UDP.** Run the stack on a **Linux** host (bare metal or a VM with a bridged NIC). Do not run
> the LiveKit container behind **Docker Desktop** port forwarding on Windows or macOS: Docker Desktop relays UDP
> into its VM and drops packets under load (measured: ~15 % loss on a 1 ms LAN path, so phones froze after the first
> frames). If the server has to be a Windows or macOS machine, run LiveKit natively (the official
> `livekit-server` binary for Windows/macOS with `--config deploy/livekit.yaml`, `LIVEKIT_KEYS` and `NODE_IP` in its
> environment), keep the other containers in Docker, and point the app (`LIVEKIT_URL`) and Caddy's `/lk` route at
> `host.docker.internal:7880`. Docker's host networking also works where it binds to the real NIC (Linux).

1. A machine with Docker (2–4 cores, 4 GB RAM), fixed LAN IP, e.g. `192.168.10.20`. Linux preferred, see above.
2. `deploy/compose/.env` from `.env.example`: `ROOMCAST_MODE=local`, `MEDIA_HOST=192.168.10.20`,
   `DOMAIN=cast.example.org` (or any name your LAN DNS resolves to the box), secrets, admin login.
3. HTTPS:
   - **Testing**: `CADDY_TLS=tls internal` (the default in `.env.example`). Caddy issues a certificate from its own
     local CA. Phones show a warning until you install the root:
     `docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .` and install it on the test phones
     (iOS: AirDrop/mail it, then Settings → General → About → Certificate Trust Settings). On iPhones this is
     required, not optional: tapping through the warning loads the page, but WebKit still refuses the video
     server's WebSocket on the untrusted certificate, so the page stays on "Connecting" (the viewer then says
     "Can't reach the video server"). Android Chrome carries the exception over to the WebSocket.
   - **Real events**: point a real domain (public DNS A record) at the LAN IP and get a certificate with **DNS-01**
     (Let's Encrypt cannot reach a LAN IP over HTTP). Either an ACME client (`lego`, `acme.sh`, certbot with a DNS
     plugin) writes `fullchain.pem` / `privkey.pem` to `deploy/compose/certs/` and you set
     `CADDY_TLS=tls /certs/fullchain.pem /certs/privkey.pem`, or build Caddy with your DNS provider's module
     (`xcaddy build --with github.com/caddy-dns/<provider>`) and use `CADDY_TLS=tls { dns <provider> {env.DNS_API_TOKEN} }`.
4. `docker compose up -d`, open `https://<DOMAIN>/admin`, add machines (or set `ENROLL_KEY` in `.env` so tray apps
   register themselves).

### LAN checklist

| Check | Why |
|---|---|
| Guest Wi-Fi reaches the server on TCP 443 (and 80), **UDP 7882** and **TCP 7881** | client isolation usually blocks only client↔client, but guest VLANs often block the LAN |
| Room machines reach the server on TCP 443, UDP 7882 / TCP 7881 | WHIP signalling + media |
| Wi-Fi capacity: ~1–3.5 Mbps per viewer for slides, up to 8 Mbps for video (weak phones drop to the 720p layer, ≤ 1.6 Mbps, automatically) | 30 viewers ≈ 30–105 Mbps of airtime per room (240 Mbps for video) |
| Optional: captive portal links to the viewer pages; entrance display shows a Wi-Fi-join QR (`WIFI:T:WPA;S:<ssid>;P:<pass>;;`) | join Wi-Fi, then scan the screen's QR |

## Cloud mode: a public VPS

`ROOMCAST_MODE=cloud`, `MEDIA_HOST=<public IP>`, `DOMAIN` pointing at the VPS, `CADDY_TLS` empty (automatic
certificates). Open TCP 80/443, **UDP 7882** and **TCP 7881**.

## Access

Rooms own the link (`/s/<code>`), QR, PIN and viewers; machines (tray apps) are assigned to a room in the admin and
can share into any room from the tray (Share to). While several machines share into one room, the one that started
last is shown. A newly enrolled PC gets its own room named after it.

`ACCESS_MODE=pairing` (default): each room has a 4-character code (PIN) shown next to its QR (QR window, entrance
display, admin). Scanning the QR pairs the phone; or open the link and type the code. A paired phone keeps watching,
with no time limit, until it is disconnected. The code **rolls every minute** (derived from a per-room secret and the
minute, so every replica agrees and nothing is stored) and is accepted **only in its own minute**: it dies at the
minute boundary. Everywhere it is shown (QR window, tray menu, entrance display, admin) the expiry is shown too
("Expires in 42 s", countdown ring) and the next code appears on time; a phone that sends a code that just expired is
told "That code just changed, use the new one on the screen". Viewers who are in keep watching (their cookie, not the code). "New link" replaces the room's secret, so
every code handed out so far stops working. (Until 0.1.18 the PIN changed once a day at `PAIRING_ROTATE_AT`; that
setting is gone.) The tray menu and the admin have "Disconnect everyone" and "New link (disconnects
everyone)". `ACCESS_MODE=off`: anyone who can reach the server watches.

The start page (`https://<host>/`) asks only for the PIN: PINs are unique among rooms, so the PIN finds
the room, pairs the phone and opens `/s/<room>` (no code in the address bar). Older 6-character codes still
work there and in their links until they rotate.

Guessing is limited three ways, all counting wrong codes only (a roomful of phones behind one address pairs at once):
10 a minute per address; 30 a minute per room across all addresses (`PAIR_CHANNEL_LIMIT`), which locks that
room's code entry for 60 s; and 30 a minute on the start page across all addresses (`PAIR_GLOBAL_LIMIT`), which
pauses the start page for 60 s. While locked, an address with no wrong code of its own still gets in (QR scans,
people typing the right PIN), so a guesser spread over many addresses gets at most one try per address per lock.

The math: there are 31^4 = 923,521 PINs and each room has 1 valid one at any moment (this minute's).
With N rooms a random guess on the start page hits some room with p = N / 923,521 (N = 20: about 1 in 46,000). The global cap allows about 30 guesses a minute (plus one per never-seen address while paused) however
many addresses are used, so finding any room takes about 923,521 / (30 × N) minutes on average: about 1,540
minutes (1 day) for N = 20, 10 days for N = 2. On a single room's link the per-room cap gives about 11 days on
average. A code is only good until its minute ends, so a photo of a screen stops working within a minute; a lucky hit only lets someone watch what is
already on the room's screen; "New link (disconnects everyone)" ends it.

## Viewers off the venue network (TURN, no inbound ports)

For phones that are not on the venue Wi-Fi (mobile data, another site) while the server stays on the LAN with no
port forwarding: the web app goes out through a tunnel (Cloudflare Tunnel or any reverse proxy that passes
WebSockets: `/lk/rtc` is LiveKit's signalling socket), and the media goes through a TURN relay.

- `TURN_PROVIDER=cloudflare` + `CLOUDFLARE_TURN_KEY_ID` / `CLOUDFLARE_TURN_KEY_API_TOKEN` (a Cloudflare Realtime
  TURN key). The app mints short-lived credentials (`TURN_TTL_SECONDS`, default 24 h; shared by viewers and renewed
  at half-life) and hands them to each viewer with its join token. The key never reaches browsers. Or
  `TURN_PROVIDER=static` with `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` (your own coturn).
- `MEDIA_NAT_IPS=auto` (or the address itself): the public IPv4 address LiveKit's outgoing traffic leaves from.
  LiveKit keeps advertising only its LAN address (`NODE_IP`), so phones on the LAN connect directly as before. A
  TURN relay only forwards packets from addresses the phone has a permission for, and the phone makes permissions
  for the addresses in LiveKit's candidates, so the viewer adds a copy of each private candidate with this address.
  LiveKit sends its connectivity checks out to the phone's relay address, the relay now accepts them, and ICE
  connects through the relay: no inbound port, the server only makes outbound UDP. `auto` asks `STUN_SERVER`
  (default `stun.cloudflare.com:3478`) every 10 minutes. LiveKit must be allowed to send UDP to the internet (any
  port: relay ports are assigned per session).
- Behind a tunnel, a whole venue reaches the app from one public address: raise `JOIN_RATE_LIMIT` (viewer joins per
  address per minute, default 60) to more than the audience, e.g. 600.
- The viewer's diagnostics (and the admin's viewer list, "via TURN") show which path a phone uses. Relayed traffic
  is billed by the TURN provider (Cloudflare: per GB sent to phones).

Very restrictive networks: enable LiveKit's embedded TURN in `deploy/livekit.yaml` (`turn:` section; TLS 5349 or
443 on a second IP, UDP 3478).

Egress is the main cost: viewers × the layer they get (~1–3.5 Mbps each for slides, ≤ 8 Mbps for video).

## Admin sign-in

- Local admin: `ADMIN_EMAIL` + `ADMIN_PASSWORD`.
- Any OIDC provider (Entra ID, Google, Keycloak, Authentik, …): `OIDC_ISSUER`, `OIDC_CLIENT_ID`,
  `OIDC_CLIENT_SECRET`, allow-list `OIDC_ADMIN_EMAILS` and/or `OIDC_ALLOWED_GROUPS` (comma list of group IDs from
  the token's groups claim; `OIDC_ADMIN_GROUPS` is the older name, both work; `OIDC_GROUPS_CLAIM`, default
  `groups`). Everyone else is refused with a message on the sign-in page. Redirect URI:
  `https://<DOMAIN>/api/auth/oidc/callback`.
- SSO only: `LOCAL_LOGIN=off` hides and disables the email/password form even when `ADMIN_EMAIL`/`ADMIN_PASSWORD`
  are set, and `/admin` goes straight to the identity provider (except after signing out or a refusal).
  `LOCAL_LOGIN` is `auto` by default (on when both are set); `on` makes startup fail without them.
  **Break-glass** (identity provider down): set `LOCAL_LOGIN=on` (keep `ADMIN_EMAIL`/`ADMIN_PASSWORD` in the
  secret) and restart; set it back to `off` afterwards.

### Entra ID

1. App registration, single tenant, platform **Web**, redirect URI as above; a client secret.
2. Token configuration → **Add groups claim** → *Groups assigned to the application*, ID token: *Group ID*.
3. Enterprise application → Properties → **Assignment required** = Yes; Users and groups → add the admin group(s).
4. `OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0`, `OIDC_ALLOWED_GROUPS=<group object id>`,
   `OIDC_LABEL="Sign in with Microsoft"`. The server must reach `login.microsoftonline.com:443`.

"Groups assigned to the application" keeps the claim small. With "all security groups", a user in more than ~200
groups gets no list (Entra "group overage"); roomcast does not call Microsoft Graph and refuses such a sign-in with
a message saying so.

## Updating the server

Images: `ghcr.io/alee-ibrahim/roomcast:X.Y.Z` (also `X.Y`, `latest`, `main`). Pin `ROOMCAST_VERSION` in `.env` and
update **between events**: `docker compose pull && docker compose up -d`. Restarting LiveKit drops every stream for
a few seconds (senders and phones reconnect by themselves); restarting the app briefly interrupts source switching.
With Watchtower or similar, use monitor/notify mode or a schedule outside event hours. Migrations run at app start.

## Standby server

Keep a second box (or VM) with the same `deploy/compose` folder and `.env`, restore the primary's nightly `pg_dump`
into it, and switch the domain's DNS record (or a virtual IP) and `MEDIA_HOST` over when needed. Tray apps and phones
reconnect by themselves; links and QR codes stay valid because they live in the database.

## Backups

All state is in Postgres (machines, links, viewer stats). Nightly:
`docker compose exec postgres pg_dump -U roomcast roomcast | gzip > roomcast-$(date +%F).sql.gz`, copies kept off
the box. Restore: `gunzip -c file.sql.gz | docker compose exec -T postgres psql -U roomcast roomcast`.

## Kubernetes

`deploy/kubernetes/` (kustomize): app (2 replicas), LiveKit (1 replica) with a LoadBalancer for UDP 7882 / TCP 7881
(`externalTrafficPolicy: Local`, set `NODE_IP` to its address), Ingress for the app and `/lk` → LiveKit. Bring your
own Postgres and its backups, and your own secret management.
