-- No more presenter / always-on modes: every machine has Start / Stop sharing, and one option decides whether it
-- starts sharing by itself when Windows starts (always-on machines keep doing that).
alter table machines add column auto_start boolean not null default false;
update machines set auto_start = (mode = 'auto');
alter table machines drop column mode;
