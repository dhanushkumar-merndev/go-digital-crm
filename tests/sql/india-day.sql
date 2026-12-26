-- "Today" and "this month" follow the Indian day: the database clock runs in UTC, where the day starts at
-- 5:30 in the morning in India. Rolled back.
--
--   npm run test:india-day:sql

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin if ok is not true then raise exception 'FAILED: %', label; end if; return 'ok  ' || label; end $$;
set local timezone = 'UTC';

select string_agg(p.oid::regprocedure::text, ', ' order by 1) as unpinned
from pg_proc p
where p.pronamespace in ('public'::regnamespace, 'app_private'::regnamespace)
  and regexp_replace(p.prosrc, '--[^\n]*', '', 'g') ~*
    '(\mcurrent_date\M|now\(\)::date|_(at|on|time)::date|date_trunc\(\s*''\w+''(::text)?\s*,\s*(now\(\)|[a-z_.]*_at)\s*\)|to_char\(\s*(now\(\)|[a-z_.]*_at)\s*,)'
  and not coalesce(array_to_string(p.proconfig, ',') ~* 'timezone', false) \gset
\if :{?unpinned}
select pg_temp.expect(false, 'these functions count days in UTC; add "set timezone to ''Asia/Kolkata''": ' || :'unpinned');
\endif
select pg_temp.expect(true, 'every function that counts days uses the Indian day');

-- A call made one minute after midnight in India is one of today's calls.
select c.id as call, c.assigned_user_id as caller from public.calls c join public.profiles p on p.id = c.assigned_user_id and p.active
where p.email = 'telecaller@demo.go-digital.invalid' or p.email like 'telecaller%@demo.go-digital.invalid'
order by c.started_at desc limit 1 \gset
insert into auth.sessions (id, user_id, aal, created_at, updated_at) values ('00000000-0000-4000-8000-00000000d001', :'caller', 'aal2', now(), now());
select set_config('request.jwt.claims', json_build_object('sub', :'caller', 'role', 'authenticated', 'aal', 'aal2',
  'session_id', '00000000-0000-4000-8000-00000000d001')::text, true) is not null;
update public.calls set started_at = now() - interval '40 days' where id = :'call';
select public.get_call_today_summary()::text as before \gset
update public.calls set started_at = date_trunc('day', now(), 'Asia/Kolkata') + interval '1 minute' where id = :'call';
select public.get_call_today_summary()::text as after \gset
select pg_temp.expect(:'before' <> :'after', 'a call just after midnight counts as today');
rollback;
