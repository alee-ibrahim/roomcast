-- Per-session pairing codes replace rolling QR codes.
--   pairing_code: 6 characters shown in the QR overlay / entrance page; a viewer enters it (or scans /s/<code>?c=...)
--                 once and gets a session cookie bound to the machine and its epoch.
--   epoch:        session generation (existing column). "Disconnect all viewers" and a presenter's new share session
--                 bump it, so every cookie of the old generation stops working. A scheduled code rotation does not:
--                 viewers who are in keep watching.
alter table machines
  add column pairing_code text check (pairing_code is null or pairing_code ~ '^[2-9A-HJKMNP-Z]{6}$'),
  add column pairing_rotated_at timestamptz,
  drop column qr_secret,
  drop column last_active_at;
