-- System Administrator operations, part 3 (product decision 2026-12-23).
--
-- Automation Rules used to store typed text that nothing ever ran. A rule is now made of choices the
-- system carries out: when something happens, only if it matches, then create a follow-up, create a
-- task or notify someone.
--
--  * No customer messages (Digital Marketing sends those) and no lead assignment (Lead & Assignment
--    Settings does that).
--  * One run per rule and event. A run never causes another run: follow-ups, tasks and notifications
--    are not events a rule listens to.
--  * At most 200 runs an hour per rule. The rest are recorded as skipped, so an import cannot flood
--    the team and the page can say what was left out.

alter table public.automation_rules add column if not exists needs_setup boolean not null default false;

-- The old typed rules never ran and cannot be translated.
update public.automation_rules
set enabled = false, needs_setup = true, updated_at = now()
where module = 'ADMIN' and not (actions ? 'items') and not needs_setup;

alter table public.automation_rules drop constraint if exists automation_rules_admin_shape_check;
alter table public.automation_rules add constraint automation_rules_admin_shape_check check (
  module <> 'ADMIN'
  or (needs_setup and not enabled)
  or (jsonb_typeof(actions -> 'items') = 'array'
    and event_type in ('LEAD_CREATED', 'LEAD_STAGE_CHANGED', 'LEAD_TEMPERATURE_CHANGED', 'TEST_DRIVE_COMPLETED',
      'QUOTATION_SENT', 'BOOKING_CONFIRMED', 'VEHICLE_DELIVERED')));

create index if not exists automation_rules_admin_enabled_idx on public.automation_rules (organization_id)
  where module = 'ADMIN' and enabled and deleted_at is null;
create index if not exists automation_runs_rule_started_idx on public.automation_runs (rule_id, started_at desc, id desc);
create index if not exists activities_quotation_status_idx on public.activities (organization_id, occurred_at)
  where activity_type = 'QUOTATION_STATUS_CHANGED';

drop function if exists public.create_automation_rule(text, text, text, text, text, boolean, uuid);
drop function if exists public.set_automation_rule_enabled(uuid, boolean);
drop function if exists public.get_automation_rules_workspace(integer, integer, text, text);
drop function if exists public.get_automation_rule_detail(uuid);

-- ------------------------------------------------------------------ what a rule may contain
create or replace function app_private.normalize_admin_automation(target_organization_id uuid, payload jsonb)
returns public.automation_rules
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  rule public.automation_rules%rowtype;
  item jsonb;
  items jsonb := '[]'::jsonb;
  kind text;
  give_to text;
  role_key_value text;
  body text;
  due integer;
  priority_value text;
  stages jsonb;
  temperatures jsonb;
  sources jsonb;
