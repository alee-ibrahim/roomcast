-- Screen an always-on machine shares, picked in the admin by the sender's stable screen id (null = its config).
alter table machines add column screen_id text;
