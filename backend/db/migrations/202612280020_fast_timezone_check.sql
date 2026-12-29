-- 23 calls (every desk's list and dashboard) looked the time zone up in pg_timezone_names, which reads
-- some 280 files from disk, about 30 ms a call. app_private.is_valid_timezone keeps the names in a table.
insert into app_private.valid_timezones (name) values ('Asia/Kolkata'), ('Asia/Calcutta'), ('UTC') on conflict do nothing;
do $$
declare f record;
begin
  for f in select pg_get_functiondef(p.oid) as def from pg_proc p
    where p.prokind = 'f' and p.pronamespace in ('public'::regnamespace, 'app_private'::regnamespace)
      and p.prosrc ~ 'exists \(select 1 from pg_catalog\.pg_timezone_names where name = (target_timezone|zone)\)'
  loop
    execute regexp_replace(f.def, 'exists \(select 1 from pg_catalog\.pg_timezone_names where name = (target_timezone|zone)\)',
      'app_private.is_valid_timezone(\1)', 'g');
  end loop;
end $$;
