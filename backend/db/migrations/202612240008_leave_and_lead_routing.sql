-- Client Admin, part 2 (product decision 2026-12-24): staff leave and lead routing rules.
--
--  * On leave (India dates, both ends included): automatic picks skip the person for new and qualified
--    leads and for handover. A manager may still choose them by hand; pickers say "(on leave)".
--  * Routing picks the team of a new lead that has none: first matching rule, then the team set on the
--    connection, then the branch's default team, then the branch's only active team.
--  * A rule or default may only point at an active team; a team of another branch moves the lead there.

-- ------------------------------------------------------------------ leave
create table if not exists public.staff_leave (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  user_id uuid not null references public.profiles (id),
  starts_on date not null,
  ends_on date not null,
  note text check (note is null or char_length(note) <= 200),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles (id),
  check (ends_on >= starts_on and ends_on - starts_on <= 366)
);
create index if not exists staff_leave_user_idx on public.staff_leave (user_id, ends_on) where cancelled_at is null;
create index if not exists staff_leave_org_idx on public.staff_leave (organization_id, ends_on) where cancelled_at is null;
alter table public.staff_leave enable row level security;
alter table public.staff_leave force row level security;
revoke all on public.staff_leave from public, anon, authenticated;

create or replace function app_private.is_on_leave(target_user_id uuid)
returns boolean
language sql stable security definer set search_path to ''
as $function$
  select exists (select 1 from public.staff_leave l
    where l.user_id = target_user_id and l.cancelled_at is null
      and (now() at time zone 'Asia/Kolkata')::date between l.starts_on and l.ends_on);
$function$;

-- " (on leave till 03 Jan)" after a name in a picker, or nothing.
create or replace function app_private.leave_suffix(target_user_id uuid)
returns text
language sql stable security definer set search_path to ''
as $function$
  select coalesce((select ' (on leave till ' || to_char(max(l.ends_on), 'DD Mon') || ')' from public.staff_leave l
    where l.user_id = target_user_id and l.cancelled_at is null
      and (now() at time zone 'Asia/Kolkata')::date between l.starts_on and l.ends_on), '');
$function$;

create or replace function public.get_staff_leave(target_user_id uuid default null)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['user.manage']);
begin
  if target_user_id is not null then
    perform app_private.assert_can_administer_user(target_user_id, 'USER_ADMIN');
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', l.id, 'user_id', l.user_id, 'user_name', p.full_name,
      'starts_on', l.starts_on, 'ends_on', l.ends_on, 'note', l.note,
      'now', (now() at time zone 'Asia/Kolkata')::date between l.starts_on and l.ends_on)
      order by l.starts_on, p.full_name)
    from public.staff_leave l join public.profiles p on p.id = l.user_id
    where l.organization_id = org and l.cancelled_at is null
      and l.ends_on >= (now() at time zone 'Asia/Kolkata')::date
      and (target_user_id is null or l.user_id = target_user_id)
      and app_private.can_administer_tenant_user(auth.uid(), l.user_id, 'USER_ADMIN')), '[]'::jsonb);
end;
$function$;

create or replace function public.save_staff_leave(
  target_user_id uuid, target_starts_on date, target_ends_on date, target_note text, target_request_id uuid)
returns jsonb
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['user.manage']);
  saved uuid;
begin
  perform app_private.assert_can_administer_user(target_user_id, 'USER_ADMIN');
  if target_request_id is null or target_starts_on is null or target_ends_on is null
    or target_ends_on < target_starts_on or target_ends_on - target_starts_on > 366
    or target_ends_on < (now() at time zone 'Asia/Kolkata')::date
    or char_length(coalesce(target_note, '')) > 200 then
    raise exception using errcode = '22023', message = 'INVALID_LEAVE';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('staff_leave:' || target_user_id, 0));
  select a.resource_id::uuid into saved from public.audit_logs a
  where a.organization_id = org and a.actor_id = auth.uid() and a.action = 'user.leave_added'
    and a.request_id = target_request_id;
  if saved is not null then
    return jsonb_build_object('id', saved, 'replayed', true);
  end if;
  if exists (select 1 from public.staff_leave l where l.user_id = target_user_id and l.cancelled_at is null
    and daterange(l.starts_on, l.ends_on, '[]') && daterange(target_starts_on, target_ends_on, '[]')) then
    raise exception using errcode = 'PT409', message = 'LEAVE_OVERLAPS';
  end if;
  insert into public.staff_leave (organization_id, user_id, starts_on, ends_on, note, created_by)
  values (org, target_user_id, target_starts_on, target_ends_on, nullif(btrim(target_note), ''), auth.uid())
  returning id into saved;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, request_id, metadata)
  values (org, auth.uid(), 'user.leave_added', 'staff_leave', saved::text, target_request_id,
    jsonb_build_object('user_id', target_user_id, 'from', target_starts_on, 'to', target_ends_on));
  return jsonb_build_object('id', saved, 'replayed', false);