begin
  if jsonb_typeof(payload) is distinct from 'object' then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_RULE';
  end if;
  rule.organization_id := target_organization_id;
  rule.module := 'ADMIN';
  rule.name := btrim(coalesce(payload ->> 'name', ''));
  if char_length(rule.name) not between 2 and 120 then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_NAME';
  end if;
  rule.event_type := payload ->> 'event_type';
  if rule.event_type is null or rule.event_type not in ('LEAD_CREATED', 'LEAD_STAGE_CHANGED', 'LEAD_TEMPERATURE_CHANGED',
    'TEST_DRIVE_COMPLETED', 'QUOTATION_SENT', 'BOOKING_CONFIRMED', 'VEHICLE_DELIVERED') then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_EVENT';
  end if;
  begin
    rule.branch_id := nullif(payload ->> 'branch_id', '')::uuid;
  exception when invalid_text_representation then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_BRANCH';
  end;
  if rule.branch_id is not null and not exists (select 1 from public.branches b
    where b.id = rule.branch_id and b.organization_id = target_organization_id and b.active and b.deleted_at is null) then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_BRANCH';
  end if;

  sources := coalesce(payload -> 'conditions' -> 'sources', '[]'::jsonb);
  stages := coalesce(payload -> 'conditions' -> 'stages', '[]'::jsonb);
  temperatures := coalesce(payload -> 'conditions' -> 'temperatures', '[]'::jsonb);
  if jsonb_typeof(sources) <> 'array' or jsonb_typeof(stages) <> 'array' or jsonb_typeof(temperatures) <> 'array' then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_CONDITIONS';
  end if;
  if jsonb_array_length(sources) > 20
    or exists (select 1 from jsonb_array_elements(sources) s where jsonb_typeof(s) <> 'string' or char_length(s #>> '{}') not between 1 and 80)
    or exists (select 1 from jsonb_array_elements_text(stages) s
      where s not in (select unnest(enum_range(null::public.lead_lifecycle))::text))
    or exists (select 1 from jsonb_array_elements_text(temperatures) t
      where t not in (select unnest(enum_range(null::public.lead_temperature))::text)) then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_CONDITIONS';
  end if;
  rule.conditions := jsonb_build_object('sources', sources, 'stages', stages, 'temperatures', temperatures);

  if jsonb_typeof(payload -> 'actions') is distinct from 'array' or jsonb_array_length(payload -> 'actions') not between 1 and 5 then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_ACTIONS';
  end if;
  for item in select value from jsonb_array_elements(payload -> 'actions') loop
    kind := item ->> 'type';
    give_to := item ->> 'give_to';
    role_key_value := nullif(item ->> 'role_key', '');
    body := btrim(coalesce(item ->> 'text', ''));
    priority_value := coalesce(item ->> 'priority', 'NORMAL');
    if kind is null or kind not in ('FOLLOWUP', 'TASK', 'NOTIFY')
      or give_to is null or give_to not in ('OWNER', 'MANAGER', 'ROLE')
      or char_length(body) not between 3 and 160
      or priority_value not in ('LOW', 'NORMAL', 'HIGH', 'URGENT') then
      raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_ACTIONS';
    end if;
    -- Only these roles have a page where the work would show up.
    if give_to = 'MANAGER' and kind = 'TASK' then
      raise exception using errcode = '22023', message = 'AUTOMATION_TASK_NEEDS_TASK_PAGE';
    end if;
    if give_to = 'ROLE' then
      if role_key_value is null or not exists (select 1 from public.roles r
          where r.organization_id = target_organization_id and r.role_key = role_key_value) then
        raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_ROLE';
      end if;
      if (kind = 'TASK' and role_key_value not in ('telecaller_bdc', 'sales_consultant'))
        or (kind = 'FOLLOWUP' and role_key_value not in ('telecaller_bdc', 'sales_consultant', 'team_manager')) then
        raise exception using errcode = '22023', message = 'AUTOMATION_TASK_NEEDS_TASK_PAGE';
      end if;
    else
      role_key_value := null;
    end if;
    due := null;
    if kind <> 'NOTIFY' then
      if coalesce(item ->> 'due_minutes', '') !~ '^[0-9]{1,6}$' then
        raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_DUE';
      end if;
      due := (item ->> 'due_minutes')::integer;
      if due not between 5 and 129600 then
        raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_DUE';
      end if;
    end if;
    items := items || jsonb_strip_nulls(jsonb_build_object('type', kind, 'text', body, 'give_to', give_to,
      'role_key', role_key_value, 'due_minutes', due,
      'priority', case when kind <> 'NOTIFY' then priority_value end));
  end loop;
  rule.actions := jsonb_build_object('items', items);
  return rule;
end;
$$;

-- ------------------------------------------------------------------ which records match
-- Shared by the runner and by Test, so Test shows exactly what would run.
create or replace function app_private.admin_automation_matches(
  rule public.automation_rules, target_since timestamptz, target_limit integer, only_new boolean)
returns table (occurrence_key text, lead_id uuid, customer_id uuid, branch_id uuid, team_id uuid,
  owner_id uuid, customer_name text, occurred_at timestamptz)
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
#variable_conflict use_column
declare
  sources text[] := array(select jsonb_array_elements_text(rule.conditions -> 'sources'));
  stages text[] := array(select jsonb_array_elements_text(rule.conditions -> 'stages'));
  temperatures text[] := array(select jsonb_array_elements_text(rule.conditions -> 'temperatures'));
begin
  return query
  with event as (
    select 'lead:' || l.id as key, l.id as lead_id, l.customer_id, l.branch_id, null::uuid as owner_id, l.created_at as at
    from public.leads l
    where rule.event_type = 'LEAD_CREATED' and l.organization_id = rule.organization_id and l.created_at >= target_since
      and l.deleted_at is null
      -- A new enquiry gets its owner a moment later, so it is given ten minutes before the rule acts.
      and (not only_new or l.assigned_user_id is not null or l.created_at < now() - interval '10 minutes')
    union all
    select 'stage:' || h.id, h.lead_id, null, null, null, h.created_at
    from public.lead_stage_history h
    where rule.event_type = 'LEAD_STAGE_CHANGED' and h.organization_id = rule.organization_id and h.created_at >= target_since
      and h.from_status is not null and (cardinality(stages) = 0 or h.to_status::text = any (stages))
    union all
    select 'temperature:' || h.id, h.lead_id, null, null, null, h.created_at
    from public.lead_temperature_history h
    where rule.event_type = 'LEAD_TEMPERATURE_CHANGED' and h.organization_id = rule.organization_id
      and h.created_at >= target_since and h.from_temperature is not null
      and (cardinality(temperatures) = 0 or h.to_temperature::text = any (temperatures))
    union all
    select 'test-drive:' || d.id, d.lead_id, d.customer_id, d.branch_id, d.assigned_user_id, d.completed_at
    from public.test_drives d
    where rule.event_type = 'TEST_DRIVE_COMPLETED' and d.organization_id = rule.organization_id
      and d.status = 'COMPLETED' and d.completed_at >= target_since
    union all
    -- Once per quotation, however often it is sent again.
    select 'quotation:' || q.id, q.lead_id, q.customer_id, q.branch_id, q.assigned_user_id, min(a.occurred_at)
    from public.activities a
    join public.quotations q on q.id = (a.metadata ->> 'quotation_id')::uuid and q.organization_id = a.organization_id
      and q.deleted_at is null
    where rule.event_type = 'QUOTATION_SENT' and a.organization_id = rule.organization_id
      and a.activity_type = 'QUOTATION_STATUS_CHANGED' and a.metadata ->> 'status' = 'SENT' and a.occurred_at >= target_since
    group by q.id
    union all
    select 'booking:' || b.id, b.lead_id, b.customer_id, b.branch_id, b.assigned_user_id, b.created_at
    from public.bookings b
    where rule.event_type = 'BOOKING_CONFIRMED' and b.organization_id = rule.organization_id and b.created_at >= target_since
      and b.deleted_at is null and b.status <> 'CANCELLED'
    union all
    select 'delivery:' || c.id, b.lead_id, c.customer_id, c.branch_id, b.assigned_user_id, c.delivered_at
    from public.delivery_cases c
    left join public.bookings b on b.id = c.booking_id and b.organization_id = c.organization_id
    where rule.event_type = 'VEHICLE_DELIVERED' and c.organization_id = rule.organization_id and c.status = 'DELIVERED'
      and c.deleted_at is null and c.delivered_at >= target_since
  )
  select event.key, event.lead_id, coalesce(l.customer_id, event.customer_id), coalesce(l.branch_id, event.branch_id),
    l.team_id, coalesce(l.assigned_user_id, event.owner_id), coalesce(c.full_name, l.customer_name, 'Customer'), event.at
  from event
  left join public.leads l on l.id = event.lead_id and l.organization_id = rule.organization_id and l.deleted_at is null
  left join public.customers c on c.id = coalesce(l.customer_id, event.customer_id) and c.organization_id = rule.organization_id
  where (event.lead_id is null or l.id is not null)
    and coalesce(l.branch_id, event.branch_id) is not null
    and coalesce(l.id, event.customer_id) is not null
    and (rule.branch_id is null or coalesce(l.branch_id, event.branch_id) = rule.branch_id)
    and (cardinality(sources) = 0 or l.source = any (sources))
    -- For a stage or temperature change, the event itself is the filter.
    and (rule.event_type = 'LEAD_STAGE_CHANGED' or cardinality(stages) = 0 or l.lifecycle_status::text = any (stages))
    and (rule.event_type = 'LEAD_TEMPERATURE_CHANGED' or cardinality(temperatures) = 0 or l.temperature::text = any (temperatures))
    and (not only_new or not exists (select 1 from public.automation_runs r
      where r.rule_id = rule.id and r.occurrence_key = event.key))
  order by case when only_new then event.at end, case when not only_new then event.at end desc, event.key
  limit target_limit;
end;
$$;

-- ------------------------------------------------------------------ who gets it
-- A follow-up or task goes to one person: with a role, the one with the least open work.
create or replace function app_private.admin_automation_people(target_organization_id uuid, target_event_type text, item jsonb,
  target_branch_id uuid, target_team_id uuid, target_owner_id uuid)
returns uuid[]
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  people uuid[];
  permission_needed text := case target_event_type
    when 'BOOKING_CONFIRMED' then 'booking.view' when 'VEHICLE_DELIVERED' then 'booking.view'
    when 'QUOTATION_SENT' then 'quotation.view' when 'TEST_DRIVE_COMPLETED' then 'test_drive.view' else 'lead.view' end;
begin
  people := case item ->> 'give_to'
    when 'OWNER' then array[target_owner_id]
    when 'MANAGER' then array(
      select m.user_id from public.team_members m
      where m.organization_id = target_organization_id and m.team_id = target_team_id and m.member_type = 'TEAM_MANAGER' and m.active
      union
      select t.manager_id from public.teams t
      where t.organization_id = target_organization_id and t.id = target_team_id and t.active and t.manager_id is not null)
    else array(
      select distinct a.user_id from public.user_role_assignments a join public.roles r on r.id = a.role_id
      where a.organization_id = target_organization_id and a.active and r.role_key = item ->> 'role_key') end;
  if item ->> 'type' = 'NOTIFY' then
    return array(select u from unnest(people) u where u is not null
      and app_private.alert_recipient_allowed(target_organization_id, target_branch_id, target_team_id, target_owner_id, u, permission_needed)
      order by u);
  end if;
  return array(select u from unnest(people) u where u is not null
      and app_private.user_can_receive_work(target_organization_id, target_branch_id, target_team_id, u)
    order by (select count(*) from public.followups f where f.organization_id = target_organization_id and f.assigned_user_id = u and f.status = 'OPEN')
      + (select count(*) from public.tasks t where t.organization_id = target_organization_id and t.assigned_user_id = u and t.status in ('OPEN', 'IN_PROGRESS')), u
    limit 1);
end;
$$;

-- ------------------------------------------------------------------ the runner
create or replace function public.run_admin_automations(target_limit integer default 500)
returns jsonb
language plpgsql security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  hourly_limit constant integer := 200;
  rule public.automation_rules%rowtype;
  hit record;
  item jsonb;
  item_no integer;
  people uuid[];
  person uuid;
  run_id uuid;
  new_id uuid;
  used integer;
  done jsonb;
  problem text;
  runs integer := 0;
  failed integer := 0;
  skipped integer := 0;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_limit is null or target_limit not between 1 and 5000 then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_LIMIT';
  end if;

  for rule in
    select r.* from public.automation_rules r
    join public.organizations o on o.id = r.organization_id and o.status = 'ACTIVE' and o.deleted_at is null
    where r.module = 'ADMIN' and r.enabled and r.deleted_at is null and r.activated_at is not null
    order by r.id
    for update of r skip locked
  loop
    exit when runs + failed + skipped >= target_limit;
    select count(*) into used from public.automation_runs r
    where r.rule_id = rule.id and r.started_at > now() - interval '1 hour' and r.status <> 'SKIPPED';

    for hit in
      select * from app_private.admin_automation_matches(rule, greatest(rule.activated_at, now() - interval '3 days'),
        target_limit - runs - failed - skipped, true)
    loop
      insert into public.automation_runs (organization_id, rule_id, status, result, started_at, completed_at,
        occurrence_key, lead_id, customer_id, branch_id)
      values (rule.organization_id, rule.id, case when used >= hourly_limit then 'SKIPPED' else 'COMPLETED' end,
        jsonb_build_object('customer_name', hit.customer_name, 'occurred_at', hit.occurred_at)
          || case when used >= hourly_limit then jsonb_build_object('problem', 'HOURLY_LIMIT') else '{}'::jsonb end,
        clock_timestamp(), clock_timestamp(), hit.occurrence_key, hit.lead_id, hit.customer_id, hit.branch_id)
      on conflict (rule_id, occurrence_key) where occurrence_key is not null do nothing
      returning id into run_id;
      if run_id is null then continue; end if;
      if used >= hourly_limit then
        skipped := skipped + 1;
        continue;
      end if;
      used := used + 1;
      done := '[]'::jsonb;
      problem := null;

      for item, item_no in select value, ordinality from jsonb_array_elements(rule.actions -> 'items') with ordinality loop
        -- One action that cannot be done must not undo the others.
        begin
          people := app_private.admin_automation_people(rule.organization_id, rule.event_type, item, hit.branch_id, hit.team_id, hit.owner_id);
          if cardinality(people) = 0 then
            problem := coalesce(problem, case when item ->> 'give_to' = 'OWNER' then 'NO_OWNER' else 'NOBODY_FOUND' end);
            continue;
          end if;
          if item ->> 'type' = 'NOTIFY' then
            foreach person in array people loop
              insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
              values (rule.organization_id, person, 'AUTOMATION_RULE', left(item ->> 'text', 120), hit.customer_name,
                case when hit.lead_id is not null then 'lead' else 'customer' end, coalesce(hit.lead_id, hit.customer_id),
                'rule-run:' || run_id || ':' || item_no)
              on conflict (organization_id, user_id, dedupe_key) where dedupe_key is not null do nothing;
            end loop;
          elsif item ->> 'type' = 'FOLLOWUP' then
            insert into public.followups (organization_id, branch_id, team_id, lead_id, customer_id, assigned_user_id, reason, due_at, priority)
            values (rule.organization_id, hit.branch_id, hit.team_id, hit.lead_id, hit.customer_id, people[1], item ->> 'text',
              now() + make_interval(mins => (item ->> 'due_minutes')::integer), item ->> 'priority')
            returning id into new_id;
            perform app_private.refresh_lead_next_followup(rule.organization_id, hit.lead_id);
            insert into public.activities (organization_id, customer_id, lead_id, activity_type, metadata)
            select rule.organization_id, hit.customer_id, hit.lead_id, 'FOLLOWUP_SCHEDULED',
              jsonb_build_object('followup_id', f.id, 'due_at', f.due_at, 'automation_rule', rule.name)
            from public.followups f where f.id = new_id;
          else
            insert into public.tasks (organization_id, branch_id, team_id, assigned_user_id, resource_type, resource_id, lead_id, customer_id,
              title, description, priority, status, due_at)
            values (rule.organization_id, hit.branch_id, hit.team_id, people[1],
              case when hit.lead_id is not null then 'LEAD' else 'CUSTOMER' end, coalesce(hit.lead_id, hit.customer_id), hit.lead_id, hit.customer_id,
              item ->> 'text', 'Made by the rule "' || rule.name || '" for ' || hit.customer_name, item ->> 'priority', 'OPEN',
              now() + make_interval(mins => (item ->> 'due_minutes')::integer))
            returning id into new_id;
            insert into public.activities (organization_id, customer_id, lead_id, activity_type, metadata)
            select rule.organization_id, hit.customer_id, hit.lead_id, 'TASK_CREATED',
              jsonb_build_object('task_id', t.id, 'title', t.title, 'due_at', t.due_at, 'automation_rule', rule.name)
            from public.tasks t where t.id = new_id;
          end if;
          done := done || jsonb_build_object('type', item ->> 'type',
            'people', (select jsonb_agg(p.full_name order by p.full_name) from public.profiles p where p.id = any (people)));
        exception when others then
          -- Our own errors are short codes; anything else could quote data, so it is not stored.
          problem := coalesce(problem, case when sqlerrm ~ '^[A-Z][A-Z0-9_]{2,60}$' then sqlerrm else 'ACTION_FAILED' end);
        end;
      end loop;

      update public.automation_runs set status = case when problem is null then 'COMPLETED' else 'FAILED' end,
        result = result || jsonb_build_object('done', done) || case when problem is null then '{}'::jsonb else jsonb_build_object('problem', problem) end,
        completed_at = clock_timestamp()
      where id = run_id;
      if problem is null then runs := runs + 1; else failed := failed + 1; end if;
    end loop;
  end loop;
  return jsonb_build_object('runs', runs, 'failed', failed, 'skipped', skipped);
end;
$$;

-- ------------------------------------------------------------------ for the admin pages
create or replace function app_private.automation_admin_org()
returns uuid
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'integration.manage') then
    raise exception using errcode = '42501', message = 'AUTOMATION_MANAGE_PERMISSION_REQUIRED';
  end if;
  return org;
end;
$$;

create or replace function app_private.automation_rule_json(rule public.automation_rules, wide boolean, branches uuid[])
returns jsonb
language sql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
  select jsonb_build_object('id', rule.id, 'name', rule.name, 'event_type', rule.event_type, 'enabled', rule.enabled,
    'needs_setup', rule.needs_setup, 'version', rule.version, 'branch_id', rule.branch_id,
    'branch_name', (select b.name from public.branches b where b.id = rule.branch_id),
    'conditions', case when rule.needs_setup then '{}'::jsonb else rule.conditions end,
    'actions', coalesce(rule.actions -> 'items', '[]'::jsonb),
    'old_text', case when rule.needs_setup then concat_ws(' → ', rule.conditions ->> 'summary', rule.actions ->> 'summary') end,
    'can_edit', wide or coalesce(rule.branch_id = any (branches), false),
    'updated_at', rule.updated_at,
    'updated_by_name', (select coalesce(p.full_name, p.email) from public.profiles p where p.id = coalesce(rule.updated_by, rule.created_by)),
    'runs_30d', s.runs, 'failed_30d', s.failed, 'skipped_30d', s.skipped, 'last_run_at', s.last_at, 'last_status', s.last_status)
  from (select count(*) filter (where r.status = 'COMPLETED')::int as runs, count(*) filter (where r.status = 'FAILED')::int as failed,
      count(*) filter (where r.status = 'SKIPPED')::int as skipped, max(r.started_at) as last_at,
      (array_agg(r.status order by r.started_at desc))[1] as last_status
    from public.automation_runs r where r.rule_id = rule.id and r.started_at > now() - interval '30 days') s;
$$;

create or replace function public.get_admin_automations(target_search text default null, target_status text default 'ALL',
  target_page integer default 1, target_page_size integer default 25)
returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org uuid := app_private.automation_admin_org();
  wide boolean := app_private.has_organization_wide_scope(org);
  branches uuid[] := app_private.my_branches(org);
  search text := left(btrim(coalesce(target_search, '')), 80);
begin
  if target_page is null or target_page < 1 or target_page_size is null or target_page_size not in (25, 50, 100)
    or target_status is null or target_status not in ('ALL', 'ON', 'OFF', 'NEEDS_SETUP') then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_PAGE';
  end if;
  return (with visible as materialized (
      select r.* from public.automation_rules r
      where r.organization_id = org and r.module = 'ADMIN' and r.deleted_at is null
        and (wide or r.branch_id is null or r.branch_id = any (branches))
    ), filtered as (
      select v.* from visible v
      where (search = '' or strpos(lower(v.name), lower(search)) > 0)
        and case target_status when 'ON' then v.enabled when 'OFF' then not v.enabled and not v.needs_setup
          when 'NEEDS_SETUP' then v.needs_setup else true end
    ), page as (
      select f.* from filtered f order by f.enabled desc, f.updated_at desc, f.id
      limit target_page_size offset (target_page - 1) * target_page_size
    ), run as (
      select r.status, r.started_at from public.automation_runs r
      where r.organization_id = org and r.started_at > now() - interval '30 days' and r.rule_id in (select id from visible)
    )
    select jsonb_build_object(
      'records', coalesce((select jsonb_agg(app_private.automation_rule_json(r, wide, branches) order by p.enabled desc, p.updated_at desc, p.id)
        from page p join public.automation_rules r on r.id = p.id), '[]'::jsonb),
      'total', (select count(*) from filtered),
      'kpis', jsonb_build_object('on', (select count(*) from visible where enabled),
        'off', (select count(*) from visible where not enabled and not needs_setup),
        'needs_setup', (select count(*) from visible where needs_setup),
        'runs_30d', (select count(*) from run where status = 'COMPLETED'),
        'failed_7d', (select count(*) from run where status = 'FAILED' and started_at > now() - interval '7 days'),
        'skipped_7d', (select count(*) from run where status = 'SKIPPED' and started_at > now() - interval '7 days')),
      'can_use_all_branches', wide,
      'branches', coalesce((select jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name) order by b.name)
        from public.branches b where b.id = any (branches) and b.active and b.deleted_at is null), '[]'::jsonb),
      'roles', coalesce((select jsonb_agg(jsonb_build_object('key', r.role_key, 'name', r.name) order by r.name)
        from public.roles r where r.organization_id = org), '[]'::jsonb)));
