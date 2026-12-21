-- When a machine last started publishing (WHIP accepted). The room shows the machine that started most recently by
-- this time, which every replica reads from here; LiveKit's joined_at (whole seconds, and briefly two entries for one
-- identity while a session is replaced) made the choice flip back and forth right after a takeover.
alter table machines add column published_at timestamptz;
