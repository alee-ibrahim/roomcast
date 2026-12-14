-- Pairing codes (PINs) are 4 characters from 0.1.8; 6-character codes made before keep working until rotated.
alter table machines drop constraint if exists machines_pairing_code_check;
alter table machines
  add constraint machines_pairing_code_check
  check (pairing_code is null or pairing_code ~ '^([2-9A-HJKMNP-Z]{4}|[2-9A-HJKMNP-Z]{6})$');