end;
$$;

create or replace function public.get_admin_automation(target_rule_id uuid, target_page integer default 1, target_page_size integer default 25)
returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org uuid := app_private.automation_admin_org();
  wide boolean := app_private.has_organization_wide_scope(org);
  branches uuid[] := app_private.my_branches(org);
  rule public.automation_rules%rowtype;
begin
  if target_page is null or target_page < 1 or target_page_size is null or target_page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_PAGE';
  end if;
  select * into rule from public.automation_rules r
  where r.id = target_rule_id and r.organization_id = org and r.module = 'ADMIN' and r.deleted_at is null
    and (wide or r.branch_id is null or r.branch_id = any (branches));
  if not found then
    raise exception using errcode = 'P0002', message = 'AUTOMATION_RULE_NOT_FOUND';
  end if;
  -- A dealership-wide rule runs in every branch; a branch admin sees only the runs of their own.
  return jsonb_build_object('rule', app_private.automation_rule_json(rule, wide, branches),
    'total', (select count(*) from public.automation_runs r where r.rule_id = rule.id and (wide or r.branch_id = any (branches))),
    'runs', coalesce((select jsonb_agg(to_jsonb(x) order by x.started_at desc, x.id desc) from (
      select r.id, r.status, r.started_at, r.lead_id, r.customer_id, r.result ->> 'customer_name' as customer_name,
        r.result ->> 'problem' as problem, coalesce(r.result -> 'done', '[]'::jsonb) as done, b.name as branch_name
      from public.automation_runs r left join public.branches b on b.id = r.branch_id
      where r.rule_id = rule.id and (wide or r.branch_id = any (branches))
      order by r.started_at desc, r.id desc limit target_page_size offset (target_page - 1) * target_page_size) x), '[]'::jsonb));
