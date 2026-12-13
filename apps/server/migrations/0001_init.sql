create table rooms (
  id uuid primary key,
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$'),
  name text not null,
  -- auto: the laptop while it is publishing (it only publishes while its wall output is connected), else the PC
  live_source text not null default 'auto' check (live_source in ('auto', 'laptop', 'pc')),
  -- auto mode: hand over to the PC when the laptop picture has not changed for this long (0 = never)
  auto_idle_minutes integer not null default 0 check (auto_idle_minutes >= 0),
  -- bumped by "revoke all viewers" (rolling-QR mode): every cookie of an older epoch stops working
  epoch integer not null default 1,
  -- last time any source of the room was live; rolling-QR access ends ROOM_IDLE_EXPIRY_HOURS after it
  last_active_at timestamptz,
  qr_secret bytea not null,
  display_key_hash text,
  overlay_enabled boolean not null default true,
  created_at timestamptz not null default now()
);

create table devices (
  id uuid primary key,
  room_id uuid not null references rooms (id) on delete cascade,
  source text not null check (source in ('laptop', 'pc')),
  name text not null,
  token_hash text not null unique,
  token_prefix text not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  last_ip text,
  revoked_at timestamptz,
  -- sender auto-update: reported version and the policy the admin set
  version text,
  update_channel text not null default 'stable' check (update_channel in ('stable', 'beta')),
  update_hold boolean not null default false,
  update_pin text check (update_pin is null or update_pin ~ '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'),
  -- sender health from its heartbeat (CPU, GPU encode load, encode time, layers, ...), see src/routes/viewer.ts
  stats jsonb,
  stats_at timestamptz,
  -- last time the captured picture changed (auto source selection)
  content_changed_at timestamptz
);
create index devices_room on devices (room_id);

-- Viewer sessions exist only with rolling QR codes (cloud mode); local mode has no access gate.
create table viewer_sessions (
  id uuid primary key,
  room_id uuid not null references rooms (id) on delete cascade,
  epoch integer not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  ip text,
  user_agent text,
  last_seen_at timestamptz
);
create index viewer_sessions_room on viewer_sessions (room_id, epoch);

-- Latest playback stats per viewer connection (both modes), for the admin.
create table viewer_stats (
  id text primary key,
  room_id uuid not null references rooms (id) on delete cascade,
  session_id uuid references viewer_sessions (id) on delete set null,
  ip text,
  user_agent text,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  stats jsonb not null
);
create index viewer_stats_room on viewer_stats (room_id, last_seen_at desc);

create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  room_id uuid,
  detail jsonb
);
create index audit_log_at on audit_log (at desc);
