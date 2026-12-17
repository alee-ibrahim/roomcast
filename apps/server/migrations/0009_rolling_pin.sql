-- Rolling pairing codes (every minute, from a per-room secret; see src/pairing.ts) replace the daily PIN.
-- pairing_code / pairing_rotated_at are no longer read or written; they stay so an older image still starts.
alter table rooms add column pairing_secret text;
drop index if exists rooms_pairing_code;
