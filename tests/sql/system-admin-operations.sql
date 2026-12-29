-- System Administrator operations: branch limits, failed events, handover, automation rules, system
-- alerts and sign-in rules, as real demo users, inside one transaction that is rolled back.
--
--   npm run test:system-admin-operations:sql
--
-- Each check prints "ok <what>"; the first failure stops the run with "FAILED: <what>".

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
create function pg_temp.expect_error(statement text, message text, label text) returns text language plpgsql as $$
begin
  begin
    execute statement;
  exception when others then
    if sqlerrm = message then return 'ok  ' || label; end if;
    raise exception 'FAILED: % (got %)', label, sqlerrm;
  end;
  raise exception 'FAILED: % (no error)', label;
end;
$$;
create function pg_temp.act_as(user_id uuid, level text default 'aal2') returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', level, 'session_id', (select s.id from auth.sessions s where s.user_id = act_as.user_id
      and s.aal::text = 'aal2' order by s.created_at desc limit 1))::text, true);
$$;
create function pg_temp.as_service() returns void language sql as $$
  select set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;
create function pg_temp.keys(role_id uuid) returns text[] language sql as $$
  select array_agg(p.permission_key order by p.permission_key) from public.role_permissions rp
  join public.permissions p on p.id = rp.permission_id where rp.role_id = keys.role_id;
$$;
create function pg_temp.ver(role_id uuid) returns timestamptz language sql as $$
  select updated_at from public.roles where id = role_id;
$$;

-- ------------------------------------------------------------------ setup
select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
select id as ca from public.profiles where email = 'client-admin@demo.go-digital.invalid' \gset
select id as sa from public.profiles where email = 'system-administrator@demo.go-digital.invalid' \gset
select id as tc from public.profiles where email = 'telecaller-bdc-2@demo.go-digital.invalid' \gset
select id as r_ca from public.roles where organization_id = :'org' and role_key = 'client_admin' \gset
select id as r_bo from public.roles where organization_id = :'org' and role_key = 'business_owner' \gset
select id as r_sa from public.roles where organization_id = :'org' and role_key = 'system_administrator' \gset
select id as r_tc from public.roles where organization_id = :'org' and role_key = 'telecaller_bdc' \gset
select id as r_fin from public.roles where organization_id = :'org' and role_key = 'finance_manager' \gset
select id as r_acc from public.roles where organization_id = :'org' and role_key = 'accessories_executive' \gset
select (array_agg(id order by name))[1] as b1, (array_agg(id order by name))[2] as b2,
  (array_agg(id order by name))[3] as b3
from public.branches where organization_id = :'org' and active and deleted_at is null \gset
insert into auth.sessions (id, user_id, aal, created_at, updated_at) values
  (gen_random_uuid(), :'ca', 'aal2', now(), now()), (gen_random_uuid(), :'sa', 'aal2', now(), now()),
  (gen_random_uuid(), :'tc', 'aal2', now(), now());
-- Anyone added by hand would take a branch or stand in as another Client Admin.
select pg_temp.as_service();
update public.profiles p set active = false
from public.user_role_assignments a join public.roles r on r.id = a.role_id
where a.user_id = p.id and a.active and a.organization_id = :'org' and p.active
  and r.role_key in ('system_administrator', 'client_admin') and p.id not in (:'sa', :'ca');
select pg_temp.expect(:'ca' <> '' and :'sa' <> '' and :'b3' <> '', 'the demo admins and three branches exist');

-- New people, provisioned exactly as crm-api does it.
create function pg_temp.add_user(actor uuid, email text, role_id uuid, scope public.data_scope,
  branch uuid default null, branches uuid[] default '{}', mode text default 'USER_ADMIN')
returns uuid language plpgsql as $$
declare new_id uuid := gen_random_uuid();
begin
  perform pg_temp.as_service();
  insert into auth.users (id, email) values (new_id, add_user.email);
  perform public.provision_tenant_user(actor, new_id, add_user.email, split_part(add_user.email, '@', 1),
    null, null, role_id, scope, branch, branches, '{}', true, false, gen_random_uuid(), mode);
  return new_id;
end;
$$;
create function pg_temp.change_user(actor uuid, person uuid, role_id uuid, scope public.data_scope,
  branch uuid, branches uuid[], is_active boolean, mode text default 'USER_ADMIN')
returns jsonb language plpgsql as $$
begin
  perform pg_temp.as_service();
  return public.update_tenant_user_administration(actor, person,
    (select version from public.profiles where id = person), (select full_name from public.profiles where id = person),
    null, null, role_id, scope, branch, branches, '{}', is_active, true, gen_random_uuid(), mode);
end;
$$;


-- ------------------------------------------------------------------ branch limits
select pg_temp.add_user(:'ca', 'ops-one@test.invalid', :'r_sa', 'ONE_BRANCH', :'b1') as sa1 \gset
insert into auth.sessions (id, user_id, aal, created_at, updated_at) values (gen_random_uuid(), :'sa1', 'aal2', now(), now());

-- ── Auto call: the connection and its scripts (202612280018) ─────────────────────────────
select pg_temp.act_as(:'sa');
select public.save_voice_ai_connection(:'org', null, 'Ops voice', 'ALL_BRANCHES', '{}', null) ->> 'connection_id' as ops_voice \gset
select pg_temp.expect((select status::text from public.connected_accounts where id = :'ops_voice') = 'CONNECTED', 'an all-branches System Administrator adds the Auto call connection');
select public.save_voice_ai_connection(:'org', :'ops_voice', 'Ops voice', 'ONE_BRANCH', array[:'b1']::uuid[], null);
select pg_temp.expect((select scope_mode::text from public.connected_accounts where id = :'ops_voice') = 'ONE_BRANCH', 'and changes its branches');
select pg_temp.expect_error(format($q$update public.connected_accounts set status = 'PENDING' where id = %L$q$, :'ops_voice'), 'CONNECTED_ACCOUNT_SERVER_FIELDS_IMMUTABLE', 'any other write is still guarded');
select pg_temp.expect(public.get_ai_voice_agent_settings() ? 'agents', 'and opens the scripts');
select pg_temp.act_as(:'sa1');
select pg_temp.expect_error(format($q$select public.save_voice_ai_connection(%L, null, 'Ops voice 2', 'ALL_BRANCHES', '{}', null)$q$, :'org'), 'BRANCH_SCOPE_DENIED', 'one of one branch cannot save it for every branch');

