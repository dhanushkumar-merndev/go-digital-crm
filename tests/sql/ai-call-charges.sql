-- Who may see what an AI call cost (owner decision 2026-12-22), as the real demo users against the
-- local database, inside one transaction that is rolled back.
--
--   npm run test:ai-call-charges:sql
--
-- Each check prints "ok <what>"; the first failure stops the run with "FAILED: <what>". The real
-- cost never leaves the voice server except for the Super Admin: that fence is tested in
-- backend/crates/functions/src/voice_bridge.rs.

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;

create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
  return 'ok  ' || label;
end;
$$;

-- One fresh aal2 session for each role of the demo organization.
create temp table people as
select distinct on (r.role_key) r.role_key, p.id as user_id, gen_random_uuid() as session_id
from public.organizations o
join public.profiles p on p.organization_id = o.id and p.active
join public.user_role_assignments a on a.user_id = p.id and a.active
join public.roles r on r.id = a.role_id
where o.name = 'Go Digital Demo Motors (Test Only)'
order by r.role_key, p.created_at;
insert into auth.sessions (id, user_id, aal, created_at, updated_at)
select session_id, user_id, 'aal2', now(), now() from people;

create function pg_temp.sees_charges(wanted text) returns boolean language plpgsql as $$
declare person record;
begin
  select * into person from people where role_key = wanted;
  if not found then raise exception 'FAILED: no demo user with the role %', wanted; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', person.user_id,
    'role', 'authenticated', 'aal', 'aal2', 'session_id', person.session_id)::text, true);
  return (public.get_ai_call_marks('{}'::uuid[]) ->> 'shows_charges')::boolean;
end;
$$;

select pg_temp.expect(not pg_temp.sees_charges(role_key), role_key || ' sees no call charge')
from unnest(array['telecaller_bdc', 'sales_consultant', 'team_manager']) role_key;
select pg_temp.expect(pg_temp.sees_charges(role_key), role_key || ' sees the Credits charged')
from unnest(array['showroom_manager', 'gm_sales', 'business_owner', 'client_admin', 'system_administrator']) role_key;

-- The call page's extra detail goes to every role that may open the call, so it holds no money.
select pg_temp.expect(not exists (
  select 1 from voice.calls voice_call, jsonb_object_keys(app_private.ai_call_detail(voice_call.crm_call_id)) key
  where voice_call.crm_call_id is not null and key ~* 'cost|charge|paise|credit|inr'),
  'the call detail holds no cost');
select pg_temp.expect(not has_function_privilege('authenticated', 'app_private.ai_call_detail(uuid)', 'execute'),
  'the call detail is only read through the call result');

-- An answered AI call is charged a flat price; the list shows it and the Super Admin sees whose it is.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.expect(app_private.ai_call_credits(gen_random_uuid(), gen_random_uuid()) = 0,
  'a call that was not charged counts as 0 Credits');
create function pg_temp.refused(wanted text) returns boolean language plpgsql as $$
begin
  perform pg_temp.sees_charges(wanted);
  perform public.get_platform_ai_call_charges('{}'::uuid[]);
  return false;
exception when insufficient_privilege then return true;
end;
$$;
select pg_temp.expect(pg_temp.refused(role_key), role_key || ' cannot read what every dealership paid')
from unnest(array['showroom_manager', 'business_owner', 'client_admin']) role_key;

rollback;
