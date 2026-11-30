-- Event notification rules (QA checklist: "configure event types, recipients and
-- notification behaviour").
--
-- The Alerts & Notifications page only listed the notification inbox; alert_rules existed
-- but nothing read or wrote it. A rule now says: when <event> happens (optionally in one
-- branch), notify <the record owner> / <the owner's Team Manager> / <everyone holding these
-- roles>, at <severity>. Recipients only hear about records they are already allowed to see
-- (app_private.alert_recipient_allowed, the same check the first-call alert uses), so a rule
-- never widens access.
--
-- dispatch_crm_alerts (run every minute by crm-worker) now also calls
-- dispatch_alert_rules. Each notification carries a dedupe key per rule, event and
-- recipient on the existing unique index, so a recipient never gets the same event twice
-- and a rule only fires for events after it was switched on (looking back at most a day).
--
-- Rules are read and written through RPCs with integration.manage (the same right as the
-- automation rules page), are versioned (PT409 on conflict), soft-deleted and audited.

alter table public.alert_rules
  add column branch_id uuid references public.branches(id),
  add column severity text not null default 'INFO',
  add column notify_owner boolean not null default true,
  add column notify_owner_manager boolean not null default false,
  add column recipient_role_keys text[] not null default '{}',
  add column activated_at timestamptz,
  add column created_by uuid references public.profiles(id),
  add column updated_by uuid references public.profiles(id),
  add column updated_at timestamptz not null default now(),
  add column version bigint not null default 1,
  add column deleted_at timestamptz,
  add constraint alert_rules_event_type_check check (event_type = any (array[
    'LEAD_CREATED', 'LEAD_LOST', 'BOOKING_CONFIRMED', 'BOOKING_CANCELLED',
    'VEHICLE_DELIVERED', 'TEST_DRIVE_COMPLETED', 'COMPLAINT_OPENED'
  ])) not valid,
  add constraint alert_rules_severity_check check (severity in ('INFO', 'WARNING', 'CRITICAL')),
  add constraint alert_rules_name_check check (char_length(btrim(name)) between 2 and 120) not valid,
  add constraint alert_rules_recipient_check check (
    notify_owner or notify_owner_manager or cardinality(recipient_role_keys) > 0
  ) not valid,
  add constraint alert_rules_version_check check (version > 0);

create index alert_rules_active_idx on public.alert_rules (organization_id, event_type)
  where enabled and deleted_at is null;

create function app_private.alert_rule_json(rule public.alert_rules)
returns jsonb language sql stable set search_path to '' as $$
  select jsonb_build_object(
    'id', rule.id, 'name', rule.name, 'event_type', rule.event_type,
    'branch_id', rule.branch_id,
    'branch_name', (select b.name from public.branches b where b.id = rule.branch_id),
    'severity', rule.severity, 'notify_owner', rule.notify_owner,
    'notify_owner_manager', rule.notify_owner_manager,
    'recipient_role_keys', to_jsonb(rule.recipient_role_keys),
    'enabled', rule.enabled, 'activated_at', rule.activated_at,
    'updated_at', rule.updated_at, 'version', rule.version,
    'sent_last_7_days', (
      select count(*) from public.notifications n
      where n.organization_id = rule.organization_id
        and n.dedupe_key like 'rule:' || rule.id::text || ':%'
        and n.created_at >= now() - interval '7 days'
    )
  );
$$;

create function public.get_alert_rules()
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'integration.manage') then
    raise exception using errcode = '42501', message = 'ALERT_RULE_PERMISSION_REQUIRED';
  end if;
  return jsonb_build_object(
    'rules', coalesce((
      select jsonb_agg(app_private.alert_rule_json(r) order by r.created_at, r.id)
      from public.alert_rules r
      where r.organization_id = org and r.deleted_at is null
    ), '[]'::jsonb),
    'branches', coalesce((
      select jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name) order by b.name)
      from public.branches b
      where b.organization_id = org and b.active and b.deleted_at is null
    ), '[]'::jsonb),
    'roles', coalesce((
      select jsonb_agg(jsonb_build_object('key', r.role_key, 'name', r.name)
        order by r.authority_level desc, r.name)
      from public.roles r
      where r.organization_id = org and r.role_key is not null
    ), '[]'::jsonb)
  );