end;
$$;

create or replace function public.save_admin_automation(target_rule_id uuid, target_expected_version bigint, target_payload jsonb,
  target_enabled boolean, target_request_id uuid)
returns jsonb
language plpgsql security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org uuid := app_private.automation_admin_org();
  draft public.automation_rules%rowtype;
  old public.automation_rules%rowtype;
  saved public.automation_rules%rowtype;
  replay text;
begin
  if target_request_id is null or target_enabled is null then
    raise exception using errcode = '22023', message = 'IDEMPOTENCY_KEY_REQUIRED';
  end if;
  draft := app_private.normalize_admin_automation(org, target_payload);
  perform app_private.assert_admin_branch_write(org, draft.branch_id);
  perform pg_advisory_xact_lock(hashtextextended('automation_rule.saved:' || target_request_id, 0));
  select a.resource_id into replay from public.audit_logs a
  where a.organization_id = org and a.actor_id = auth.uid() and a.action = 'automation_rule.saved' and a.request_id = target_request_id;
  if replay is not null then
    select * into saved from public.automation_rules where id = replay::uuid;
    return jsonb_build_object('id', saved.id, 'version', saved.version, 'enabled', saved.enabled, 'replayed', true);
  end if;

  if target_rule_id is null then
    insert into public.automation_rules (organization_id, module, name, event_type, branch_id, conditions, actions, enabled, activated_at, created_by, updated_by)
    values (org, 'ADMIN', draft.name, draft.event_type, draft.branch_id, draft.conditions, draft.actions, target_enabled,
      case when target_enabled then now() end, auth.uid(), auth.uid())
    returning * into saved;
  else
    select * into old from public.automation_rules r
    where r.id = target_rule_id and r.organization_id = org and r.module = 'ADMIN' and r.deleted_at is null for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'AUTOMATION_RULE_NOT_FOUND';
    end if;
    perform app_private.assert_admin_branch_write(org, old.branch_id);
    if target_expected_version is distinct from old.version then
      raise exception using errcode = 'PT409', message = 'AUTOMATION_RULE_CHANGED';
    end if;
    -- A changed rule acts only on what happens from now on.
    update public.automation_rules r set name = draft.name, event_type = draft.event_type, branch_id = draft.branch_id,
      conditions = draft.conditions, actions = draft.actions, needs_setup = false, enabled = target_enabled,
      activated_at = case when target_enabled then now() else r.activated_at end,
      version = r.version + 1, updated_by = auth.uid(), updated_at = now()
    where r.id = old.id returning * into saved;
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, request_id, metadata)
  values (org, auth.uid(), 'automation_rule.saved', 'automation_rule', saved.id::text, saved.branch_id, target_request_id,
    jsonb_build_object('name', saved.name, 'event_type', saved.event_type, 'enabled', saved.enabled, 'new', target_rule_id is null));
  return jsonb_build_object('id', saved.id, 'version', saved.version, 'enabled', saved.enabled, 'replayed', false);
