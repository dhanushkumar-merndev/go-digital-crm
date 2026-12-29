-- Migration 202612280017: the bell and the lead alerts answer the same, without a check per row.
\set ON_ERROR_STOP on
begin;
create temp table who as select p.id, p.organization_id as org, p.email from public.profiles p where p.email in ('telecaller-bdc@demo.go-digital.invalid', 'sales-consultant@demo.go-digital.invalid');
create temp table sess as select w.id as user_id, gen_random_uuid() as id from who w;
insert into auth.sessions (id, user_id, created_at, updated_at, aal) select id, user_id, now(), now(), 'aal2' from sess;
insert into public.notifications (organization_id, user_id, event_type, title, body, dedupe_key) select org, id, 'TEST_BELL', 'Bell test', 'Test', 'bell-test' from who;
grant select on who, sess to authenticated;
create function pg_temp.act(e text) returns void language sql as $$ select set_config('request.jwt.claims', json_build_object('sub', w.id, 'role', 'authenticated', 'aal', 'aal2', 'session_id', s.id)::text, true) from who w join sess s on s.user_id = w.id where w.email = e $$;
grant execute on all functions in schema pg_temp to authenticated;

set local role authenticated;
select pg_temp.act('telecaller-bdc@demo.go-digital.invalid');
do $$ begin
  if (select count(*) from public.notifications where event_type = 'TEST_BELL') <> 1 then raise exception 'FAIL: a person sees their own notification, and only theirs'; end if;
  if exists (select 1 from public.notifications where user_id <> auth.uid()) then raise exception 'FAIL: somebody else''s notification is visible'; end if;
end $$;
reset role;

-- A suspended dealership shows nothing.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
update public.organizations set status = 'SUSPENDED' where id = (select org from who limit 1);
set local role authenticated;
select pg_temp.act('telecaller-bdc@demo.go-digital.invalid');
do $$ begin if exists (select 1 from public.notifications) then raise exception 'FAIL: a suspended dealership still shows the bell'; end if; end $$;
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
update public.organizations set status = 'ACTIVE' where id = (select org from who limit 1);

-- A lead nobody called: its people are told once. An old one is left alone until somebody changes it.
create temp table l as select x.id, x.organization_id from public.leads x join public.team_members m on m.user_id = x.assigned_user_id and m.team_id = x.team_id and m.active
  where x.organization_id = (select org from who limit 1) and x.assigned_user_id is not null and x.deleted_at is null
    and app_private.alert_recipient_allowed(x.organization_id, x.branch_id, x.team_id, x.assigned_user_id, x.assigned_user_id, 'lead.view')
    and not exists (select 1 from public.calls c where c.lead_id = x.id) order by x.created_at desc limit 1;
do $$ declare told integer; lead uuid := (select id from l); begin
  if lead is null then raise exception 'FAIL: no lead to test with'; end if;
  delete from public.notifications where dedupe_key = 'lead-five-minute:' || lead;
  update public.organizations set sla_open_hours_only = false where id = (select organization_id from l);
  set local session_replication_role = replica;
  update public.leads set first_contacted_at = null, lifecycle_status = 'New', created_at = now() - interval '60 days', updated_at = now() - interval '30 days' where id = lead;
  set local session_replication_role = origin;
  perform public.dispatch_crm_alerts(500);
  if exists (select 1 from public.notifications where dedupe_key = 'lead-five-minute:' || lead) then raise exception 'FAIL: an old untouched lead was announced as fresh'; end if;
  set local session_replication_role = replica;
  update public.leads set created_at = now() - interval '1 day', updated_at = now() where id = lead;
  set local session_replication_role = origin;
  perform public.dispatch_crm_alerts(500);
  select count(*) into told from public.notifications where dedupe_key = 'lead-five-minute:' || lead;
  if told = 0 then raise exception 'FAIL: nobody was told about a lead that needs a call'; end if;
  perform public.dispatch_crm_alerts(500);
  if (select count(*) from public.notifications where dedupe_key = 'lead-five-minute:' || lead) <> told then raise exception 'FAIL: told twice'; end if;
end $$;
do $$ begin
  if exists (select 1 from pg_proc where pronamespace in ('public'::regnamespace, 'app_private'::regnamespace) and prosrc ~ 'any\s*\(app_private\.[a-z_]+_branch_ids\(') then
    raise exception 'FAIL: a function asks for the branches once per row; write any ((select app_private.x_branch_ids(org))::uuid[])'; end if;
end $$;
do $$ begin
  if exists (select 1 from pg_proc where pronamespace in ('public'::regnamespace, 'app_private'::regnamespace) and prosrc ~ 'pg_timezone_names' and proname <> 'is_valid_timezone') then
    raise exception 'FAIL: use app_private.is_valid_timezone, pg_timezone_names reads 280 files'; end if;
  if app_private.is_valid_timezone('Mars/Base') or not app_private.is_valid_timezone('Asia/Kolkata') then raise exception 'FAIL: time zone check'; end if;
end $$;
select 'faster calls: ok';
rollback;

-- Reports: "All my branches" for someone with one branch is that branch (202612280022).
begin;
select set_config('request.jwt.claims', json_build_object('sub', p.id, 'role', 'authenticated', 'aal', 'aal2',
  'session_id', (select s.id from auth.sessions s where s.user_id = p.id order by s.created_at desc limit 1))::text, true) is not null as signed_in
from public.profiles p where p.email = 'digital-marketing-manager@demo.go-digital.invalid';
do $$
declare made uuid := gen_random_uuid();
begin
  perform public.request_report_export('LEADS', null, made);
  if (select branch_id from public.report_exports where request_id = made) is null then
    raise exception 'FAIL: the report did not take the only branch'; end if;
end $$;
select 'report for my branch: ok';
rollback;
