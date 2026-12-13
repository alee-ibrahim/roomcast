create table rooms (
  id uuid primary key,
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$'),
  name text not null,
  live_source text not null default 'laptop' check (live_source in ('laptop', 'pc')),
  failover boolean not null default true,
  is_open boolean not null default true,
  epoch integer not null default 1,
  session_started_at timestamptz not null default now(),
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
  update_pin text check (update_pin is null or update_pin ~ '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$')
);
create index devices_room on devices (room_id);

create table viewer_sessions (
  id uuid primary key,
  room_id uuid not null references rooms (id) on delete cascade,
  epoch integer not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  ip text,
  user_agent text,
  last_seen_at timestamptz,
  -- latest diagnostics sample from the player (latency, loss, bitrate, ...), see src/stats.ts
  stats jsonb,
  stats_at timestamptz
);
create index viewer_sessions_room on viewer_sessions (room_id, epoch);

create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  room_id uuid,
  detail jsonb
);
create index audit_log_at on audit_log (at desc);
