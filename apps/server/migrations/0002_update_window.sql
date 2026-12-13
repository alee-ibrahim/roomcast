-- When an always-on machine may apply a staged sender update (it is always live, so "only when not live" would
-- mean never). Null = the server default (UPDATE_IDLE_MINUTES / UPDATE_WINDOW).
alter table machines
  -- apply once nobody has watched for this many minutes; 0 = never by viewer count
  add column update_idle_minutes integer check (update_idle_minutes between 0 and 1440),
  -- 'HH:MM-HH:MM' in the machine's local time (may cross midnight), or 'off'
  add column update_window text check (update_window is null or update_window = 'off'
    or update_window ~ '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-4]):[0-5][0-9]$');