create function pg_temp.alert(branch uuid) returns jsonb language sql as $$
  select jsonb_build_object('name', 'Ops check', 'event_type', 'LEAD_LOST', 'branch_id', branch,
    'severity', 'INFO', 'notify_owner', true, 'enabled', true);
$$;
select pg_temp.act_as(:'sa');
select public.save_alert_rule(null, null, pg_temp.alert(null)) ->> 'id' as wide_rule \gset
select public.save_alert_rule(null, null, pg_temp.alert(:'b2')) ->> 'id' as b2_rule \gset
select pg_temp.act_as(:'sa1');
select public.save_alert_rule(null, null, pg_temp.alert(:'b1')) ->> 'id' as b1_rule \gset
select pg_temp.expect(:'b1_rule' <> '', 'a branch System Admin adds an alert rule for the own branch');
select pg_temp.expect_error(format('select public.save_alert_rule(null, null, pg_temp.alert(%L))', :'b2'),
  'BRANCH_NOT_IN_SCOPE', 'but not for another branch');
select pg_temp.expect_error('select public.save_alert_rule(null, null, pg_temp.alert(null))',
  'ALL_BRANCHES_REQUIRED', 'and not for all branches');
select pg_temp.expect_error(format('select public.save_alert_rule(%L, 1, pg_temp.alert(%L))', :'wide_rule', :'b1'),
  'ALL_BRANCHES_REQUIRED', 'a dealership-wide rule cannot be pulled into the own branch');
select pg_temp.expect_error(format('select public.delete_alert_rule(%L, 1)', :'wide_rule'),
  'ALL_BRANCHES_REQUIRED', 'nor removed');
select pg_temp.expect_error(format('select public.delete_alert_rule(%L, 1)', :'b2_rule'),
  'BRANCH_NOT_IN_SCOPE', 'nor can another branch''s rule be removed');
select public.get_alert_rules() as seen \gset
select pg_temp.expect(not exists (select 1 from jsonb_array_elements(:'seen'::jsonb -> 'rules') r where r ->> 'id' = :'b2_rule')
  and exists (select 1 from jsonb_array_elements(:'seen'::jsonb -> 'rules') r where r ->> 'id' = :'wide_rule' and r ->> 'can_edit' = 'false')
  and exists (select 1 from jsonb_array_elements(:'seen'::jsonb -> 'rules') r where r ->> 'id' = :'b1_rule' and r ->> 'can_edit' = 'true')
  and jsonb_array_length(:'seen'::jsonb -> 'branches') = 1,
  'the list shows own rules, dealership-wide ones as view only, and no other branch');
select pg_temp.expect_error(format('select public.create_draft_template(%L, %L, %L, %L)', 'Ops', 'SMS', 'Hello', gen_random_uuid()),
  'ALL_BRANCHES_REQUIRED', 'shared templates are view only for a branch System Admin');
select pg_temp.expect_error('select public.update_lead_alert_settings(5)', 'ALL_BRANCHES_REQUIRED', 'so is the first-call alert');
select pg_temp.expect_error('select public.update_lead_sla_minutes(60)', 'ALL_BRANCHES_REQUIRED', 'and the lead SLA');
select pg_temp.act_as(:'sa');
select pg_temp.expect((public.delete_alert_rule(:'b2_rule', 1) ->> 'deleted')::boolean, 'an all-branches System Admin changes any rule');
select pg_temp.expect(public.create_draft_template('Ops', 'SMS', 'Hello', gen_random_uuid()) ->> 'status' = 'DRAFT', 'and shared templates');

-- ------------------------------------------------------------------ failed and unmatched events
select pg_temp.as_service();
insert into public.connected_accounts (id, organization_id, provider_key, display_name, scope_mode, status, created_by)
values (gen_random_uuid(), :'org', 'website', 'Ops one', 'ONE_BRANCH', 'CONNECTED', :'ca') returning id as c1 \gset
insert into public.connected_accounts (id, organization_id, provider_key, display_name, scope_mode, status, created_by)
values (gen_random_uuid(), :'org', 'website', 'Ops two', 'ONE_BRANCH', 'CONNECTED', :'ca') returning id as c2 \gset
insert into public.integration_branch_mappings (organization_id, connected_account_id, branch_id, external_resource_type, external_resource_id)
values (:'org', :'c1', :'b1', 'CONNECTION_SCOPE', :'b1'), (:'org', :'c2', :'b2', 'CONNECTION_SCOPE', :'b2');
insert into public.provider_events (id, organization_id, connected_account_id, provider_event_id, event_type, payload_hash, status, payload, attempt_count, safe_error_code, received_at)
select gen_random_uuid(), :'org', v.c::uuid, v.k, 'OPS_TEST', md5(v.k), v.s, '{"phone":"9999999999"}'::jsonb, 8, 'OPS_FAILED', now()
from (values (:'c1','ops-1','FAILED'), (:'c1','ops-2','UNMAPPED'), (:'c1','ops-3','PROCESSED'), (:'c2','ops-4','FAILED')) v(c,k,s);
select id as e1 from public.provider_events where provider_event_id = 'ops-1' and connected_account_id = :'c1' \gset
select id as e4 from public.provider_events where provider_event_id = 'ops-4' and connected_account_id = :'c2' \gset
select pg_temp.act_as(:'sa1');
select public.get_tenant_provider_event_issues() as issues \gset
select pg_temp.expect((:'issues'::jsonb ->> 'total')::int = 2, 'a branch System Admin sees only the own branch''s failed events');
select pg_temp.expect(:'issues' not like '%9999999999%', 'and never what the customer sent');
select pg_temp.expect_error(format('select public.retry_tenant_provider_events(%L, null, gen_random_uuid())', :'e4'),
  'PROVIDER_EVENT_NOT_FOUND', 'another branch''s event cannot be retried');
select pg_temp.expect_error(format('select public.ignore_tenant_provider_event(%L, %L, gen_random_uuid())', :'e4', 'not needed'),
  'PROVIDER_EVENT_NOT_FOUND', 'or ignored');