end;
$$;

-- Creates (target_rule_id null) or updates a rule. target_rule ->
--   name, event_type, branch_id, severity, notify_owner, notify_owner_manager,
--   recipient_role_keys, enabled
create function public.save_alert_rule(
  target_rule_id uuid,
  expected_version bigint,
  target_rule jsonb
)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  actor uuid := auth.uid();
  rule_name text := btrim(coalesce(target_rule ->> 'name', ''));
  rule_event text := upper(btrim(coalesce(target_rule ->> 'event_type', '')));
  rule_severity text := upper(btrim(coalesce(target_rule ->> 'severity', 'INFO')));
  rule_branch uuid;
  rule_owner boolean := coalesce((target_rule ->> 'notify_owner')::boolean, false);
  rule_manager boolean := coalesce((target_rule ->> 'notify_owner_manager')::boolean, false);
  rule_enabled boolean := coalesce((target_rule ->> 'enabled')::boolean, true);
  rule_roles text[];
  before_row public.alert_rules;
  saved public.alert_rules;
begin
  if actor is null or org is null or not app_private.has_permission(org, 'integration.manage') then
    raise exception using errcode = '42501', message = 'ALERT_RULE_PERMISSION_REQUIRED';
  end if;
  if jsonb_typeof(target_rule) is distinct from 'object'
    or (target_rule ? 'recipient_role_keys'
      and jsonb_typeof(target_rule -> 'recipient_role_keys') <> 'array')
  then
    raise exception using errcode = '22023', message = 'INVALID_ALERT_RULE';
  end if;
  rule_branch := nullif(target_rule ->> 'branch_id', '')::uuid;
  select coalesce(array_agg(distinct btrim(value)) filter (where btrim(value) <> ''), '{}')
  into rule_roles
  from jsonb_array_elements_text(coalesce(target_rule -> 'recipient_role_keys', '[]'::jsonb)) value;

  if char_length(rule_name) not between 2 and 120
    or rule_event not in ('LEAD_CREATED', 'LEAD_LOST', 'BOOKING_CONFIRMED', 'BOOKING_CANCELLED',
      'VEHICLE_DELIVERED', 'TEST_DRIVE_COMPLETED', 'COMPLAINT_OPENED')
    or rule_severity not in ('INFO', 'WARNING', 'CRITICAL')
    or not (rule_owner or rule_manager or cardinality(rule_roles) > 0)
    or cardinality(rule_roles) > 20
  then
    raise exception using errcode = '22023', message = 'INVALID_ALERT_RULE';
  end if;
  if rule_branch is not null and not exists (
    select 1 from public.branches b
    where b.id = rule_branch and b.organization_id = org and b.deleted_at is null
  ) then
    raise exception using errcode = '22023', message = 'INVALID_ALERT_RULE_BRANCH';
  end if;
  if exists (
    select 1 from unnest(rule_roles) key
    where not exists (select 1 from public.roles r where r.organization_id = org and r.role_key = key)
  ) then
    raise exception using errcode = '22023', message = 'INVALID_ALERT_RULE_ROLE';
  end if;

  if target_rule_id is null then
    insert into public.alert_rules (
      organization_id, name, event_type, conditions, recipients, enabled, branch_id, severity,
      notify_owner, notify_owner_manager, recipient_role_keys, activated_at, created_by,
      updated_by
    ) values (
      org, rule_name, rule_event, '{}'::jsonb, '{}'::jsonb, rule_enabled, rule_branch,
      rule_severity, rule_owner, rule_manager, rule_roles,
      case when rule_enabled then now() end, actor, actor
    ) returning * into saved;
  else
    select * into before_row from public.alert_rules r
    where r.id = target_rule_id and r.organization_id = org and r.deleted_at is null
    for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'ALERT_RULE_NOT_FOUND';
    end if;
    if expected_version is distinct from before_row.version then
      raise exception using errcode = 'PT409', message = 'ALERT_RULE_VERSION_CONFLICT';
    end if;
    update public.alert_rules r set
      name = rule_name, event_type = rule_event, branch_id = rule_branch,
      severity = rule_severity, notify_owner = rule_owner,
      notify_owner_manager = rule_manager, recipient_role_keys = rule_roles,
      enabled = rule_enabled,
      -- Switching a rule on starts it from now, so it never replays older events.
      activated_at = case when rule_enabled and not before_row.enabled then now()
        when rule_enabled then before_row.activated_at end,
      updated_by = actor, updated_at = now(), version = r.version + 1
    where r.id = before_row.id
    returning * into saved;
  end if;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, actor,
    case when target_rule_id is null then 'alert_rule.create' else 'alert_rule.update' end,
    'alert_rule', saved.id,
    jsonb_build_object(
      'before', case when before_row.id is null then null else app_private.alert_rule_json(before_row) end,
      'after', app_private.alert_rule_json(saved)));
  return app_private.alert_rule_json(saved);