end;
$$;

create or replace function public.set_admin_automation_state(target_rule_id uuid, target_expected_version bigint, target_state text)
returns jsonb
language plpgsql security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org uuid := app_private.automation_admin_org();
  rule public.automation_rules%rowtype;
begin
  if target_state is null or target_state not in ('ON', 'OFF', 'DELETED') then
    raise exception using errcode = '22023', message = 'INVALID_AUTOMATION_STATE';
  end if;
  select * into rule from public.automation_rules r
  where r.id = target_rule_id and r.organization_id = org and r.module = 'ADMIN' and r.deleted_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'AUTOMATION_RULE_NOT_FOUND';
  end if;
  perform app_private.assert_admin_branch_write(org, rule.branch_id);
  if target_expected_version is distinct from rule.version then
    raise exception using errcode = 'PT409', message = 'AUTOMATION_RULE_CHANGED';
  end if;
  if target_state = 'ON' and rule.needs_setup then
    raise exception using errcode = '22023', message = 'AUTOMATION_NEEDS_SETUP';
  end if;
  update public.automation_rules r set enabled = target_state = 'ON',
    -- What happened while the rule was off is not acted on.
    activated_at = case when target_state = 'ON' and not r.enabled then now() else r.activated_at end,
    deleted_at = case when target_state = 'DELETED' then now() end,
    version = r.version + 1, updated_by = auth.uid(), updated_at = now()
  where r.id = rule.id returning * into rule;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (org, auth.uid(), case target_state when 'DELETED' then 'automation_rule.deleted' else 'automation_rule.enabled_changed' end,
    'automation_rule', rule.id::text, rule.branch_id, jsonb_build_object('name', rule.name, 'enabled', rule.enabled));
  return jsonb_build_object('id', rule.id, 'version', rule.version, 'enabled', rule.enabled);