select pg_temp.expect(public.ignore_tenant_provider_event(:'e1', 'test lead only', gen_random_uuid()) ->> 'status' = 'IGNORED', 'a failed event is ignored with a reason');
select pg_temp.expect((public.retry_tenant_provider_events(null, :'c1', gen_random_uuid()) ->> 'retried')::int = 1, 'retry all takes the rest of that connection');
select pg_temp.expect((select status = 'RETRY' and attempt_count = 0 from public.provider_events where provider_event_id = 'ops-2' and connected_account_id = :'c1'), 'and queues it from the start');
select pg_temp.expect_error(format('select public.retry_tenant_provider_events(null, %L, gen_random_uuid())', :'c1'),
  'PROVIDER_EVENT_NOT_FAILED', 'nothing is retried twice');
select pg_temp.expect((public.get_tenant_system_health_extras() #>> '{kpis,errors_24h}')::int = 0, 'dealership-wide error counts stay with all-branches admins');
select pg_temp.act_as(:'tc');
select pg_temp.expect_error('select public.get_tenant_provider_event_issues()', 'PERMISSION_DENIED', 'a telecaller sees none of this');

-- ------------------------------------------------------------------ handover
select id as sc from public.profiles where email = 'sales-consultant-6@demo.go-digital.invalid' \gset
select id as fin from public.profiles where email = 'finance-executive@demo.go-digital.invalid' \gset
create temp table before_work as select * from app_private.open_work_items(:'org', :'sc');
create temp table before_done as
  select (select count(*) from public.bookings where assigned_user_id = :'sc' and status in ('DELIVERED', 'CANCELLED')) as bookings,
    (select count(*) from public.followups where assigned_user_id = :'sc' and status <> 'OPEN') as followups;
select pg_temp.act_as(:'sa');
select public.get_user_open_work(:'sc') as work \gset
select pg_temp.expect((:'work'::jsonb ->> 'total')::int = (select count(*) from before_work) and (:'work'::jsonb ->> 'total')::int > 100,
  'the open work of a consultant is counted: ' || (:'work'::jsonb ->> 'total'));
select pg_temp.expect(jsonb_array_length(:'work'::jsonb -> 'receivers') > 0
  and not exists (select 1 from jsonb_array_elements(:'work'::jsonb -> 'receivers') r where r ->> 'id' = :'sc'), 'with the colleagues who may take it');
select :'work'::jsonb #>> '{receivers,0,id}' as mate \gset
select pg_temp.act_as(:'tc');
select pg_temp.expect_error(format('select public.get_user_open_work(%L)', :'sc'), 'PERMISSION_DENIED', 'a telecaller cannot see or move it');
select pg_temp.act_as(:'sa');
select pg_temp.expect_error(format('select public.hand_over_user_work(%L, %L, %L, gen_random_uuid())', :'sc', :'sc', 'leaving us'),
  'HANDOVER_RECEIVER_INVALID', 'work cannot go back to the same person');
select pg_temp.expect((public.hand_over_user_work(:'sc', :'fin', 'leaving us', gen_random_uuid()) ->> 'moved')::int = 0
  or not exists (select 1 from public.leads where assigned_user_id = :'fin'), 'leads never go to someone who may not sell');
create temp table steps (n int, moved int, failed int, remaining int);
do $$
declare r jsonb; i int := 0; req uuid := gen_random_uuid();
begin
  loop
    i := i + 1;
    r := public.hand_over_user_work((select id from public.profiles where email = 'sales-consultant-6@demo.go-digital.invalid'),
      null, 'leaving us', req, false, 500);
    insert into steps values (i, (r ->> 'moved')::int, (r ->> 'failed')::int, (r ->> 'left')::int);
    exit when (r ->> 'moved')::int = 0 or i > 20;
  end loop;
end $$;
select pg_temp.expect((select sum(moved) from steps) > 0 and (select sum(failed) from steps) = 0, 'everything is shared out, nothing fails');
select pg_temp.expect((select remaining from steps order by n desc limit 1) = 0, 'and nothing open is left');
select pg_temp.expect(not exists (select 1 from before_work b join public.leads l on l.id = b.item_id
    where b.kind = 'LEAD' and (l.assigned_user_id = :'sc'
      or not exists (select 1 from public.team_members m where m.user_id = l.assigned_user_id and m.team_id = l.team_id and m.active and m.eligible_for_qualified_leads))),
  'every lead has a consultant of its own team');
select pg_temp.expect(not exists (select 1 from before_work b join public.followups f on f.id = b.item_id join public.leads l on l.id = f.lead_id
    where b.kind = 'FOLLOWUP' and b.with_lead and f.assigned_user_id <> l.assigned_user_id), 'follow-ups went with their lead');
select pg_temp.expect(not exists (select 1 from before_work b join public.bookings k on k.id = b.item_id join public.leads l on l.id = k.lead_id
    where b.kind = 'BOOKING' and b.with_lead and k.assigned_user_id <> l.assigned_user_id), 'so did open bookings');
select pg_temp.expect((select count(distinct l.assigned_user_id) from before_work b join public.leads l on l.id = b.item_id where b.kind = 'LEAD') > 1
  or jsonb_array_length(:'work'::jsonb -> 'receivers') = 1, 'the leads are shared between people');
select pg_temp.expect((select bookings from before_done) = (select count(*) from public.bookings where assigned_user_id = :'sc' and status in ('DELIVERED', 'CANCELLED'))
  and (select followups from before_done) = (select count(*) from public.followups where assigned_user_id = :'sc' and status <> 'OPEN'), 'finished work stays with the old person');
select pg_temp.expect((select count(*) from public.lead_assignment_history where previous_owner_id = :'sc' and reason = 'leaving us')
  = (select count(*) from before_work where kind = 'LEAD'), 'each lead keeps a record of who had it');
select pg_temp.expect(exists (select 1 from public.notifications where event_type = 'work.handed_over' and resource_id = :'sc'::uuid)
  and not exists (select 1 from public.notifications where event_type = 'work.handed_over' and resource_id = :'sc'::uuid group by user_id having count(*) > 1),
  'each new owner is told once');

-- A finance executive's cases, by desk
select pg_temp.act_as(:'sa');
select (public.get_user_open_work(:'fin') ->> 'total')::int as fin_total \gset
select pg_temp.expect((:'fin_total')::int = 0 or (public.hand_over_user_work(:'fin', null, 'on long leave', gen_random_uuid(), false, 500) ->> 'moved')::int > 0,
  'department cases move to the same desk: ' || :'fin_total');
select pg_temp.expect(not exists (select 1 from public.finance_cases c where c.updated_at = now() and c.assigned_user_id is not null
  and not exists (select 1 from app_private.finance_desk_users(:'org', c.branch_id) u where u = c.assigned_user_id)), 'and only to people of that desk and branch');

-- Everyone else of that kind, to prove no stage of a lead is refused
select pg_temp.expect((select count(*) from public.leads l join before_work b on b.item_id = l.id and b.kind = 'LEAD' where l.lifecycle_status = 'New')
  = (select count(*) from before_work b join public.leads l on l.id = b.item_id where b.kind = 'LEAD' and l.lifecycle_status = 'New' and l.assigned_user_id <> :'sc'),
  'an own New enquiry moves too and stays New');

-- Someone already disabled, seen from one branch
select id as gone from public.profiles where email = 'sales-consultant-5@demo.go-digital.invalid' \gset
select pg_temp.as_service();
select public.update_tenant_user_administration(:'ca', p.id, p.version, p.full_name, p.phone, p.employee_id, a.role_id,
  a.data_scope, a.scope_branch_id, coalesce(a.selected_branch_ids, '{}'),
  array(select team_id from public.team_members m where m.user_id = p.id and m.active), false, p.mfa_required, gen_random_uuid(), 'USER_ADMIN') as disabled
from public.profiles p join public.user_role_assignments a on a.user_id = p.id and a.active where p.id = :'gone' \gset
select pg_temp.act_as(:'sa');
select public.get_work_without_owner() as stuck \gset
select pg_temp.expect(exists (select 1 from jsonb_array_elements(:'stuck'::jsonb -> 'people') p where p ->> 'id' = :'gone' and (p ->> 'leads')::int > 0),
  'leads of a disabled person are listed');
select pg_temp.expect((public.hand_over_user_work(:'gone', null, 'left last week', gen_random_uuid(), false, 50) ->> 'moved')::int = 50, 'and can still be handed over');
select (select count(*) from public.leads l where l.assigned_user_id = :'gone' and l.branch_id = :'b1' and l.deleted_at is null
  and l.lifecycle_status <> 'Lost' and not exists (select 1 from public.bookings b where b.lead_id = l.id and b.status = 'DELIVERED')) as in_b1 \gset
select pg_temp.act_as(:'sa1');
select pg_temp.expect(coalesce((select (p ->> 'leads')::int from jsonb_array_elements(public.get_work_without_owner() -> 'people') p where p ->> 'id' = :'gone'), 0)
  = (:'in_b1')::int, 'a branch System Admin counts only the own branch: ' || :'in_b1');

-- ==================================================================== automation rules that run
select pg_temp.as_service();
update public.automation_rules set enabled = false where module = 'ADMIN' and enabled;
select pg_temp.act_as(:'sa');
create temp table rule_ids (name text, id uuid);
grant all on rule_ids to authenticated, service_role;
create function pg_temp.rule(n text, event text, branch uuid, conditions jsonb, actions jsonb, on_now boolean default true) returns uuid language plpgsql as $$
declare v uuid; begin
  v := (public.save_admin_automation(null, null, jsonb_build_object('name', n, 'event_type', event, 'branch_id', branch,
    'conditions', conditions, 'actions', actions), on_now, gen_random_uuid()) ->> 'id')::uuid;
  insert into rule_ids values (n, v); return v; end $$;
select pg_temp.rule('New lead call', 'LEAD_CREATED', :'b1', '{"sources":["Walk-in"]}', '[{"type":"FOLLOWUP","text":"Call the new lead","give_to":"OWNER","due_minutes":30,"priority":"HIGH"},{"type":"TASK","text":"Check papers","give_to":"OWNER","due_minutes":60},{"type":"NOTIFY","text":"New walk-in lead","give_to":"MANAGER"}]') as r_new \gset
select pg_temp.rule('Hot lead', 'LEAD_TEMPERATURE_CHANGED', null, '{"temperatures":["HOT"]}', '[{"type":"NOTIFY","text":"Lead turned hot","give_to":"OWNER"}]') as r_hot \gset
select pg_temp.rule('Switched off', 'LEAD_CREATED', null, '{}', '[{"type":"NOTIFY","text":"Should not run","give_to":"OWNER"}]', false) as r_off \gset
select pg_temp.expect_error($q$select public.save_admin_automation(null, null, '{"name":"Bad","event_type":"LEAD_CREATED","actions":[{"type":"TASK","text":"Check it","give_to":"MANAGER","due_minutes":30}]}', true, gen_random_uuid())$q$, 'AUTOMATION_TASK_NEEDS_TASK_PAGE', 'a task needs someone with a Tasks page');
select pg_temp.expect_error($q$select public.save_admin_automation(null, null, '{"name":"Bad","event_type":"SEND_SMS","actions":[]}', true, gen_random_uuid())$q$, 'INVALID_AUTOMATION_EVENT', 'only known events are accepted');

select pg_temp.as_service();
-- Rules made in this same transaction start now; the records below are dated a moment later.
create function pg_temp.lead(n text, src text, branch uuid, team uuid, owner uuid) returns uuid language plpgsql as $$
declare v uuid := gen_random_uuid(); begin
  insert into public.leads (id, organization_id, branch_id, team_id, source, customer_name, phone, normalized_phone, lifecycle_status, assigned_user_id, created_at)
  select v, t.organization_id, branch, team, src, n, x.phone, x.phone, 'New', owner, now() + interval '1 second'
  from public.teams t, (select '+9170' || lpad((random() * 99999999)::int::text, 8, '0') as phone) x where t.id = team;
  return v; end $$;
select m.team_id as rule_team, t.branch_id as rule_branch from public.team_members m join public.teams t on t.id = m.team_id where m.user_id = :'tc' and m.active limit 1 \gset
select pg_temp.expect(:'rule_branch' = :'b1', 'the test telecaller works in the first branch');
select pg_temp.lead('Rule walk-in', 'Walk-in', :'b1', :'rule_team', :'tc') as l_yes \gset
select pg_temp.lead('Rule website', 'Website', :'b1', :'rule_team', :'tc') as l_no \gset
select pg_temp.lead('Rule waiting', 'Walk-in', :'b1', :'rule_team', null) as l_wait \gset
select public.run_admin_automations(500) as ran \gset
select pg_temp.expect((:'ran'::jsonb ->> 'runs')::int = 1 and (:'ran'::jsonb ->> 'failed')::int = 0, 'one matching lead, one run: ' || :'ran');
select pg_temp.expect((select count(*) from public.followups where lead_id = :'l_yes' and assigned_user_id = :'tc' and reason = 'Call the new lead' and status = 'OPEN' and priority = 'HIGH') = 1, 'the follow-up exists for the owner');
select pg_temp.expect((select next_followup_at is not null from public.leads where id = :'l_yes'), 'and shows on the lead');
select pg_temp.expect((select count(*) from public.tasks where lead_id = :'l_yes' and assigned_user_id = :'tc' and title = 'Check papers') = 1, 'so does the task');
select pg_temp.expect(exists (select 1 from public.notifications n join public.team_members m on m.user_id = n.user_id and m.member_type = 'TEAM_MANAGER'
  where n.event_type = 'AUTOMATION_RULE' and n.resource_id = :'l_yes'), 'the team manager is told');
select pg_temp.expect(not exists (select 1 from public.followups where lead_id in (:'l_no', :'l_wait')), 'another source is left alone, and a lead without an owner waits');
select pg_temp.expect((public.run_admin_automations(500) ->> 'runs')::int = 0, 'a second pass does nothing again, and no rule starts another');
insert into public.lead_temperature_history (organization_id, lead_id, from_temperature, to_temperature, created_at)
values (:'org', :'l_no', 'WARM', 'HOT', now() + interval '2 seconds'), (:'org', :'l_no', 'HOT', 'COLD', now() + interval '3 seconds');
select pg_temp.expect((public.run_admin_automations(500) ->> 'runs')::int = 1, 'only the change to Hot counts');

-- The hourly limit
select count(pg_temp.lead('Rule flood ' || n, 'Walk-in', :'b1', :'rule_team', :'tc')) from generate_series(1, 210) n;
select public.run_admin_automations(1000) as ran \gset
select pg_temp.expect((:'ran'::jsonb ->> 'runs')::int = 199 and (:'ran'::jsonb ->> 'skipped')::int = 11, '200 runs an hour, the rest are skipped and counted: ' || :'ran');
select pg_temp.expect((select count(*) from public.followups f join public.leads l on l.id = f.lead_id where l.customer_name like 'Rule %') = 200, 'so 200 follow-ups, not 211');

-- Nobody to give it to
select pg_temp.act_as(:'sa');
select pg_temp.rule('No one', 'LEAD_STAGE_CHANGED', :'b1', '{"stages":["Contacted"]}', '[{"type":"NOTIFY","text":"Look at this","give_to":"OWNER"}]') as r_none \gset
select pg_temp.as_service();
insert into public.lead_stage_history (organization_id, lead_id, from_status, to_status, created_at) values (:'org', :'l_wait', 'New', 'Contacted', now() + interval '1 second');
select public.run_admin_automations(500);
select pg_temp.expect((select status || ':' || (result ->> 'problem') from public.automation_runs where rule_id = :'r_none') = 'FAILED:NO_OWNER', 'a run that could not be done says why');

-- Reading, testing, changing
select pg_temp.act_as(:'sa');
select public.get_admin_automation(:'r_new', 1, 25) as detail \gset
select pg_temp.expect((:'detail'::jsonb ->> 'total')::int = 211 and (:'detail'::jsonb -> 'rule' ->> 'runs_30d')::int = 200 and (:'detail'::jsonb -> 'rule' ->> 'skipped_30d')::int = 11, 'the page shows runs and skipped');
select count(*) as before_test from public.automation_runs \gset
select public.test_admin_automation(jsonb_build_object('name', 'Try', 'event_type', 'LEAD_CREATED', 'branch_id', :'b1', 'conditions', '{"sources":["Walk-in"]}'::jsonb,
  'actions', '[{"type":"FOLLOWUP","text":"Call them","give_to":"OWNER","due_minutes":30}]'::jsonb)) as tried \gset
select pg_temp.expect((:'tried'::jsonb ->> 'total')::int >= 212 and jsonb_array_length(:'tried'::jsonb -> 'samples') = 5, 'Test finds the same records');
select pg_temp.as_service();
select pg_temp.expect((select count(*) from public.automation_runs) = :before_test, 'and does nothing');
select pg_temp.act_as(:'sa');
select pg_temp.expect_error(format($q$select public.set_admin_automation_state(%L, 99, 'OFF')$q$, :'r_new'), 'AUTOMATION_RULE_CHANGED', 'an old copy cannot overwrite a newer one');
select pg_temp.expect((public.set_admin_automation_state(:'r_new', 1, 'DELETED') ->> 'enabled')::boolean = false, 'a rule can be deleted');
select pg_temp.expect(not exists (select 1 from jsonb_array_elements(public.get_admin_automations() -> 'records') r where r ->> 'id' = :'r_new'), 'and leaves the list');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_admin_automations() -> 'records') r where (r ->> 'needs_setup')::boolean and not (r ->> 'enabled')::boolean), 'an old typed rule is off and marked');
select pg_temp.expect_error(format($q$select public.set_admin_automation_state(%L, %s, 'ON')$q$,
  (select r ->> 'id' from jsonb_array_elements(public.get_admin_automations() -> 'records') r where (r ->> 'needs_setup')::boolean limit 1),
  (select r ->> 'version' from jsonb_array_elements(public.get_admin_automations() -> 'records') r where (r ->> 'needs_setup')::boolean limit 1)), 'AUTOMATION_NEEDS_SETUP', 'and cannot be switched on as it is');