end;
$$;

create function public.delete_alert_rule(target_rule_id uuid, expected_version bigint)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  removed public.alert_rules;
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'integration.manage') then
    raise exception using errcode = '42501', message = 'ALERT_RULE_PERMISSION_REQUIRED';
  end if;
  update public.alert_rules r
  set deleted_at = now(), enabled = false, updated_by = auth.uid(), updated_at = now(),
    version = r.version + 1
  where r.id = target_rule_id and r.organization_id = org and r.deleted_at is null
    and r.version = expected_version
  returning * into removed;
  if removed.id is null then
    if exists (select 1 from public.alert_rules r
      where r.id = target_rule_id and r.organization_id = org and r.deleted_at is null) then
      raise exception using errcode = 'PT409', message = 'ALERT_RULE_VERSION_CONFLICT';
    end if;
    raise exception using errcode = 'P0002', message = 'ALERT_RULE_NOT_FOUND';
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'alert_rule.delete', 'alert_rule', removed.id,
    jsonb_build_object('name', removed.name, 'event_type', removed.event_type));
  return jsonb_build_object('id', removed.id, 'deleted', true);
end;
$$;

create function public.dispatch_alert_rules(
  target_batch_size integer default 200,
  target_now timestamptz default now()
)
returns integer
language plpgsql security definer set search_path to ''
as $$
declare
  sent integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_batch_size is null or target_batch_size not between 1 and 500 or target_now is null then
    raise exception using errcode = '22023', message = 'INVALID_ALERT_BATCH';
  end if;

  with rule as materialized (
    select r.*, greatest(r.activated_at, target_now - interval '1 day') as since
    from public.alert_rules r
    join public.organizations o on o.id = r.organization_id
      and o.status = 'ACTIVE' and o.deleted_at is null
    where r.enabled and r.deleted_at is null and r.activated_at is not null
  ), event as materialized (
    select r.id as rule_id, l.organization_id, l.branch_id, l.team_id,
      l.assigned_user_id as owner_id, 'lead'::text as resource_type, l.id as resource_id,
      l.id::text as event_key, 'lead.view'::text as permission,
      'New lead' as title,
      'A new lead was created' || coalesce(' from ' || l.source::text, '') || '. Open it to follow up.' as body
    from rule r join public.leads l on l.organization_id = r.organization_id
    where r.event_type = 'LEAD_CREATED' and l.deleted_at is null
      and l.created_at > r.since and l.created_at <= target_now
      and (r.branch_id is null or l.branch_id = r.branch_id)
    union all
    select r.id, l.organization_id, l.branch_id, l.team_id, l.assigned_user_id, 'lead', l.id,
      h.id::text, 'lead.view', 'Lead marked Lost',
      'A lead was marked Lost' || coalesce(': ' || nullif(btrim(h.reason), ''), '') || '.'
    from rule r
    join public.lead_stage_history h on h.organization_id = r.organization_id
    join public.leads l on l.id = h.lead_id and l.organization_id = h.organization_id
    where r.event_type = 'LEAD_LOST' and h.to_status::text = 'Lost'
      and h.created_at > r.since and h.created_at <= target_now and l.deleted_at is null
      and (r.branch_id is null or l.branch_id = r.branch_id)
    union all
    select r.id, b.organization_id, b.branch_id, b.team_id, b.assigned_user_id,
      case when b.lead_id is not null then 'lead' else 'customer' end,
      coalesce(b.lead_id, b.customer_id), b.id::text, 'booking.view', 'Booking confirmed',
      'Booking ' || b.booking_number || ' was confirmed.'
    from rule r join public.bookings b on b.organization_id = r.organization_id
    where r.event_type = 'BOOKING_CONFIRMED' and b.deleted_at is null
      and b.status <> 'CANCELLED' and coalesce(b.lead_id, b.customer_id) is not null
      and b.created_at > r.since and b.created_at <= target_now
      and (r.branch_id is null or b.branch_id = r.branch_id)
    union all
    select r.id, b.organization_id, b.branch_id, b.team_id, b.assigned_user_id,
      case when b.lead_id is not null then 'lead' else 'customer' end,
      coalesce(b.lead_id, b.customer_id), h.id::text, 'booking.view',
      case h.to_status when 'CANCELLED' then 'Booking cancelled' else 'Vehicle delivered' end,
      'Booking ' || b.booking_number ||
        case h.to_status when 'CANCELLED' then ' was cancelled.' else ' was delivered to the customer.' end
    from rule r
    join public.booking_status_history h on h.organization_id = r.organization_id
    join public.bookings b on b.id = h.booking_id and b.organization_id = h.organization_id
    where ((r.event_type = 'BOOKING_CANCELLED' and h.to_status = 'CANCELLED')
        or (r.event_type = 'VEHICLE_DELIVERED' and h.to_status = 'DELIVERED'))
      and h.created_at > r.since and h.created_at <= target_now
      and b.deleted_at is null and coalesce(b.lead_id, b.customer_id) is not null
      and (r.branch_id is null or b.branch_id = r.branch_id)
    union all
    select r.id, t.organization_id, t.branch_id, t.team_id, t.assigned_user_id,
      case when t.lead_id is not null then 'lead' else 'customer' end,
      coalesce(t.lead_id, t.customer_id), t.id::text, 'test_drive.view',
      'Test drive completed', 'A test drive was completed. Follow up with a quotation.'
    from rule r join public.test_drives t on t.organization_id = r.organization_id
    where r.event_type = 'TEST_DRIVE_COMPLETED' and t.completed_at is not null
      and t.completed_at > r.since and t.completed_at <= target_now
      and coalesce(t.lead_id, t.customer_id) is not null
      and (r.branch_id is null or t.branch_id = r.branch_id)
    union all
    select r.id, c.organization_id, c.branch_id, null::uuid, c.assigned_user_id, 'customer',
      c.customer_id, c.id::text, 'customer.view', 'Complaint opened',
      'Complaint ' || c.case_number || ': ' || left(c.subject, 120)
    from rule r join public.customer_care_cases c on c.organization_id = r.organization_id
    where r.event_type = 'COMPLAINT_OPENED' and c.case_type = 'COMPLAINT'
      and c.deleted_at is null and c.customer_id is not null
      and c.created_at > r.since and c.created_at <= target_now
      and (r.branch_id is null or c.branch_id = r.branch_id)
  ), recipient as materialized (
    select e.*, r.severity, who.user_id,
      'rule:' || e.rule_id::text || ':' || e.event_key as key
    from event e
    join rule r on r.id = e.rule_id
    cross join lateral (
      select e.owner_id as user_id where r.notify_owner and e.owner_id is not null
      union
      select m.user_id from public.team_members m
      where r.notify_owner_manager and m.organization_id = e.organization_id
        and m.team_id = e.team_id and m.member_type = 'TEAM_MANAGER' and m.active
      union
      select t.manager_id from public.teams t
      where r.notify_owner_manager and t.organization_id = e.organization_id
        and t.id = e.team_id and t.active and t.manager_id is not null
      union
      select a.user_id from public.user_role_assignments a
      join public.roles ro on ro.id = a.role_id and ro.organization_id = a.organization_id
      where a.organization_id = e.organization_id and a.active
        and ro.role_key = any(r.recipient_role_keys)
    ) who
    where who.user_id is not null
      and app_private.alert_recipient_allowed(e.organization_id, e.branch_id, e.team_id,
        e.owner_id, who.user_id, e.permission)
      and not exists (
        select 1 from public.notifications n
        where n.organization_id = e.organization_id and n.user_id = who.user_id
          and n.dedupe_key = 'rule:' || e.rule_id::text || ':' || e.event_key
      )
    order by e.rule_id, e.event_key, who.user_id
    limit target_batch_size
  )
  insert into public.notifications (
    organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key
  )
  select organization_id, user_id,
    case severity when 'CRITICAL' then 'ALERT_RULE_CRITICAL'
      when 'WARNING' then 'ALERT_RULE_WARNING' else 'ALERT_RULE' end,
    case severity when 'CRITICAL' then 'Urgent: ' else '' end || title,
    body, resource_type, resource_id, key
  from recipient
  on conflict (organization_id, user_id, dedupe_key) where dedupe_key is not null do nothing;
  get diagnostics sent = row_count;
  return sent;
