-- The start page finds a channel by its PIN alone: PINs are unique among active (not revoked) channels.
create unique index machines_pairing_code_active on machines (pairing_code) where revoked_at is null and pairing_code is not null;