-- One branch only
select pg_temp.act_as(:'sa1');
select pg_temp.expect((select not (r ->> 'can_edit')::boolean from jsonb_array_elements(public.get_admin_automations() -> 'records') r where r ->> 'id' = :'r_hot'), 'a dealership-wide rule is view only for a branch admin');
select pg_temp.expect_error(format($q$select public.set_admin_automation_state(%L, 1, 'OFF')$q$, :'r_hot'), 'ALL_BRANCHES_REQUIRED', 'they cannot switch it off');
select pg_temp.expect_error(format($q$select public.save_admin_automation(null, null, '{"name":"Other","event_type":"LEAD_CREATED","branch_id":"%s","actions":[{"type":"NOTIFY","text":"Hello there","give_to":"OWNER"}]}', true, gen_random_uuid())$q$, :'b2'), 'BRANCH_NOT_IN_SCOPE', 'nor make one for another branch');
select pg_temp.rule('Own branch', 'BOOKING_CONFIRMED', :'b1', '{}', '[{"type":"NOTIFY","text":"New booking","give_to":"ROLE","role_key":"delivery_manager"}]') is not null as made \gset
select pg_temp.expect(:'made', 'but can for the own branch');
select pg_temp.act_as(:'tc');
select pg_temp.expect_error('select public.get_admin_automations()', 'AUTOMATION_MANAGE_PERMISSION_REQUIRED', 'staff cannot open the rules');
select pg_temp.expect_error('select public.run_admin_automations(10)', 'SERVICE_ROLE_REQUIRED', 'or start the runner');

