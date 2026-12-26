-- The database clock runs in UTC, so "today", "this month" and "days left" changed at 5:30 in the
-- morning in India: a lead or booking from the night counted as the day before, and a date picked
-- before 5:30 could be refused as being in the future. Every function that counts days now runs on
-- the Indian day. tests/sql/india-day.sql refuses a new one that does not.
do $$
declare
  target regprocedure;
begin
  for target in
    select p.oid::regprocedure
    from pg_proc p
    where p.pronamespace in ('public'::regnamespace, 'app_private'::regnamespace)
      and regexp_replace(p.prosrc, '--[^\n]*', '', 'g') ~*
        '(\mcurrent_date\M|now\(\)::date|_(at|on|time)::date|date_trunc\(\s*''\w+''(::text)?\s*,\s*(now\(\)|[a-z_.]*_at)\s*\)|to_char\(\s*(now\(\)|[a-z_.]*_at)\s*,)'
      and not coalesce(array_to_string(p.proconfig, ',') ~* 'timezone', false)
  loop
    execute format('alter function %s set timezone to %L', target, 'Asia/Kolkata');
  end loop;
end $$;