end;
$$;

revoke all on function public.get_alert_rules() from public, anon;
revoke all on function public.save_alert_rule(uuid, bigint, jsonb) from public, anon;
revoke all on function public.delete_alert_rule(uuid, bigint) from public, anon;
revoke all on function public.dispatch_alert_rules(integer, timestamptz) from public, anon, authenticated;
grant execute on function public.get_alert_rules() to authenticated;
grant execute on function public.save_alert_rule(uuid, bigint, jsonb) to authenticated;
grant execute on function public.delete_alert_rule(uuid, bigint) to authenticated;
grant execute on function public.dispatch_alert_rules(integer, timestamptz) to service_role;
revoke all on function app_private.alert_rule_json(public.alert_rules) from public, anon;

-- The per-minute alert pass also runs the rules. A failure in one rule pass must not stop
-- the first-call and customer-date alerts, so it is caught and reported.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.dispatch_crm_alerts(integer, timestamptz)'::regprocedure);
  old_decl constant text := 'declare sla_count integer;';
  new_decl constant text := 'declare rule_count integer; rule_error text; sla_count integer;';
  old_return constant text := 'return jsonb_build_object(''lead_sla'',sla_count,''customer_dates'',date_count);';
  new_return constant text := 'begin rule_count := public.dispatch_alert_rules(target_batch_size,target_now);
  exception when others then rule_count := 0; rule_error := sqlstate; end;
  return jsonb_build_object(''lead_sla'',sla_count,''customer_dates'',date_count,''rules'',rule_count)
    || case when rule_error is null then ''{}''::jsonb else jsonb_build_object(''rules_error'',rule_error) end;';
begin
  if position(old_decl in definition) = 0 or position(old_return in definition) = 0 then
    raise exception 'dispatch_crm_alerts anchors not found';
  end if;
  execute replace(replace(definition, old_decl, new_decl), old_return, new_return);
end;
$patch$;