-- ==================================================================== alerts when something breaks
select pg_temp.as_service();
select public.detect_admin_incidents(); -- what was already wrong in the demo data
delete from public.admin_alert_emails;
update auth.users set email = 'alerts-test@example.com' where id = :'sa1';
update public.profiles set email = 'alerts-test@example.com' where id = :'sa1';
insert into public.connected_accounts (id, organization_id, provider_key, display_name, scope_mode, status, created_by)
select x.id::uuid, :'org', 'website', x.name, 'ONE_BRANCH', 'CONNECTED', :'ca' from (values
  ('00000000-0000-4000-8000-00000000ce01', 'Alert Branch 1'), ('00000000-0000-4000-8000-00000000ce02', 'Alert Branch 2')) x(id, name);
insert into public.integration_branch_mappings (organization_id, connected_account_id, branch_id, external_resource_type, external_resource_id) values
  (:'org', '00000000-0000-4000-8000-00000000ce01', :'b1', 'CONNECTION_SCOPE', :'b1'), (:'org', '00000000-0000-4000-8000-00000000ce02', :'b2', 'CONNECTION_SCOPE', :'b2');
select pg_temp.expect((public.detect_admin_incidents() ->> 'opened')::int = 0, 'nothing new, nothing said');
update public.connected_accounts set status = 'ERROR', last_error_code = 'PROVIDER_AUTH_FAILED' where display_name like 'Alert Branch %';
select public.detect_admin_incidents() as seen \gset
select pg_temp.expect((:'seen'::jsonb ->> 'opened')::int = 2 and (:'seen'::jsonb ->> 'emails')::int = 1, 'two broken connections: ' || :'seen');
select pg_temp.expect((select count(*) from public.notifications where user_id = :'sa1' and event_type = 'ADMIN_ALERT_SERIOUS' and title ~ '^Alert Branch') = 1
  and (select count(*) from public.notifications where user_id = :'sa' and event_type = 'ADMIN_ALERT_SERIOUS' and title ~ '^Alert Branch') = 2
  and (select count(*) from public.notifications where user_id = :'ca' and event_type = 'ADMIN_ALERT_SERIOUS' and title ~ '^Alert Branch') = 2,
  'the branch admin hears about the own branch, the all-branches admins about both');