end;
$$;

-- Shows what the rule would have done in the last 30 days. It changes nothing.
create or replace function public.test_admin_automation(target_payload jsonb)
returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org uuid := app_private.automation_admin_org();
  draft public.automation_rules%rowtype;
begin
  draft := app_private.normalize_admin_automation(org, target_payload);
  perform app_private.assert_admin_branch_write(org, draft.branch_id);
  return (with hit as materialized (
      select * from app_private.admin_automation_matches(draft, now() - interval '30 days', 1000, false)
    ), sample as (select * from hit order by occurred_at desc limit 5)
    select jsonb_build_object('total', (select count(*) from hit), 'capped', (select count(*) = 1000 from hit),
      'samples', coalesce((select jsonb_agg(jsonb_build_object('customer_name', s.customer_name, 'occurred_at', s.occurred_at,
        'branch_name', (select b.name from public.branches b where b.id = s.branch_id),
        'actions', (select jsonb_agg(jsonb_build_object('type', i.value ->> 'type', 'people', (
            select coalesce(jsonb_agg(p.full_name order by p.full_name), '[]'::jsonb) from public.profiles p
            where p.id = any (app_private.admin_automation_people(org, draft.event_type, i.value, s.branch_id, s.team_id, s.owner_id)))) order by i.ordinality)
          from jsonb_array_elements(draft.actions -> 'items') with ordinality i)) order by s.occurred_at desc) from sample s), '[]'::jsonb)));
end;
$$;

-- ------------------------------------------------------------------ who may call what
revoke all on function app_private.normalize_admin_automation(uuid, jsonb), app_private.admin_automation_matches(public.automation_rules, timestamptz, integer, boolean),
  app_private.admin_automation_people(uuid, text, jsonb, uuid, uuid, uuid), app_private.automation_admin_org(),
  app_private.automation_rule_json(public.automation_rules, boolean, uuid[]) from public, anon, authenticated;
revoke all on function public.run_admin_automations(integer) from public, anon, authenticated;
grant execute on function public.run_admin_automations(integer) to service_role;
revoke all on function public.get_admin_automations(text, text, integer, integer), public.get_admin_automation(uuid, integer, integer),
  public.save_admin_automation(uuid, bigint, jsonb, boolean, uuid), public.set_admin_automation_state(uuid, bigint, text),
  public.test_admin_automation(jsonb) from public, anon;
grant execute on function public.get_admin_automations(text, text, integer, integer), public.get_admin_automation(uuid, integer, integer),
  public.save_admin_automation(uuid, bigint, jsonb, boolean, uuid), public.set_admin_automation_state(uuid, bigint, text),
  public.test_admin_automation(jsonb) to authenticated, service_role;
