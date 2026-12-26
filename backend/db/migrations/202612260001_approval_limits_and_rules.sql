-- Discount limits by role, and approval rules for cancelling a booking and moving a lead.
--
-- approval_rules keeps one row per kind and scope (a branch, or the whole dealership):
--   QUOTATION_DISCOUNT    a share of the price as before, or role_limits in rupees
--   BOOKING_CANCELLATION  approver_role_key: people below that role ask first
--   LEAD_TRANSFER         the same, for a lead that already has an owner
-- A branch row wins over the dealership row; an inactive row counts as missing.

create or replace function pg_temp.patch(fn regprocedure, mark text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text := pg_get_functiondef(fn);
begin
  if (length(body) - length(replace(body, mark, ''))) / length(mark) <> times then
    raise exception 'patch missed: % [%]', fn, left(mark, 60);
  end if;
  execute replace(body, mark, replacement);
end $$;

alter table public.approval_rules
  drop constraint approval_rules_approval_type_check,
  alter column max_discount_percent drop not null,
  add column role_limits jsonb,
  add column approver_role_key text,
  add constraint approval_rules_approval_type_check
    check (approval_type in ('QUOTATION_DISCOUNT', 'BOOKING_CANCELLATION', 'LEAD_TRANSFER')),
  add constraint approval_rules_shape_check check (case approval_type
    when 'QUOTATION_DISCOUNT' then max_discount_percent is not null and approver_role_key is null
    else max_discount_percent is null and role_limits is null
      and approver_role_key in ('team_manager', 'showroom_manager', 'gm_sales', 'client_admin') end);

create unique index approvals_pending_action_unique_idx on public.approvals (organization_id, resource_type, resource_id)
  where resource_type in ('booking', 'lead') and status = 'PENDING';
create index approvals_action_list_idx on public.approvals (organization_id, status, created_at desc, id desc)
  where resource_type in ('booking', 'lead');

-- ------------------------------------------------------------------ who may decide what

-- The rank an approver role stands for. A System Administrator may stand in for the Client Admin.
create function app_private.approver_rank(target_role_key text) returns integer
language sql immutable set search_path to '' as $$
  select case target_role_key when 'team_manager' then 500 when 'showroom_manager' then 600
    when 'gm_sales' then 700 when 'client_admin' then 800 end;
$$;

create function app_private.user_rank(target_organization_id uuid, target_user_id uuid) returns integer
language sql stable security definer set search_path to '' as $$
  select coalesce(max(r.authority_level), 0) from public.user_role_assignments a
  join public.roles r on r.id = a.role_id and r.organization_id = a.organization_id
  where a.organization_id = target_organization_id and a.user_id = target_user_id and a.active;
$$;

create function app_private.active_approval_rule(target_organization_id uuid, target_branch_id uuid, target_type text)
returns public.approval_rules language sql stable security definer set search_path to '' as $$
  select r from public.approval_rules r
  where r.organization_id = target_organization_id and r.approval_type = target_type and r.active
    and (r.branch_id = target_branch_id or r.branch_id is null)
  order by (r.branch_id is null) limit 1;
$$;

-- The largest discount this person may give or approve; null when the branch has no limits by role.
-- Another role (a custom one, or Finance) has the limit of the nearest sales role below it.
create function app_private.discount_limit(target_organization_id uuid, target_branch_id uuid, target_user_id uuid)
returns numeric language plpgsql stable security definer set search_path to '' as $$
declare
  limits jsonb := (app_private.active_approval_rule(target_organization_id, target_branch_id, 'QUOTATION_DISCOUNT')).role_limits;
  user_level integer;
begin
  if limits is null then return null; end if;
  user_level := app_private.user_rank(target_organization_id, target_user_id);
  return case when user_level >= 800 then 'infinity'::numeric
    when user_level >= 700 then (limits ->> 'gm_sales')::numeric
    when user_level >= 600 then (limits ->> 'showroom_manager')::numeric
    when user_level >= 500 then (limits ->> 'team_manager')::numeric
    when user_level >= 300 then (limits ->> 'sales_consultant')::numeric
    else 0 end;
end $$;

-- The first role that may approve this discount; null when the branch has no limits by role.
create function app_private.discount_approver_role(target_organization_id uuid, target_branch_id uuid, amount numeric)
returns text language sql stable security definer set search_path to '' as $$
  select case when l is null then null
    when amount <= (l ->> 'team_manager')::numeric then 'team_manager'
    when amount <= (l ->> 'showroom_manager')::numeric then 'showroom_manager'
    when amount <= (l ->> 'gm_sales')::numeric then 'gm_sales'
    else 'client_admin' end
  from (select (app_private.active_approval_rule(target_organization_id, target_branch_id, 'QUOTATION_DISCOUNT')).role_limits l) x;
$$;

-- The role that must approve this action for this person, or null when they may do it themselves.
create function app_private.action_approver_role(target_organization_id uuid, target_branch_id uuid, target_type text)
returns text language plpgsql stable security definer set search_path to '' as $$
declare
  needed text;
begin
  if auth.uid() is null or coalesce(current_setting('app.approved_action', true), '') = 'on' then return null; end if;
  needed := (app_private.active_approval_rule(target_organization_id, target_branch_id, target_type)).approver_role_key;
  if needed is null or app_private.user_rank(target_organization_id, auth.uid()) >= app_private.approver_rank(needed) then
    return null;
  end if;
  return needed;
end $$;

-- People of the lowest rank that may decide, who look after this branch and team.
create function app_private.approver_user_ids(target_organization_id uuid, target_branch_id uuid, target_team_id uuid,
  target_role_key text) returns uuid[]
language sql stable security definer set search_path to '' as $$
  with people as (
    select a.user_id, r.authority_level from public.user_role_assignments a
    join public.roles r on r.id = a.role_id and r.organization_id = a.organization_id
    join public.profiles p on p.id = a.user_id and p.active and p.deleted_at is null
    where a.organization_id = target_organization_id and a.active
      and r.authority_level >= app_private.approver_rank(target_role_key)
      and a.user_id is distinct from auth.uid()
      and exists (select 1 from public.role_permissions rp join public.permissions pm on pm.id = rp.permission_id
        where rp.role_id = r.id and pm.permission_key = 'approval.decide')
      and case a.data_scope::text
        when 'ORGANIZATION' then true when 'ALL_BRANCHES' then true
        when 'ONE_BRANCH' then a.scope_branch_id = target_branch_id
        when 'SELECTED_BRANCHES' then target_branch_id = any (a.selected_branch_ids)
        when 'OWN_TEAM' then exists (select 1 from public.team_members m where m.user_id = a.user_id
          and m.team_id = target_team_id and m.active)
        else false end)
  select coalesce(array_agg(distinct user_id), '{}') from people
  where authority_level = (select min(authority_level) from people);
$$;

create function app_private.notify_approval(target_organization_id uuid, target_users uuid[], target_event text,
  target_title text, target_body text, target_approval_id uuid) returns void
language sql security definer set search_path to '' as $$
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
  select target_organization_id, person, 'approval.' || target_event, target_title, target_body, 'approval',
    target_approval_id, 'approval:' || target_approval_id || ':' || target_event || ':' || person
  from (select distinct unnest(target_users) person) x where person is not null and person is distinct from auth.uid()
  on conflict do nothing;
$$;

-- ------------------------------------------------------------------ discount limits by role

do $$
declare
  body text := pg_get_functiondef('public.save_quotation(uuid,bigint,uuid,jsonb,uuid)'::regprocedure);
  statement_start integer := position('  requires_approval := discount_amount > ' in body);
  statement_length integer;
begin
  if statement_start = 0 then raise exception 'patch missed: save_quotation'; end if;
  statement_length := position(';' in substr(body, statement_start));
  body := left(body, statement_start + statement_length - 1) || E'\n'
    || E'  -- Limits by role are in rupees and replace the share of the price.\n'
    || E'  requires_approval := coalesce(discount_amount > app_private.discount_limit(\n'
    || E'    current_organization_id, lead_row.branch_id, auth.uid()), requires_approval);'
    || substr(body, statement_start + statement_length);
  execute body;
end $$;

select pg_temp.patch('public.decide_quotation_approval(uuid,bigint,text,text,uuid)',
  $m$    raise exception using errcode = '42501', message = 'DISTINCT_APPROVER_REQUIRED';
  end if;$m$,
  $m$    raise exception using errcode = '42501', message = 'DISTINCT_APPROVER_REQUIRED';
  end if;
  if normalized_decision = 'APPROVED' and (approval_row.requested_change ->> 'discount_amount')::numeric
    > app_private.discount_limit(current_organization_id, quotation_row.branch_id, auth.uid()) then
    raise exception using errcode = '42501', message = 'DISCOUNT_ABOVE_YOUR_LIMIT';
  end if;$m$);

-- With limits by role, the first person who may approve is told, and the consultant hears the answer.
create function app_private.notify_discount_approval() returns trigger
language plpgsql security definer set search_path to '' as $$
declare
  q record;
  needed text;
begin
  if new.approval_type <> 'QUOTATION_DISCOUNT' then return null; end if;
  select quotation_number, team_id into q from public.quotations where id = new.resource_id;
  if tg_op = 'INSERT' then
    needed := app_private.discount_approver_role(new.organization_id, new.branch_id,
      (new.requested_change ->> 'discount_amount')::numeric);
    if needed is not null then
      perform app_private.notify_approval(new.organization_id,
        app_private.approver_user_ids(new.organization_id, new.branch_id, q.team_id, needed), 'requested',
        'Discount waiting for your approval', q.quotation_number || ': ₹'
          || ltrim(to_char((new.requested_change ->> 'discount_amount')::numeric, 'FM99,99,99,99,990')) || ' discount', new.id);
    end if;
  elsif old.status = 'PENDING' and new.status in ('APPROVED', 'REJECTED') then
    perform app_private.notify_approval(new.organization_id, array[new.requester_id], lower(new.status),
      case new.status when 'APPROVED' then 'Discount approved' else 'Discount not approved' end, q.quotation_number, new.id);
  end if;
  return null;
end $$;
create trigger approvals_notify_discount after insert or update of status on public.approvals
  for each row execute function app_private.notify_discount_approval();

-- What each waiting discount needs, for the approvals page.
create function public.get_discount_approval_needs(target_quotation_ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
begin
  if org is null or not app_private.has_permission(org, 'approval.decide')
    or coalesce(cardinality(target_quotation_ids), 0) > 100 then
    raise exception using errcode = '42501', message = 'APPROVAL_DECIDE_PERMISSION_REQUIRED';
  end if;
  return coalesce((select jsonb_object_agg(a.resource_id, jsonb_build_object(
      'approver_role', app_private.discount_approver_role(org, a.branch_id, d.amount),
      'can_approve', a.requester_id is distinct from auth.uid()
        and coalesce(d.amount <= app_private.discount_limit(org, a.branch_id, auth.uid()), true)))
    from public.approvals a join public.quotations q on q.id = a.resource_id
    cross join lateral (select (a.requested_change ->> 'discount_amount')::numeric amount) d
    where a.organization_id = org and a.resource_type = 'quotation' and a.status = 'PENDING'
      and a.resource_id = any (target_quotation_ids)
      and app_private.can_access_record(q.organization_id, q.branch_id, q.team_id, q.assigned_user_id)), '{}'::jsonb);
end $$;

-- ------------------------------------------------------------------ the rules

select pg_temp.patch('public.get_approval_rules()', $m$        'max_discount_percent', rule_row.max_discount_percent,$m$,
  $m$        'max_discount_percent', rule_row.max_discount_percent,
        'role_limits', rule_row.role_limits,$m$);
select pg_temp.patch('public.get_approval_rules()', $m$    'branches', coalesce(($m$,
  $m$    'actions', coalesce((
      select jsonb_agg(jsonb_build_object('type', rule_row.approval_type, 'branch_id', rule_row.branch_id,
        'approver_role', case when rule_row.active then rule_row.approver_role_key end, 'version', rule_row.version,
        'updated_at', rule_row.updated_at, 'updated_by_name', (select p.full_name from public.profiles p where p.id = rule_row.updated_by)))
      from public.approval_rules rule_row
      where rule_row.organization_id = current_organization_id and rule_row.approval_type <> 'QUOTATION_DISCOUNT'
    ), '[]'::jsonb),
    'branches', coalesce(($m$);

do $$
declare
  body text := pg_get_functiondef('public.save_approval_rule(uuid,bigint,uuid,numeric,boolean,uuid)'::regprocedure);
  step record;
begin
  for step in select * from (values
    ('target_active boolean, target_request_id uuid)', 'target_active boolean, target_request_id uuid, target_role_limits jsonb DEFAULT NULL::jsonb)'),
    ('  if not app_private.approval_rule_admin_allowed(', $m$  if target_role_limits is not null then
    if jsonb_typeof(target_role_limits) <> 'object'
      or (select array_agg(k order by k) from jsonb_object_keys(target_role_limits) k)
        is distinct from array['gm_sales', 'sales_consultant', 'showroom_manager', 'team_manager']
      or exists (select 1 from jsonb_each(target_role_limits) e where jsonb_typeof(e.value) <> 'number'
        or (e.value #>> '{}')::numeric not between 0 and 100000000)
      or not ((target_role_limits ->> 'sales_consultant')::numeric <= (target_role_limits ->> 'team_manager')::numeric
        and (target_role_limits ->> 'team_manager')::numeric <= (target_role_limits ->> 'showroom_manager')::numeric
        and (target_role_limits ->> 'showroom_manager')::numeric <= (target_role_limits ->> 'gm_sales')::numeric) then
      raise exception using errcode = '22023', message = 'INVALID_ROLE_LIMITS';
    end if;
  end if;
  if not app_private.approval_rule_admin_allowed($m$),
    ('organization_id, branch_id, max_discount_percent, active, updated_by', 'organization_id, branch_id, max_discount_percent, role_limits, active, updated_by'),
    ('current_organization_id, target_branch_id, round(target_max_discount_percent, 2),', 'current_organization_id, target_branch_id, round(target_max_discount_percent, 2), target_role_limits,'),
    ('    set max_discount_percent = round(target_max_discount_percent, 2),', E'    set max_discount_percent = round(target_max_discount_percent, 2),\n        role_limits = target_role_limits,'),
    ('      and rule_row.organization_id = current_organization_id
    for update;', $m$      and rule_row.organization_id = current_organization_id
      and rule_row.approval_type = 'QUOTATION_DISCOUNT'
    for update;$m$),
    ('    ''max_discount_percent'', saved.max_discount_percent,', E'    ''max_discount_percent'', saved.max_discount_percent,\n    ''role_limits'', saved.role_limits,')
  ) s(mark, replacement) loop
    if (length(body) - length(replace(body, step.mark, ''))) / length(step.mark) <> 1 then
      raise exception 'patch missed: save_approval_rule [%]', left(step.mark, 60);
    end if;
    body := replace(body, step.mark, step.replacement);
  end loop;
  drop function public.save_approval_rule(uuid, bigint, uuid, numeric, boolean, uuid);
  execute body;
end $$;

-- Who has to approve a booking cancellation or a lead transfer; null means nobody.
create function public.save_action_approval_rule(target_type text, target_branch_id uuid, target_approver_role text,
  target_expected_version bigint) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
  old public.approval_rules%rowtype;
  saved public.approval_rules%rowtype;
begin
  if not app_private.approval_rule_admin_allowed(org, false) then
    raise exception using errcode = '42501', message = 'APPROVAL_RULES_MANAGE_REQUIRED';
  end if;
  if target_type is null or target_type not in ('BOOKING_CANCELLATION', 'LEAD_TRANSFER')
    or (target_approver_role is not null and app_private.approver_rank(target_approver_role) is null) then
    raise exception using errcode = '22023', message = 'INVALID_APPROVAL_RULE';
  end if;
  if target_branch_id is not null and not exists (select 1 from public.branches b
    where b.id = target_branch_id and b.organization_id = org and b.deleted_at is null) then
    raise exception using errcode = '42501', message = 'APPROVAL_RULE_BRANCH_DENIED';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('approval_rule:' || org || target_type, 0));
  select * into old from public.approval_rules r where r.organization_id = org and r.approval_type = target_type
    and r.branch_id is not distinct from target_branch_id;
  if coalesce(old.version, 0) is distinct from target_expected_version then
    raise exception using errcode = 'PT409', message = 'APPROVAL_RULE_VERSION_CONFLICT';
  end if;
  if old.id is null then
    insert into public.approval_rules (organization_id, approval_type, branch_id, approver_role_key, active, updated_by)
    values (org, target_type, target_branch_id, coalesce(target_approver_role, 'showroom_manager'),
      target_approver_role is not null, auth.uid()) returning * into saved;
  else
    update public.approval_rules r set approver_role_key = coalesce(target_approver_role, r.approver_role_key),
      active = target_approver_role is not null, version = r.version + 1, updated_by = auth.uid(), updated_at = now()
    where r.id = old.id returning * into saved;
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (org, auth.uid(), 'approval_rule.saved', 'approval_rule', saved.id::text, saved.branch_id,
    jsonb_build_object('before', case when old.id is not null then to_jsonb(old) end, 'after', to_jsonb(saved)));
  return jsonb_build_object('type', saved.approval_type, 'branch_id', saved.branch_id, 'version', saved.version,
    'approver_role', case when saved.active then saved.approver_role_key end);
end $$;

-- ------------------------------------------------------------------ the actions ask first

select pg_temp.patch('public.transition_booking_status(uuid,bigint,text,text,date,uuid)',
  $m$  if normalized_status = 'CANCELLED' and exists ($m$,
  $m$  if normalized_status = 'CANCELLED' and app_private.action_approver_role(current_organization_id,
    booking_row.branch_id, 'BOOKING_CANCELLATION') is not null then
    raise exception using errcode = '42501', message = 'BOOKING_CANCEL_APPROVAL_REQUIRED';
  end if;
  if normalized_status = 'CANCELLED' and exists ($m$);

-- Marking a lead Lost cancels its booking, so the same rule applies there.
select pg_temp.patch('app_private.cancel_bookings_for_lost_lead()', $m$    for update
  loop$m$, $m$    for update
  loop
    if app_private.action_approver_role(new.organization_id, booking_record.branch_id, 'BOOKING_CANCELLATION') is not null then
      raise exception using errcode = '42501', message = 'BOOKING_CANCEL_APPROVAL_REQUIRED';
    end if;$m$);

select pg_temp.patch('public.assign_lead(uuid,uuid,text,text)', $m$  select active_assignment.id into assignment_id$m$,
  $m$  if is_reassignment and prior_owner <> selected_user_id
    and app_private.action_approver_role(target_lead.organization_id, target_lead.branch_id, 'LEAD_TRANSFER') is not null then
    raise exception using errcode = '42501', message = 'LEAD_TRANSFER_APPROVAL_REQUIRED';
  end if;
  select active_assignment.id into assignment_id$m$);

-- The telecaller's own transfer changes. An approved request runs as the approver, for the telecaller.
do $$
declare
  body text;
  fn regprocedure;
begin
  foreach fn in array array['public.cancel_sales_handoff(uuid,text)', 'public.reassign_sales_handoff(uuid,uuid,text)']::regprocedure[] loop
    body := pg_get_functiondef(fn);
    if position(E'  if not app_private.has_permission(current_organization_id, ''lead.update'') then' in body) = 0
      or position(E'declare\n' in body) = 0 then
      raise exception 'patch missed: %', fn;
    end if;
    body := replace(body, 'auth.uid()', 'acting_user_id');
    body := replace(body, E'declare\n', E'declare\n  acting_user_id uuid := coalesce(nullif(current_setting(''app.approved_for_user'', true), '''')::uuid, auth.uid());\n');
    body := replace(body, E'  if not app_private.has_permission(current_organization_id, ''lead.update'') then',
      E'  if app_private.action_approver_role(current_organization_id, target_lead.branch_id, ''LEAD_TRANSFER'') is not null then\n'
      || E'    raise exception using errcode = ''42501'', message = ''LEAD_TRANSFER_APPROVAL_REQUIRED'';\n  end if;\n'
      || E'  if not app_private.has_permission(current_organization_id, ''lead.update'') then');
    execute body;
  end loop;
end $$;

-- The lead goes back to the telecaller who asked, not to the manager who approved.
select pg_temp.patch('app_private.enforce_sales_lead_assignment()', $m$    and new.assigned_user_id = auth.uid()
    and target_is_telecaller$m$, $m$    and new.assigned_user_id = coalesce(nullif(current_setting('app.approved_for_user', true), '')::uuid, auth.uid())
    and target_is_telecaller$m$);

-- ------------------------------------------------------------------ asking and answering

-- target_change: booking {reason}; lead {kind: ASSIGN | MOVE | TAKE_BACK, user_id, assignment_kind, reason}
create function public.request_action_approval(target_type text, target_id uuid, target_change jsonb) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
  why text := nullif(btrim(coalesce(target_change ->> 'reason', '')), '');
  kind text := target_change ->> 'kind';
  new_owner uuid := (target_change ->> 'user_id')::uuid;
  b public.bookings%rowtype;
  l public.leads%rowtype;
  needed text;
  record_type text;
  record_label text;
  change jsonb;
  request public.approvals%rowtype;
begin
  if org is null then raise exception using errcode = '42501', message = 'PERMISSION_DENIED'; end if;
  if why is null or char_length(why) > 500 then
    raise exception using errcode = '22023', message = 'APPROVAL_REASON_REQUIRED';
  end if;
  if target_type = 'BOOKING_CANCELLATION' then
    select * into b from public.bookings where id = target_id and organization_id = org and deleted_at is null;
    if b.id is null or not app_private.has_permission(org, 'booking.manage')
      or not app_private.can_access_record(org, b.branch_id, b.team_id, b.assigned_user_id) then
      raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
    end if;
    if b.status in ('DELIVERED', 'CANCELLED') or b.cancel_requested_at is not null then
      raise exception using errcode = '23514', message = 'APPROVAL_NOT_POSSIBLE';
    end if;
    record_type := 'booking'; record_label := b.booking_number;
    change := jsonb_build_object('reason', why, 'label', b.booking_number,
      'customer', (select full_name from public.customers where id = b.customer_id));
  elsif target_type = 'LEAD_TRANSFER' then
    select * into l from public.leads where id = target_id and organization_id = org and deleted_at is null;
    -- A telecaller who handed the lead to Sales no longer owns it, but may still change that transfer.
    if l.id is null or not (case kind
        when 'ASSIGN' then app_private.has_permission(org, 'lead.assign')
          and app_private.can_access_record(org, l.branch_id, l.team_id, l.assigned_user_id)
        when 'MOVE' then app_private.has_permission(org, 'lead.update')
          and app_private.is_telecaller_handoff_viewer(org, l.id, auth.uid())
        when 'TAKE_BACK' then app_private.has_permission(org, 'lead.update')
          and app_private.is_telecaller_handoff_viewer(org, l.id, auth.uid())
        else false end) then
      raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
    end if;
    if l.assigned_user_id is null
      or (kind = 'ASSIGN' and coalesce(target_change ->> 'assignment_kind', '') not in ('FRESH', 'QUALIFIED'))
      or (kind <> 'TAKE_BACK' and (new_owner is null or new_owner = l.assigned_user_id
        or not exists (select 1 from public.team_members m where m.team_id = l.team_id and m.user_id = new_owner and m.active))) then
      raise exception using errcode = '23514', message = 'APPROVAL_NOT_POSSIBLE';
    end if;
    new_owner := case kind when 'TAKE_BACK' then auth.uid() else new_owner end;
    record_type := 'lead'; record_label := l.customer_name;
    change := jsonb_build_object('reason', why, 'label', l.customer_name, 'customer', l.customer_name, 'kind', kind,
      'assignment_kind', target_change ->> 'assignment_kind', 'from_user_id', l.assigned_user_id, 'to_user_id', new_owner,
      'from_name', (select full_name from public.profiles where id = l.assigned_user_id),
      'to_name', (select full_name from public.profiles where id = new_owner));
  else
    raise exception using errcode = '22023', message = 'INVALID_APPROVAL_TYPE';
  end if;
  needed := app_private.action_approver_role(org, coalesce(b.branch_id, l.branch_id), target_type);
  if needed is null then
    raise exception using errcode = '23514', message = 'APPROVAL_NOT_NEEDED';
  end if;
  begin
    insert into public.approvals (organization_id, branch_id, resource_type, resource_id, approval_type, requested_change,
      requester_id, status)
    values (org, coalesce(b.branch_id, l.branch_id), record_type, target_id, target_type, change, auth.uid(), 'PENDING')
    returning * into request;
  exception when unique_violation then
    raise exception using errcode = '23505', message = 'APPROVAL_ALREADY_REQUESTED';
  end;
  insert into public.approval_history (organization_id, approval_id, actor_id, action, comment)
  values (org, request.id, auth.uid(), 'REQUESTED', why);
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (org, auth.uid(), 'approval.requested', record_type, target_id::text, request.branch_id,
    jsonb_build_object('approval_id', request.id, 'type', target_type, 'change', change, 'approver_role', needed));
  perform app_private.notify_approval(org, app_private.approver_user_ids(org, request.branch_id,
      coalesce(b.team_id, l.team_id), needed), 'requested',
    case target_type when 'BOOKING_CANCELLATION' then 'Booking cancellation waiting for your approval'
      else 'Lead transfer waiting for your approval' end, record_label || ': ' || left(why, 200), request.id);
  return jsonb_build_object('id', request.id, 'approver_role', needed);
end $$;

create function public.decide_action_approval(target_approval_id uuid, target_decision text, target_comment text) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
  note text := nullif(btrim(coalesce(target_comment, '')), '');
  a public.approvals%rowtype;
  b public.bookings%rowtype;
  l public.leads%rowtype;
  why text;
begin
  if org is null or not app_private.has_permission(org, 'approval.decide') then
    raise exception using errcode = '42501', message = 'APPROVAL_DECIDE_PERMISSION_REQUIRED';
  end if;
  if target_decision is null or target_decision not in ('APPROVED', 'REJECTED') or char_length(coalesce(note, '')) > 500
    or (target_decision = 'REJECTED' and note is null) then
    raise exception using errcode = '22023', message = 'INVALID_APPROVAL_DECISION';
  end if;
  select * into a from public.approvals where id = target_approval_id and organization_id = org
    and resource_type in ('booking', 'lead') for update;
  if a.id is null then raise exception using errcode = 'P0002', message = 'APPROVAL_NOT_FOUND'; end if;
  if a.status <> 'PENDING' then raise exception using errcode = 'PT409', message = 'APPROVAL_ALREADY_DECIDED'; end if;
  if a.requester_id = auth.uid() then raise exception using errcode = '42501', message = 'DISTINCT_APPROVER_REQUIRED'; end if;
  if a.resource_type = 'booking' then select * into b from public.bookings where id = a.resource_id;
  else select * into l from public.leads where id = a.resource_id; end if;
  if app_private.action_approver_role(org, a.branch_id, a.approval_type) is not null
    or app_private.user_rank(org, auth.uid()) < 500
    or not app_private.can_access_record(org, a.branch_id, coalesce(b.team_id, l.team_id),
      coalesce(b.assigned_user_id, l.assigned_user_id)) then
    raise exception using errcode = '42501', message = 'APPROVAL_ABOVE_YOUR_ROLE';
  end if;

  if target_decision = 'APPROVED' then
    why := left((a.requested_change ->> 'reason') || ' (asked by '
      || (select full_name from public.profiles where id = a.requester_id) || ')', 500);
    perform set_config('app.approved_action', 'on', true);
    if a.resource_type = 'booking' then
      perform public.transition_booking_status(b.id, b.version, 'CANCELLED', why, null, gen_random_uuid());
    else
      if l.assigned_user_id is distinct from (a.requested_change ->> 'from_user_id')::uuid then
        raise exception using errcode = 'PT409', message = 'APPROVAL_RECORD_CHANGED';
      end if;
      if a.requested_change ->> 'kind' = 'ASSIGN' then
        perform public.assign_lead(l.id, (a.requested_change ->> 'to_user_id')::uuid, a.requested_change ->> 'assignment_kind', why);
      else
        perform set_config('app.approved_for_user', a.requester_id::text, true);
        if a.requested_change ->> 'kind' = 'MOVE' then
          perform public.reassign_sales_handoff(l.id, (a.requested_change ->> 'to_user_id')::uuid, why);
        else
          perform public.cancel_sales_handoff(l.id, why);
        end if;
        perform set_config('app.approved_for_user', '', true);
      end if;
    end if;
    perform set_config('app.approved_action', '', true);
  end if;

  update public.approvals set status = target_decision, current_approver_id = auth.uid(), decided_at = now() where id = a.id;
  insert into public.approval_history (organization_id, approval_id, actor_id, action, comment)
  values (org, a.id, auth.uid(), target_decision, note);
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (org, auth.uid(), 'approval.decided', a.resource_type, a.resource_id::text, a.branch_id,
    jsonb_build_object('approval_id', a.id, 'type', a.approval_type, 'decision', target_decision, 'comment', note));
  perform app_private.notify_approval(org, array[a.requester_id], lower(target_decision),
    case a.approval_type when 'BOOKING_CANCELLATION' then 'Booking cancellation ' else 'Lead transfer ' end
      || case target_decision when 'APPROVED' then 'approved' else 'not approved' end,
    (a.requested_change ->> 'label') || coalesce(': ' || note, ''), a.id);
  return jsonb_build_object('id', a.id, 'status', target_decision);
end $$;

create function public.withdraw_action_approval(target_approval_id uuid) returns void
language plpgsql security definer set search_path to '' as $$
declare a public.approvals%rowtype;
begin
  update public.approvals set status = 'CANCELLED', decided_at = now()
  where id = target_approval_id and requester_id = auth.uid() and status = 'PENDING' and resource_type in ('booking', 'lead')
    and organization_id = app_private.current_tenant_organization() returning * into a;
  if a.id is null then raise exception using errcode = 'PT409', message = 'APPROVAL_ALREADY_DECIDED'; end if;
  insert into public.approval_history (organization_id, approval_id, actor_id, action)
  values (a.organization_id, a.id, auth.uid(), 'WITHDRAWN');
end $$;

create function public.get_action_approvals(target_status text, page_number integer, page_size integer) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
begin
  if org is null or not app_private.has_permission(org, 'approval.decide') or app_private.user_rank(org, auth.uid()) < 500 then
    raise exception using errcode = '42501', message = 'APPROVAL_DECIDE_PERMISSION_REQUIRED';
  end if;
  if target_status is null or target_status not in ('PENDING', 'DECIDED') or page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGE';
  end if;
  return (with rows as materialized (
      select a.* from public.approvals a
      left join public.bookings b on a.resource_type = 'booking' and b.id = a.resource_id
      left join public.leads l on a.resource_type = 'lead' and l.id = a.resource_id
      where a.organization_id = org and a.resource_type in ('booking', 'lead')
        and case target_status when 'PENDING' then a.status = 'PENDING' else a.status in ('APPROVED', 'REJECTED') end
        and app_private.can_access_record(org, a.branch_id, coalesce(b.team_id, l.team_id), coalesce(b.assigned_user_id, l.assigned_user_id)))
    select jsonb_build_object('total', (select count(*) from rows), 'records', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'type', p.approval_type, 'resource_id', p.resource_id, 'change', p.requested_change,
        'branch_name', (select name from public.branches where id = p.branch_id), 'status', p.status,
        'requested_by', (select full_name from public.profiles where id = p.requester_id), 'requested_at', p.created_at,
        'decided_by', (select full_name from public.profiles where id = p.current_approver_id), 'decided_at', p.decided_at,
        'comment', (select h.comment from public.approval_history h where h.approval_id = p.id and h.action = p.status order by h.created_at desc limit 1),
        'approver_role', (app_private.active_approval_rule(org, p.branch_id, p.approval_type)).approver_role_key,
        'can_decide', p.requester_id is distinct from auth.uid()
          and app_private.action_approver_role(org, p.branch_id, p.approval_type) is null)
        order by p.created_at desc, p.id desc)
      from (select * from rows order by created_at desc, id desc limit page_size offset (page_number - 1) * page_size) p), '[]'::jsonb)));
end $$;

-- The waiting request on one booking or lead, shown on that record.
create function public.get_pending_action_approval(target_resource_type text, target_id uuid) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
  a public.approvals%rowtype;
begin
  select * into a from public.approvals where organization_id = org and resource_type = target_resource_type
    and resource_type in ('booking', 'lead') and resource_id = target_id and status = 'PENDING';
  if a.id is null then return null; end if;
  if a.requester_id is distinct from auth.uid() and not (case a.resource_type
    when 'booking' then exists (select 1 from public.bookings b where b.id = target_id
      and app_private.has_permission(org, 'booking.view') and app_private.can_access_record(org, b.branch_id, b.team_id, b.assigned_user_id))
    else exists (select 1 from public.leads l where l.id = target_id
      and app_private.has_permission(org, 'lead.view') and app_private.can_access_record(org, l.branch_id, l.team_id, l.assigned_user_id)) end) then
    return null;
  end if;
  return jsonb_build_object('id', a.id, 'type', a.approval_type, 'change', a.requested_change, 'requested_at', a.created_at,
    'requested_by', (select full_name from public.profiles where id = a.requester_id), 'mine', a.requester_id = auth.uid(),
    'approver_role', (app_private.active_approval_rule(org, a.branch_id, a.approval_type)).approver_role_key);
end $$;

do $$
declare fn regprocedure;
begin
  for fn in select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace where (n.nspname = 'app_private' and p.proname in
    ('approver_rank', 'user_rank', 'active_approval_rule', 'discount_limit', 'discount_approver_role', 'action_approver_role',
     'approver_user_ids', 'notify_approval', 'notify_discount_approval'))
    or (n.nspname = 'public' and p.proname in ('get_discount_approval_needs', 'save_approval_rule', 'save_action_approval_rule',
     'request_action_approval', 'decide_action_approval', 'withdraw_action_approval', 'get_action_approvals', 'get_pending_action_approval')) loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    if fn::text !~ '^app_private' then execute format('grant execute on function %s to authenticated', fn); end if;
  end loop;
end $$;