select pg_temp.expect(not exists (select 1 from public.notifications where user_id = :'tc' and resource_type = 'admin_incident'), 'staff hear nothing');
select pg_temp.expect((public.detect_admin_incidents() ->> 'opened')::int = 0 and (select count(*) from public.admin_alert_emails) = 1, 'the next pass does not repeat it');
select public.claim_admin_alert_emails(20, 'https://crm.example') as mail \gset
select pg_temp.expect(jsonb_array_length(:'mail'::jsonb) = 1 and :'mail'::jsonb -> 0 ->> 'recipient' = 'alerts-test@example.com'
  and :'mail'::jsonb -> 0 ->> 'subject' ~ 'Alert Branch 1 is not working' and :'mail'::jsonb -> 0 ->> 'html' ~ 'https://crm.example/system-administrator/alerts-notifications'
  and :'mail'::jsonb -> 0 ->> 'html' !~ 'Alert Branch 2', 'the email names the own problem and links to the page');
select public.complete_admin_alert_email((:'mail'::jsonb -> 0 ->> 'id')::uuid, 'msg-1');
select pg_temp.expect((select status from public.admin_alert_emails) = 'SENT' and jsonb_array_length(public.claim_admin_alert_emails(20, null)) = 0, 'it is sent once');

-- Fixed, then broken again within the 6 hours
update public.connected_accounts set status = 'CONNECTED', last_error_code = null where display_name = 'Alert Branch 1';
update public.admin_incidents set last_seen_at = last_seen_at - interval '5 minutes' where closed_at is null;
select public.detect_admin_incidents() as seen \gset
select pg_temp.expect((:'seen'::jsonb ->> 'fixed')::int = 1 and exists (select 1 from public.notifications where user_id = :'sa1' and event_type = 'ADMIN_ALERT_FIXED'), 'one message when it is fixed: ' || :'seen');
update public.connected_accounts set status = 'ERROR', last_error_code = 'PROVIDER_AUTH_FAILED' where display_name = 'Alert Branch 1';
select pg_temp.expect((public.detect_admin_incidents() ->> 'opened')::int = 0, 'one that comes back at once is listed but not announced again');

-- A failed sync may pass by itself
update public.connected_accounts set status = 'CONNECTED', last_error_code = 'PROVIDER_TIMEOUT' where display_name = 'Alert Branch 2';
delete from public.admin_incidents where problem_key = 'connection:00000000-0000-4000-8000-00000000ce02';
select pg_temp.expect((public.detect_admin_incidents() ->> 'opened')::int = 0, 'one failed sync says nothing yet');
update public.admin_incidents set first_seen_at = now() - interval '31 minutes' where problem_key = 'connection:00000000-0000-4000-8000-00000000ce02';
select pg_temp.expect((public.detect_admin_incidents() ->> 'opened')::int = 1, 'after half an hour it does');
-- Google renews by itself
insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status, created_by, token_expires_at)
values (:'org', 'google_ads', 'Alert Google', 'ALL_BRANCHES', 'CONNECTED', :'ca', now() - interval '1 day');
select pg_temp.expect((public.detect_admin_incidents() ->> 'opened')::int = 0, 'a Google token that renews by itself is no problem');

