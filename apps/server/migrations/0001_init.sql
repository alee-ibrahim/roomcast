-- A machine is a sender install (tray app) and owns one permanent channel: /s/<code>.
create table machines (
  id uuid primary key,
  -- short, readable, permanent channel code (also a custom name like "hall-pc")
  code text not null unique check (code ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  name text not null,
  -- presenter: the tray has Share/Stop; auto: always publishes its configured display (fixed installs)
  mode text not null default 'presenter' check (mode in ('presenter', 'auto')),
  -- takeover: while this machine is live it is shown in that machine's channel; the owner resumes when it stops
  publish_into uuid references machines (id) on delete set null,
  token_hash text not null unique,
  token_prefix text not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  last_ip text,
  revoked_at timestamptz,
  -- channel
  qr_secret bytea not null,
  -- bumped by "revoke all viewers" (rolling-QR mode)
  epoch integer not null default 1,
  display_key_hash text,
  overlay_enabled boolean not null default true,
  -- last time the channel showed a live picture; rolling-QR access ends ROOM_IDLE_EXPIRY_HOURS after it
  last_active_at timestamptz,
  -- sender auto-update: reported version and the policy the admin set
  version text,
  update_channel text not null default 'stable' check (update_channel in ('stable', 'beta')),
  update_hold boolean not null default false,
  update_pin text check (update_pin is null or update_pin ~ '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'),
  -- sender health from its heartbeat (CPU, GPU encode load, encode time, layers, ...)
  stats jsonb,
  stats_at timestamptz,
  check (publish_into is null or publish_into <> id)
);

-- Viewer sessions exist only with rolling QR codes (cloud mode); local mode has no access gate.
create table viewer_sessions (
  id uuid primary key,
  machine_id uuid not null references machines (id) on delete cascade,
  epoch integer not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  ip text,
  user_agent text,
  last_seen_at timestamptz
);
create index viewer_sessions_machine on viewer_sessions (machine_id, epoch);

-- Latest playback stats per viewer (both modes), for the admin.
create table viewer_stats (
  id text primary key,
  machine_id uuid not null references machines (id) on delete cascade,
  session_id uuid references viewer_sessions (id) on delete set null,
  ip text,
  user_agent text,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  stats jsonb not null
);
create index viewer_stats_machine on viewer_stats (machine_id, last_seen_at desc);

create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  machine_id uuid,
  detail jsonb
);
create index audit_log_at on audit_log (at desc);