end;
$function$;

create or replace function public.cancel_staff_leave(target_leave_id uuid)
returns jsonb
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['user.manage']);
  found_row public.staff_leave%rowtype;
begin
  select * into found_row from public.staff_leave l
  where l.id = target_leave_id and l.organization_id = org and l.cancelled_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'LEAVE_NOT_FOUND';
  end if;
  perform app_private.assert_can_administer_user(found_row.user_id, 'USER_ADMIN');
  update public.staff_leave set cancelled_at = now(), cancelled_by = auth.uid() where id = found_row.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'user.leave_cancelled', 'staff_leave', found_row.id::text,
    jsonb_build_object('user_id', found_row.user_id, 'from', found_row.starts_on, 'to', found_row.ends_on));
  return jsonb_build_object('id', found_row.id);
end;
$function$;

-- ------------------------------------------------------------------ routing
alter table public.branches add column if not exists default_team_id uuid references public.teams (id);

create table if not exists public.lead_routing_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  name text not null check (char_length(btrim(name)) between 2 and 80),
  position integer not null,
  branch_id uuid references public.branches (id),
  source text,
  campaign_contains text check (char_length(campaign_contains) between 2 and 120),
  model_contains text check (char_length(model_contains) between 2 and 120),
  team_id uuid not null references public.teams (id),
  active boolean not null default true,
  version bigint not null default 1,
  created_by uuid references public.profiles (id),
  updated_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  check (branch_id is not null or source is not null or campaign_contains is not null or model_contains is not null)
);
create index if not exists lead_routing_rules_org_idx on public.lead_routing_rules (organization_id, position)
  where deleted_at is null;
alter table public.lead_routing_rules enable row level security;
alter table public.lead_routing_rules force row level security;
revoke all on public.lead_routing_rules from public, anon, authenticated;

create or replace function app_private.match_lead_rule(
  org uuid, target_branch_id uuid, target_source text, target_campaign text, target_model text)
returns public.lead_routing_rules
language sql stable security definer set search_path to ''
as $function$
  select r.* from public.lead_routing_rules r
  join public.teams t on t.id = r.team_id and t.organization_id = org and t.active
  join public.branches b on b.id = t.branch_id and b.active and b.deleted_at is null
  where r.organization_id = org and r.active and r.deleted_at is null
    and (r.branch_id is null or r.branch_id = target_branch_id)
    and (r.source is null or r.source = target_source)
    and (r.campaign_contains is null or strpos(lower(coalesce(target_campaign, '')), lower(r.campaign_contains)) > 0)
    and (r.model_contains is null or strpos(lower(coalesce(target_model, '')), lower(r.model_contains)) > 0)
  order by r.position, r.created_at, r.id
  limit 1;
$function$;

-- The branch's default team, else its only active team, else null.
create or replace function app_private.branch_intake_team(org uuid, target_branch_id uuid)
returns uuid
language sql stable security definer set search_path to ''
as $function$
  select coalesce(
    (select t.id from public.branches b join public.teams t on t.id = b.default_team_id and t.branch_id = b.id and t.active
      where b.id = target_branch_id and b.organization_id = org),
    (select (array_agg(t.id))[1] from public.teams t
      where t.organization_id = org and t.branch_id = target_branch_id and t.active having count(*) = 1));
$function$;

create or replace function app_private.route_new_lead(
  org uuid, target_branch_id uuid, preset_team_id uuid, target_source text, target_campaign text, target_model text,
  out team_id uuid, out branch_id uuid, out rule_id uuid, out rule_name text, out reason text)
language plpgsql stable security definer set search_path to ''
as $function$
declare
  rule public.lead_routing_rules := app_private.match_lead_rule(org, target_branch_id, target_source, target_campaign, target_model);
