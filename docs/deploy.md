# Deploying roomcast

Three containers do the work: the **app** (web + API), **MediaMTX** (media relay) and **Postgres**. Caddy in
front gives HTTPS. One config switch, `ROOMCAST_MODE`, picks sensible defaults for where it runs.

## Local mode (default): a server on the venue LAN

Phones on the venue Wi-Fi and the room machines all talk to a small box on the LAN. Nothing goes to the internet and
no port forwarding is needed.

1. A machine with Docker (2 cores / 2 GB RAM is plenty), fixed LAN IP, e.g. `192.168.10.20`.
2. `deploy/compose/.env`: `ROOMCAST_MODE=local`, `MEDIA_HOSTS=192.168.10.20`, `DOMAIN=cast.example.org`, secrets.
3. **HTTPS**: point `cast.example.org` (A record, public DNS is fine) at the LAN IP. Let's Encrypt cannot reach a LAN
   IP over HTTP, so get the certificate with **DNS-01**:
   - any ACME client (e.g. `lego`, `acme.sh`, certbot with a DNS plugin) writes `fullchain.pem` / `privkey.pem` into
     `deploy/compose/certs/` and you set `CADDY_TLS=tls /certs/fullchain.pem /certs/privkey.pem`; or
   - build Caddy with your DNS provider's module (`xcaddy build --with github.com/caddy-dns/<provider>`), use that
     image, and set `CADDY_TLS=tls { dns <provider> {env.DNS_API_TOKEN} }`.
   Plain HTTP also plays video (receive-only WebRTC does not need a secure context), but browsers show "not secure"
   and cookies are not marked Secure; use HTTPS for real events.
4. `docker compose up -d`, open `https://cast.example.org/admin`.

### LAN checklist

| Check | Why |
|---|---|
| Guest Wi-Fi can reach the server on TCP 443 (and 80) and **UDP + TCP 8189** | client isolation usually blocks only client↔client, but guest VLANs/firewalls often block the LAN |
| Room machines reach the server on TCP 443 and UDP 8189 | WHIP signalling + media |
| Wi-Fi capacity: ~3 Mbps per viewer at the default bitrate (30 viewers ≈ 90 Mbps per room) | 5/6 GHz, enough APs per room |
| Optional: captive portal / landing page links to the room list; entrance display shows a Wi-Fi-join QR (`WIFI:T:WPA;S:<ssid>;P:<pass>;;`) next to the room QR | two scans: join Wi-Fi, then watch |

QR codes are **static** in local mode (being on the venue Wi-Fi is the gate). Set `QR_ROTATION=true` to use rolling
codes anyway.

## Cloud mode: a public VPS

`ROOMCAST_MODE=cloud`, `MEDIA_HOSTS=<public IP>`, `DOMAIN` pointing at the VPS, `CADDY_TLS` empty (automatic
certificates). Open TCP 80/443 and **UDP + TCP 8189**. Rolling QR codes are on by default.

For networks that block UDP and port 8189 entirely, run the optional TURN server (`docker compose --profile turn up
-d`, ports 3478 UDP/TCP and 5349 TLS, certificate in `certs/`) and set `ICE_SERVERS` (see `.env.example`).

Egress is the main cost: viewers × bitrate (4 rooms × 30 viewers × 3 Mbps ≈ 360 Mbps).

## Admin sign-in

- Local admin: `ADMIN_EMAIL` + `ADMIN_PASSWORD`.
- Any OIDC provider (Entra ID, Google, Keycloak, Authentik, …): `OIDC_ISSUER`, `OIDC_CLIENT_ID`,
  `OIDC_CLIENT_SECRET`, and an allow-list `OIDC_ADMIN_EMAILS` and/or `OIDC_ADMIN_GROUPS` (`OIDC_GROUPS_CLAIM`,
  default `groups`). Redirect URI: `https://<DOMAIN>/api/auth/oidc/callback`.

## Updating the server

Images: `ghcr.io/alee-ibrahim/roomcast:X.Y.Z` (also `X.Y`, `latest`, `main`). Pin `ROOMCAST_VERSION` in `.env` and
update **between events**:

```sh
docker compose pull && docker compose up -d
```

Restarting MediaMTX drops every running stream (senders and phones reconnect within seconds); restarting the app
briefly interrupts signalling and the live-source switch. If you use Watchtower or similar, run it in
monitor-only/notify mode or on a schedule outside event hours. Database migrations run when the app starts.

## Backups

All state is in Postgres (rooms, senders, viewer sessions). Back it up like any database, e.g. nightly
`docker compose exec postgres pg_dump -U roomcast roomcast | gzip > roomcast-$(date +%F).sql.gz`, and keep copies off
the box. Restore: `gunzip -c file.sql.gz | docker compose exec -T postgres psql -U roomcast roomcast`.

## Kubernetes

`deploy/kubernetes/` has plain manifests (kustomize): app (2 replicas), MediaMTX (1 replica) with a LoadBalancer
for UDP/TCP 8189 (`externalTrafficPolicy: Local`), an Ingress and a NetworkPolicy. Bring your own Postgres and its
backups (e.g. CloudNativePG with continuous archiving) and your own secret management.
