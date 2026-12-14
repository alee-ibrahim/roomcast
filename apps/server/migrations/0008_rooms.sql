-- Rooms own the link (/s/<code>), QR, PIN and viewer sessions; machines (tray apps) are assigned to a room and can
-- share into any room. Replaces takeover. Every machine's channel becomes a room with the same id, code, name, PIN
-- and epoch, so existing links, QRs and viewer sessions keep working; a machine that took another one over joins
-- that machine's room (its own room stays, empty, until an admin deletes it).
create table rooms (
  id uuid primary key,
  code text not null unique check (code ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  name text not null,
  pairing_code text check (pairing_code is null or pairing_code ~ '^([2-9A-HJKMNP-Z]{4}|[2-9A-HJKMNP-Z]{6})$'),
  pairing_rotated_at timestamptz,
  -- bumped by "Disconnect everyone": every viewer session of an older epoch ends
  epoch integer not null default 1,
  display_key_hash text,
  created_at timestamptz not null default now()
);
create unique index rooms_pairing_code on rooms (pairing_code) where pairing_code is not null;

insert into rooms (id, code, name, pairing_code, pairing_rotated_at, epoch, display_key_hash, created_at)
  select id, code, name, pairing_code, pairing_rotated_at, epoch, display_key_hash, created_at
    from machines where revoked_at is null;

alter table machines add column room_id uuid references rooms (id) on delete restrict;
-- the room the machine shares into right now (tray "Share to"), for its WHIP session; null = its own room
alter table machines add column sharing_room_id uuid references rooms (id) on delete set null;
update machines m set room_id = case when exists (select 1 from rooms r where r.id = m.publish_into) then m.publish_into else m.id end
  where m.revoked_at is null;

delete from viewer_sessions where machine_id not in (select id from rooms);
delete from viewer_stats where machine_id not in (select id from rooms);
alter table viewer_sessions drop constraint viewer_sessions_machine_id_fkey;
alter table viewer_sessions rename column machine_id to room_id;
alter table viewer_sessions add constraint viewer_sessions_room_id_fkey foreign key (room_id) references rooms (id) on delete cascade;
alter table viewer_stats drop constraint viewer_stats_machine_id_fkey;
alter table viewer_stats rename column machine_id to room_id;
alter table viewer_stats add constraint viewer_stats_room_id_fkey foreign key (room_id) references rooms (id) on delete cascade;

drop index if exists machines_pairing_code_active;
alter table machines
  drop column publish_into,
  drop column pairing_code,
  drop column pairing_rotated_at,
  drop column epoch,
  drop column display_key_hash;