begin
  branch_id := target_branch_id;
  if rule.id is not null then
    team_id := rule.team_id;
    rule_id := rule.id;
    rule_name := rule.name;
    reason := 'RULE';
    select t.branch_id into branch_id from public.teams t where t.id = rule.team_id;
  elsif preset_team_id is not null then
    team_id := preset_team_id;
    reason := 'CONNECTION';
  else
    team_id := app_private.branch_intake_team(org, target_branch_id);
    reason := case when team_id is null then 'NONE' else 'BRANCH' end;
  end if;
end;
$function$;

create or replace function app_private.routing_admin_org()
returns uuid
language sql stable security definer set search_path to ''
as $function$ select app_private.caller_tenant_admin_org(array['team.manage']); $function$;

create or replace function public.get_lead_routing()
returns jsonb
language plpgsql stable security definer set search_path to ''
as $function$
declare
  org uuid := app_private.routing_admin_org();
begin
  return jsonb_build_object(
    'all_branches', app_private.has_organization_wide_scope(org),
    'rules', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'branch_id', r.branch_id,
        'branch_name', b.name, 'source', r.source, 'campaign_contains', r.campaign_contains,
        'model_contains', r.model_contains, 'team_id', r.team_id, 'team_name', t.name, 'team_branch_name', tb.name,
        'team_ready', t.active and tb.active, 'active', r.active, 'version', r.version) order by r.position, r.created_at, r.id)
      from public.lead_routing_rules r
      left join public.branches b on b.id = r.branch_id
      join public.teams t on t.id = r.team_id join public.branches tb on tb.id = t.branch_id
      where r.organization_id = org and r.deleted_at is null
        and (r.branch_id is null or app_private.can_access_branch(org, r.branch_id))), '[]'::jsonb),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name,
        'default_team_id', b.default_team_id, 'intake_team_id', app_private.branch_intake_team(org, b.id)) order by b.name)
      from public.branches b where b.organization_id = org and b.active and b.deleted_at is null
        and app_private.can_access_branch(org, b.id)), '[]'::jsonb),
    'teams', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'branch_id', t.branch_id) order by t.name)
      from public.teams t where t.organization_id = org and t.active and app_private.can_access_branch(org, t.branch_id)), '[]'::jsonb),
    'without_team', (select count(*) from public.leads l where l.organization_id = org and l.team_id is null
      and l.deleted_at is null and l.lifecycle_status <> 'Lost' and app_private.can_access_branch(org, l.branch_id)));
end;
$function$;

create or replace function public.save_lead_routing_rule(
  target_rule_id uuid, target_expected_version bigint, target_payload jsonb, target_request_id uuid)
returns jsonb
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.routing_admin_org();
  rule_name text := btrim(coalesce(target_payload ->> 'name', ''));
  rule_branch uuid := nullif(target_payload ->> 'branch_id', '')::uuid;
  rule_source text := nullif(btrim(target_payload ->> 'source'), '');
  rule_campaign text := nullif(btrim(target_payload ->> 'campaign_contains'), '');
  rule_model text := nullif(btrim(target_payload ->> 'model_contains'), '');
  rule_team uuid := nullif(target_payload ->> 'team_id', '')::uuid;
  rule_active boolean := coalesce((target_payload ->> 'active')::boolean, true);
  old public.lead_routing_rules%rowtype;
  saved public.lead_routing_rules%rowtype;
  replay uuid;