-- Credits, backup, a lock, a failing rule, failed events
update public.credit_balances set balance = 10 where organization_id = :'org' and ledger_kind = 'AI';
select public.detect_admin_incidents();
select pg_temp.expect((select severity from public.admin_incidents where organization_id = :'org' and problem_key = 'credits' and closed_at is null) = 'WARNING', 'low Credits are a warning');
update public.credit_balances set balance = 0 where organization_id = :'org' and ledger_kind = 'AI';
select public.detect_admin_incidents();
select pg_temp.expect((select count(*) from public.notifications where user_id = :'sa' and title = 'Credits are finished') = 1, 'finished Credits are said again, as serious');
select pg_temp.expect(not exists (select 1 from public.notifications where user_id = :'sa1' and title ~ 'Credits'), 'but not to a branch admin');
insert into public.backup_runs (kind, trigger, status, requested_at, finished_at) values ('FULL', 'SCHEDULE', 'SUCCEEDED', now() - interval '3 days', now() - interval '3 days');
select public.detect_admin_incidents();
select pg_temp.expect(exists (select 1 from public.admin_incidents where organization_id = :'org' and problem_key = 'backup' and opened_at is not null), 'an overdue backup is reported');
select pg_temp.act_as(:'sa');
select pg_temp.expect((public.get_tenant_backup_status() ->> 'last_success_at') is not null, 'and the backup card shows the last good backup');
select pg_temp.as_service();
insert into auth.login_lockouts (subject, kind, level, locked_until) values (:'tc', 'mfa', 1, now() + interval '10 minutes');
insert into public.provider_events (organization_id, connected_account_id, provider_event_id, event_type, payload_hash, status, payload)
select :'org', '00000000-0000-4000-8000-00000000ce01', 'alert-' || n, 'ALERT_TEST', md5(n::text), 'FAILED', '{}' from generate_series(1, 3) n;
insert into public.automation_runs (organization_id, rule_id, status, occurrence_key) select :'org', :'r_hot', 'FAILED', 'alert-test-' || n from generate_series(1, 3) n;
select public.detect_admin_incidents();
select pg_temp.expect((select count(distinct kind) from public.admin_incidents where organization_id = :'org' and closed_at is null and opened_at is not null) = 6, 'all six kinds are found');

-- The page
select pg_temp.act_as(:'sa1');
select public.get_admin_incidents() as page \gset
select pg_temp.expect(exists (select 1 from jsonb_array_elements(:'page'::jsonb -> 'open') i where i ->> 'title' ~ '^Alert Branch 1')
  and not exists (select 1 from jsonb_array_elements(:'page'::jsonb -> 'open') i where i ->> 'title' ~ '^Alert Branch 2' or i ->> 'kind' in ('CREDITS', 'BACKUP')), 'a branch admin sees only the own problems');
select pg_temp.expect_error('select public.set_admin_alert_email(false)', 'ALL_BRANCHES_REQUIRED', 'and cannot switch the emails off');
select pg_temp.act_as(:'sa');
select pg_temp.expect(public.set_admin_alert_email(false) = false, 'an all-branches admin can');
select pg_temp.as_service();
select count(*) as mails from public.admin_alert_emails \gset
update public.connected_accounts set status = 'ERROR' where display_name = 'Alert Google';
update public.integration_branch_mappings set branch_id = :'b1' where connected_account_id = '00000000-0000-4000-8000-00000000ce02';
select public.detect_admin_incidents();
select pg_temp.expect((select count(*) from public.admin_alert_emails) = :mails, 'then no email is queued');
select pg_temp.act_as(:'tc');
select pg_temp.expect_error('select public.get_admin_incidents()', 'ADMIN_ALERT_PERMISSION_REQUIRED', 'staff cannot open system alerts');

-- ------------------------------------------------------------------ sign-in rules
-- These checks are about the code being asked, so the platform switch is on whatever it is set to here.
update public.platform_settings set value = 'true' where key = 'authenticator_code_enforced';
delete from public.organization_security_settings where organization_id = :'org';
select id as sam from public.profiles where email = 'telecaller-bdc-2@demo.go-digital.invalid' \gset
insert into auth.sessions (id, user_id, aal, created_at, updated_at)
  values ('00000000-0000-4000-8000-00000000cc01', :'sam', 'aal1', now(), now());
create function pg_temp.as_sam(level text, hours integer) returns void language plpgsql as $$
begin
  update auth.sessions set created_at = now() - make_interval(hours => hours) where id = '00000000-0000-4000-8000-00000000cc01';
  perform set_config('request.jwt.claims', json_build_object('sub', (select user_id from auth.sessions
    where id = '00000000-0000-4000-8000-00000000cc01'), 'role', 'authenticated', 'aal', level,
    'session_id', '00000000-0000-4000-8000-00000000cc01')::text, true);