begin
  if target_request_id is null then
    raise exception using errcode = '22023', message = 'IDEMPOTENCY_KEY_REQUIRED';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('lead_routing:' || org, 0));
  select a.resource_id::uuid into replay from public.audit_logs a
  where a.organization_id = org and a.actor_id = auth.uid() and a.action = 'lead_routing.rule_saved'
    and a.request_id = target_request_id;
  if replay is not null then
    return jsonb_build_object('id', replay, 'replayed', true);
  end if;
  if char_length(rule_name) not between 2 and 80
    or (rule_branch is null and rule_source is null and rule_campaign is null and rule_model is null)
    or char_length(coalesce(rule_campaign, 'ok')) not between 2 and 120
    or char_length(coalesce(rule_model, 'ok')) not between 2 and 120
    or (rule_source is not null and rule_source not in ('Facebook', 'Instagram', 'Google Ads', 'Website',
      'WhatsApp Business', 'CarWale', 'CarDekho', 'Justdial', 'IndiaMART', 'Manual', 'Walk-in', 'Tele-in', 'Other')) then
    raise exception using errcode = '22023', message = 'INVALID_ROUTING_RULE';
  end if;
  perform app_private.assert_admin_branch_write(org, rule_branch);
  if not exists (select 1 from public.teams t join public.branches b on b.id = t.branch_id and b.active and b.deleted_at is null
    where t.id = rule_team and t.organization_id = org and t.active and app_private.can_access_branch(org, t.branch_id)) then
    raise exception using errcode = '22023', message = 'ROUTING_TEAM_NOT_AVAILABLE';
  end if;
  if target_rule_id is null then
    if (select count(*) from public.lead_routing_rules r where r.organization_id = org and r.deleted_at is null) >= 100 then
      raise exception using errcode = '22023', message = 'TOO_MANY_ROUTING_RULES';
    end if;
    insert into public.lead_routing_rules (organization_id, name, position, branch_id, source, campaign_contains,
      model_contains, team_id, active, created_by, updated_by)
    values (org, rule_name, (select coalesce(max(r.position), 0) + 1 from public.lead_routing_rules r where r.organization_id = org),
      rule_branch, rule_source, rule_campaign, rule_model, rule_team, rule_active, auth.uid(), auth.uid())
    returning * into saved;
  else
    select * into old from public.lead_routing_rules r
    where r.id = target_rule_id and r.organization_id = org and r.deleted_at is null for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'ROUTING_RULE_NOT_FOUND';
    end if;
    perform app_private.assert_admin_branch_write(org, old.branch_id);
    if old.version is distinct from target_expected_version then
      raise exception using errcode = 'PT409', message = 'ROUTING_RULE_CHANGED';
    end if;
    update public.lead_routing_rules r set name = rule_name, branch_id = rule_branch, source = rule_source,
      campaign_contains = rule_campaign, model_contains = rule_model, team_id = rule_team, active = rule_active,
      version = r.version + 1, updated_by = auth.uid(), updated_at = now()
    where r.id = old.id returning * into saved;
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, request_id, metadata)
  values (org, auth.uid(), 'lead_routing.rule_saved', 'lead_routing_rule', saved.id::text, saved.branch_id, target_request_id,
    jsonb_build_object('old', case when target_rule_id is null then null else to_jsonb(old) end, 'new', to_jsonb(saved)));
  return jsonb_build_object('id', saved.id, 'version', saved.version, 'replayed', false);
end;
$function$;

create or replace function public.delete_lead_routing_rule(target_rule_id uuid)
returns boolean
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.routing_admin_org();
  old public.lead_routing_rules%rowtype;
begin
  select * into old from public.lead_routing_rules r
  where r.id = target_rule_id and r.organization_id = org and r.deleted_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'ROUTING_RULE_NOT_FOUND';
  end if;
  perform app_private.assert_admin_branch_write(org, old.branch_id);
  update public.lead_routing_rules set deleted_at = now(), active = false, updated_by = auth.uid() where id = old.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (org, auth.uid(), 'lead_routing.rule_deleted', 'lead_routing_rule', old.id::text, old.branch_id,
    jsonb_build_object('name', old.name));
  return true;
end;
$function$;

-- Rules are read top to bottom, so the order is a dealership-wide choice.
create or replace function public.move_lead_routing_rule(target_rule_id uuid, move_up boolean)
returns boolean
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.routing_admin_org();
  ordered uuid[];
  at integer;
  other integer;
begin
  perform app_private.assert_admin_branch_write(org, null);
  perform pg_advisory_xact_lock(hashtextextended('lead_routing:' || org, 0));
  select array_agg(r.id order by r.position, r.created_at, r.id) into ordered
  from public.lead_routing_rules r where r.organization_id = org and r.deleted_at is null;
  at := array_position(ordered, target_rule_id);
  if at is null then
    raise exception using errcode = 'P0002', message = 'ROUTING_RULE_NOT_FOUND';
  end if;
  other := case when move_up then at - 1 else at + 1 end;
  if other < 1 or other > cardinality(ordered) then
    return false;
  end if;
  ordered[at] := ordered[other];
  ordered[other] := target_rule_id;
  update public.lead_routing_rules r set position = o.n
  from unnest(ordered) with ordinality o(id, n) where r.id = o.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'lead_routing.order_changed', 'lead_routing_rule', target_rule_id::text,
    jsonb_build_object('position', other));
  return true;
end;
$function$;

create or replace function public.set_branch_default_team(target_branch_id uuid, target_team_id uuid)
returns boolean
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.routing_admin_org();
  previous uuid;
begin
  select b.default_team_id into previous from public.branches b
  where b.id = target_branch_id and b.organization_id = org and b.deleted_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'BRANCH_NOT_FOUND';
  end if;
  perform app_private.assert_admin_branch_write(org, target_branch_id);
  if target_team_id is not null and not exists (select 1 from public.teams t
    where t.id = target_team_id and t.organization_id = org and t.branch_id = target_branch_id and t.active) then
    raise exception using errcode = '22023', message = 'ROUTING_TEAM_NOT_AVAILABLE';
  end if;
  update public.branches set default_team_id = target_team_id where id = target_branch_id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (org, auth.uid(), 'lead_routing.default_team_changed', 'branch', target_branch_id::text, target_branch_id,
    jsonb_build_object('from', previous, 'to', target_team_id));
  return true;
end;
$function$;

create or replace function public.test_lead_routing(
  target_branch_id uuid, target_source text, target_campaign text, target_model text)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $function$
declare
  org uuid := app_private.routing_admin_org();
  route record;
begin
  if not app_private.can_access_branch(org, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_NOT_IN_SCOPE';
  end if;
  select * into route from app_private.route_new_lead(org, target_branch_id, null, target_source, target_campaign, target_model);
  return jsonb_build_object('reason', route.reason, 'rule_name', route.rule_name,
    'team_name', (select t.name from public.teams t where t.id = route.team_id),
    'branch_name', (select b.name from public.branches b where b.id = route.branch_id),
    'mode', (select t.fresh_assignment_mode from public.teams t where t.id = route.team_id),
    'people', (select count(*) from public.team_members m join public.profiles p on p.id = m.user_id and p.active and p.deleted_at is null
      where m.team_id = route.team_id and m.active and m.eligible_for_fresh_leads and not app_private.is_on_leave(m.user_id)
        and exists (select 1 from public.user_role_assignments a join public.roles r on r.id = a.role_id
          where a.user_id = m.user_id and a.active and r.role_key = 'telecaller_bdc')));
end;
$function$;

-- Open leads that never got a team: the same routing, a batch at a time.
create or replace function public.route_leads_without_team(target_batch integer default 200)
returns jsonb
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.routing_admin_org();
  item record;
  route record;
  moved integer := 0;
  assigned integer := 0;
begin
  if target_batch is null or target_batch not between 1 and 500 then
    raise exception using errcode = '22023', message = 'INVALID_BATCH';
  end if;
  for item in
    select l.id, r.team_id, r.branch_id
    from public.leads l
    cross join lateral app_private.route_new_lead(org, l.branch_id, null, l.source, l.campaign, l.interested_model) r
    where l.organization_id = org and l.team_id is null and l.deleted_at is null and l.lifecycle_status <> 'Lost'
      and app_private.can_access_branch(org, l.branch_id)
      and r.team_id is not null and app_private.can_access_branch(org, r.branch_id)
    order by l.created_at desc
    limit target_batch
  loop
    begin
      perform set_config('app.assign_lead_rpc', 'on', true);
      update public.leads set team_id = item.team_id, branch_id = item.branch_id, updated_at = now()
      where id = item.id and team_id is null;
      moved := moved + 1;
    exception when check_violation or foreign_key_violation or insufficient_privilege or raise_exception then
      continue;
    end;
    -- A manual team keeps it in its queue; an automatic one picks the person now.
    if exists (select 1 from public.teams t where t.id = item.team_id and t.fresh_assignment_mode in ('ROUND_ROBIN', 'LEAST_ASSIGNED')) then
      begin
        perform public.assign_lead(item.id, null, 'FRESH', 'Routed to the team');
        assigned := assigned + 1;
      exception when check_violation or foreign_key_violation or insufficient_privilege or invalid_parameter_value or raise_exception then
        null;
      end;
    end if;
  end loop;
  perform set_config('app.assign_lead_rpc', '', true);
  if moved > 0 then
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
    values (org, auth.uid(), 'lead_routing.backlog_routed', 'organization', org::text,
      jsonb_build_object('moved', moved, 'assigned', assigned));
  end if;
  return jsonb_build_object('moved', moved, 'assigned', assigned);
end;
$function$;

-- ------------------------------------------------------------------ the deployed functions
create or replace function pg_temp.patch0008(fn regprocedure, old_text text, new_text text)
returns void language plpgsql as $$
declare
  body text := pg_get_functiondef(fn);
  hits integer := (length(body) - length(replace(body, old_text, ''))) / length(old_text);
begin
  if hits <> 1 then
    raise exception 'patch of % found % matches for: %', fn, hits, left(old_text, 80);
  end if;
  execute replace(body, old_text, new_text);
end $$;

select pg_temp.patch0008('app_private.claim_least_assigned_member(uuid,uuid,text)',
  '      and profile_row.deleted_at is null',
  '      and profile_row.deleted_at is null
      and not app_private.is_on_leave(member_row.user_id)');

select pg_temp.patch0008('app_private.same_customer_owner(uuid,uuid,text,uuid,uuid,text)',
  '  order by (lead_row.lifecycle_status = ''Lost'') asc',
  '    and not app_private.is_on_leave(lead_row.assigned_user_id)
  order by (lead_row.lifecycle_status = ''Lost'') asc');

select pg_temp.patch0008('public.assign_lead(uuid,uuid,text,text)',
  '    order by assignment_history.last_assigned_at nulls first',
  '      and not app_private.is_on_leave(member_row.user_id)
    order by assignment_history.last_assigned_at nulls first');

select pg_temp.patch0008(p.oid::regprocedure,
  '    ) candidate
    order by case when qualified_mode',
  '    ) candidate
    where not app_private.is_on_leave(candidate.user_id)
    order by case when qualified_mode')
from pg_proc p where p.oid = 'public.transfer_lead_to_sales'::regproc;

-- Pickers: someone on leave is last, never the recommendation, and says so.
select pg_temp.patch0008(p.oid::regprocedure,
  'order by case when loaded_row.user_id = customer_owner_id then 0 else 1 end asc,',
  'order by app_private.is_on_leave(loaded_row.user_id) asc,
          case when loaded_row.user_id = customer_owner_id then 0 else 1 end asc,')
from pg_proc p where p.oid = 'public.get_sales_handoff_candidates'::regproc;
select pg_temp.patch0008(p.oid::regprocedure,
  '  select ranked_row.user_id,
    ranked_row.full_name,',
  '  select ranked_row.user_id,
    ranked_row.full_name || app_private.leave_suffix(ranked_row.user_id),')
from pg_proc p where p.oid = 'public.get_sales_handoff_candidates'::regproc;
do $$
declare
  body text := pg_get_functiondef('public.get_lead_assignment_candidates(uuid,text)'::regprocedure);
  head text := '  select distinct profile_row.id, profile_row.full_name
  from';
  tail text := '  order by profile_row.full_name, profile_row.id
  limit 25;';
begin
  if strpos(body, head) = 0 or strpos(body, tail) = 0 then
    raise exception 'assignment candidates patch missed';
  end if;
  body := replace(body, head, '  select picked.person, picked.person_name || app_private.leave_suffix(picked.person)
  from (select distinct profile_row.id as person, profile_row.full_name as person_name
  from');
  execute replace(body, tail, '  order by person_name, person
  limit 25) picked
  order by picked.person_name, picked.person;');
end $$;

-- Handover never offers someone who is away.
select pg_temp.patch0008('app_private.work_receivers(uuid,text,uuid,uuid,text[])',
  '  return coalesce(people, ''{}'');',
  '  select array_agg(u order by u) into people from unnest(people) u where not app_private.is_on_leave(u);
  return coalesce(people, ''{}'');');

-- Provider leads: routing decides the team and branch once the connection scope is checked.
select pg_temp.patch0008(p.oid::regprocedure,
  '  resolved_team_id := coalesce(target_team_id, connection_row.default_team_id);',
  '  select r.team_id, r.branch_id into resolved_team_id, target_branch_id
  from app_private.route_new_lead(target_organization_id, target_branch_id,
    coalesce(target_team_id, connection_row.default_team_id), target_source, target_campaign, target_interested_model) r;')
from pg_proc p where p.oid = 'public.ingest_provider_lead'::regproc;
select pg_temp.patch0008(p.oid::regprocedure,
  '        and p.deleted_at is null',
  '        and p.deleted_at is null
        and not app_private.is_on_leave(tm.user_id)')
from pg_proc p where p.oid = 'public.ingest_provider_lead'::regproc;

-- Website: with several teams in the showroom, its default team comes first.
select pg_temp.patch0008(p.oid::regprocedure,
  '    order by exists (
        select 1 from public.team_members member_row',
  '    order by team_row.id = app_private.branch_intake_team(target_organization_id, target_branch_id) desc nulls last,
      exists (
        select 1 from public.team_members member_row')
from pg_proc p where p.oid = 'public.ingest_website_lead'::regproc;

select pg_temp.patch0008(p.oid::regprocedure,
  '  contacted_at timestamptz;
begin',
  '  contacted_at timestamptz;
  routed boolean := false;
begin')
from pg_proc p where p.oid = 'public.create_lead'::regproc;
-- Added by hand or from a file without a team, by someone who works more than their own records.
select pg_temp.patch0008(p.oid::regprocedure,
  '  if target_team_id is not null then
    -- Serialize fresh round-robin',
  '  if target_team_id is null and exists (select 1 from public.user_role_assignments wide
      where wide.organization_id = target_organization_id and wide.user_id = auth.uid()
        and wide.active and wide.data_scope <> ''OWN_RECORDS'') then
    select r.team_id, r.branch_id into resolved_team_id, resolved_branch_id
    from app_private.route_new_lead(target_organization_id, target_branch_id, null, lead_source,
      lead_campaign, lead_interested_model) r;
    if resolved_team_id is not null and app_private.can_access_branch(target_organization_id, resolved_branch_id) then
      target_team_id := resolved_team_id;
      target_branch_id := resolved_branch_id;
      routed := true;
    else
      resolved_team_id := null;
      resolved_branch_id := target_branch_id;
    end if;
  end if;
  if target_team_id is not null then
    -- Serialize fresh round-robin')
from pg_proc p where p.oid = 'public.create_lead'::regproc;
select pg_temp.patch0008(p.oid::regprocedure,
  '        and profile_row.deleted_at is null
        and exists (',
  '        and profile_row.deleted_at is null
        and not app_private.is_on_leave(member_row.user_id)
        and exists (')
from pg_proc p where p.oid = 'public.create_lead'::regproc;
-- Nobody free: a routed lead, or a team that is all on leave, waits in the team queue.
do $$
declare
  body text := pg_get_functiondef('public.create_lead'::regproc);
  old_text text := '      if selected_user_id is null then
        raise exception using errcode = ''23514'', message = ''NO_ELIGIBLE_FRESH_ASSIGNEE'';';
begin
  if (length(body) - length(replace(body, old_text, ''))) / length(old_text) <> 2 then
    raise exception 'create_lead queue patch missed';
  end if;
  execute replace(body, old_text, '      if selected_user_id is null and not routed and not exists (
        select 1 from public.team_members away where away.team_id = target_team_id and away.active
          and app_private.is_on_leave(away.user_id)) then
        raise exception using errcode = ''23514'', message = ''NO_ELIGIBLE_FRESH_ASSIGNEE'';');
end $$;

do $$
declare
  fn regprocedure;
begin
  foreach fn in array array['app_private.is_on_leave(uuid)', 'app_private.leave_suffix(uuid)',
    'app_private.match_lead_rule(uuid,uuid,text,text,text)', 'app_private.branch_intake_team(uuid,uuid)',
    'app_private.route_new_lead(uuid,uuid,uuid,text,text,text)', 'app_private.routing_admin_org()']::regprocedure[] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
  end loop;
  foreach fn in array array['public.get_staff_leave(uuid)', 'public.save_staff_leave(uuid,date,date,text,uuid)',
    'public.cancel_staff_leave(uuid)', 'public.get_lead_routing()', 'public.save_lead_routing_rule(uuid,bigint,jsonb,uuid)',
    'public.delete_lead_routing_rule(uuid)', 'public.move_lead_routing_rule(uuid,boolean)',
    'public.set_branch_default_team(uuid,uuid)', 'public.test_lead_routing(uuid,text,text,text)',
    'public.route_leads_without_team(integer)']::regprocedure[] loop
    execute format('revoke all on function %s from public, anon', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;