end;
$$;
select pg_temp.as_sam('aal1', 13);
select pg_temp.expect(public.get_access_context() ->> 'destination' = 'CRM', 'no rules saved: staff keep 7 days and need no code');
select pg_temp.expect((public.get_access_context() ->> 'idle_minutes')::int = 0, 'no rules saved: idle sign-out is off');
select pg_temp.expect_error($q$select public.get_sign_in_rules()$q$, 'PERMISSION_DENIED', 'a telecaller cannot read the sign-in rules');
select pg_temp.act_as(:'sa1');
select pg_temp.expect((public.get_sign_in_rules() ->> 'can_edit')::boolean is false, 'a one-branch admin only looks');
select pg_temp.expect_error($q$select public.save_sign_in_rules(30, 12, '{}', 'Shared computers', 0)$q$, 'ALL_BRANCHES_REQUIRED', 'a one-branch admin cannot save');
select pg_temp.act_as(:'sa');
select pg_temp.expect_error($q$select public.save_sign_in_rules(30, 12, '{}', '', 0)$q$, 'REASON_REQUIRED', 'a reason is required');
select pg_temp.expect_error($q$select public.save_sign_in_rules(7, 12, '{}', 'Shared computers', 0)$q$, 'INVALID_SIGN_IN_RULES', 'only the offered times');
select pg_temp.expect_error($q$select public.save_sign_in_rules(30, 12, '{client_admin}', 'Shared computers', 0)$q$, 'INVALID_SIGN_IN_ROLE', 'admins are always required, not a choice');
select pg_temp.expect((public.save_sign_in_rules(30, 12, '{telecaller_bdc}', 'Shared computers', 0) ->> 'version')::int = 1, 'an all-branches admin saves the rules');
select pg_temp.expect_error($q$select public.save_sign_in_rules(0, 168, '{}', 'Old page still open', 0)$q$, 'SIGN_IN_RULES_CHANGED', 'an old page cannot overwrite them');
select pg_temp.expect(exists (select 1 from public.audit_logs where organization_id = :'org' and action = 'security.sign_in_rules_changed'
  and actor_id = :'sa' and metadata ->> 'reason' = 'Shared computers'), 'the change is audited with its reason');
select pg_temp.expect((select (r ->> 'required')::boolean and not (r ->> 'always')::boolean
  from jsonb_array_elements(public.get_sign_in_rules() -> 'roles') r where r ->> 'key' = 'telecaller_bdc'), 'the page shows the role as required');
select pg_temp.as_sam('aal1', 1);
select pg_temp.expect(public.get_access_context() ->> 'destination' = 'MFA', 'the telecaller is asked for a code');
select pg_temp.expect(not app_private.has_permission(:'org', 'lead.view'), 'and reads nothing before giving it');
select pg_temp.as_sam('aal2', 11);
select pg_temp.expect(public.get_access_context() ->> 'destination' = 'CRM', 'with the code they keep the staff length, not 3 hours');
select pg_temp.expect((public.get_access_context() ->> 'idle_minutes')::int = 30, 'the browser is told the idle time');
select pg_temp.expect(app_private.has_permission(:'org', 'lead.view'), 'and they can work');
select pg_temp.as_sam('aal2', 13);
select pg_temp.expect(public.get_access_context() ->> 'reason' = 'SESSION_EXPIRED', 'after 12 hours they sign in again');
select pg_temp.expect(not app_private.has_permission(:'org', 'lead.view'), 'an expired sign-in reads nothing');
select pg_temp.act_as(:'sa');
select pg_temp.expect(app_private.current_session_expires_at(:'org') = (select created_at + interval '3 hours' from auth.sessions
  where id = (auth.jwt() ->> 'session_id')::uuid), 'admins still have 3 hours');

-- ------------------------------------------------------------------ authenticator switch
select user_id as su from public.user_role_assignments a join public.roles r on r.id = a.role_id
where r.role_key = 'super_admin' and a.active and a.organization_id is null limit 1 \gset
insert into auth.sessions (id, user_id, aal, created_at, updated_at) values
  ('00000000-0000-4000-8000-00000000cc02', :'su', 'aal1', now(), now()),
  ('00000000-0000-4000-8000-00000000cc03', :'ca', 'aal1', now(), now());
create function pg_temp.with_password_only(session uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', (select user_id from auth.sessions where id = session),
    'role', 'authenticated', 'aal', 'aal1', 'session_id', session)::text, true);
$$;
select pg_temp.with_password_only('00000000-0000-4000-8000-00000000cc03');
select pg_temp.expect(public.get_access_context() ->> 'destination' = 'MFA', 'switch on: the Client Admin is asked for a code');
select pg_temp.expect_error($q$select public.set_platform_setting('authenticator_code_enforced', 'false')$q$, 'PLATFORM_ADMIN_REQUIRED', 'a Client Admin cannot turn the code off');
select pg_temp.with_password_only('00000000-0000-4000-8000-00000000cc02');
select pg_temp.expect(public.get_access_context() ->> 'destination' = 'MFA', 'switch on: the Super Admin is asked for a code');
select pg_temp.expect_error($q$select public.set_platform_setting('authenticator_code_enforced', 'false')$q$, 'PLATFORM_ADMIN_REQUIRED', 'a password alone cannot turn the code off');
update public.platform_settings set value = 'false' where key = 'authenticator_code_enforced';
select pg_temp.expect(public.get_access_context() ->> 'destination' = 'CRM' and (public.get_access_context() ->> 'mfa_satisfied')::boolean
  and not (public.get_access_context() ->> 'mfa_required')::boolean, 'switch off: the Super Admin gets in with a password');
select pg_temp.expect(public.get_access_context() ->> 'session_policy' = 'SENSITIVE_3_HOURS', 'and still has 3 hours');
select pg_temp.expect(public.get_platform_settings() is not null, 'and can open platform pages');
select pg_temp.with_password_only('00000000-0000-4000-8000-00000000cc03');
select pg_temp.expect(public.get_access_context() ->> 'destination' = 'CRM' and (public.get_access_context() ->> 'mfa_satisfied')::boolean, 'switch off: the Client Admin gets in with a password');
select pg_temp.expect(app_private.has_permission(:'org', 'user.manage'), 'and can work');
select pg_temp.expect((public.get_tenant_security_overview() #>> '{kpis,mfa_missing}')::int = 0, 'nobody is shown as missing a code');
select pg_temp.as_sam('aal1', 1);
select pg_temp.expect(public.get_access_context() ->> 'destination' = 'CRM', 'switch off: a role chosen in the sign-in rules is not asked either');
select pg_temp.with_password_only('00000000-0000-4000-8000-00000000cc02');
select pg_temp.expect_error($q$select public.set_platform_setting('authenticator_code_enforced', '"no"')$q$, 'INVALID_PLATFORM_SETTING', 'the switch is only on or off');
select public.set_platform_setting('authenticator_code_enforced', 'true');
select pg_temp.expect(public.get_access_context() ->> 'destination' = 'MFA', 'the Super Admin turns it on and is asked at once');
delete from public.platform_settings where key = 'authenticator_code_enforced';
select pg_temp.expect(app_private.mfa_enforced(), 'a missing setting means the code is asked');

-- NEXT SECTION
rollback;
