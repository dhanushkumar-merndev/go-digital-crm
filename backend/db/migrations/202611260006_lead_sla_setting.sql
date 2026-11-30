-- Lead SLA: one setting per dealership, applied to every new lead, and an alert when it passes.
--
-- Before: sla_due_at was set only for leads from a connected source, from that connection's
-- lead_sla_minutes (24 h, with no screen to change it). Manual, walk-in, imported and
-- website-form leads never had one, so they never showed SLA Risk, and nobody was told when a
-- lead went past its SLA (manual QA 2026-11-26).
--
-- Now:
-- 1. organizations.lead_sla_minutes (default 1440 = 24 h, 5 min to 7 days), set from Lead &
--    Assignment Settings with team.manage, audited with its old and new value.
-- 2. A BEFORE INSERT trigger sets sla_due_at = created_at + that setting on every new lead,
--    whatever path created it. A changed setting applies to leads created after the change.
-- 3. dispatch_crm_alerts (every minute) notifies the owner and their Team Manager once per
--    lead when an uncontacted New lead passes its SLA. Only SLAs that passed in the last day
--    are considered, so turning this on does not flood anyone with old leads.
-- The derived SLA_RISK work-state is unchanged (it already reads sla_due_at).

alter table public.organizations
  add column lead_sla_minutes integer not null default 1440,
  add constraint organizations_lead_sla_minutes_check check (lead_sla_minutes between 5 and 10080);

create function app_private.set_lead_sla_due_at()
returns trigger
language plpgsql security definer set search_path to ''
as $$
begin
  new.sla_due_at := coalesce(new.created_at, now()) + make_interval(mins => (
    select o.lead_sla_minutes from public.organizations o where o.id = new.organization_id));
  return new;
end;
$$;

create trigger leads_set_sla_due_at
  before insert on public.leads
  for each row execute function app_private.set_lead_sla_due_at();

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.dispatch_crm_alerts(integer, timestamptz)'::regprocedure);
  old_declare constant text := 'declare rule_count integer;';
  new_declare constant text := 'declare breach_count integer; rule_count integer;';
  old_rules constant text := '  begin rule_count := public.dispatch_alert_rules(';
  new_rules constant text := '  with breached as materialized (
    select l.organization_id,l.id,recipient.user_id,''lead-sla:''||l.id::text as key
    from public.leads l
    cross join lateral (
      select l.assigned_user_id as user_id
      union select m.user_id from public.team_members m where m.organization_id=l.organization_id
        and m.team_id=l.team_id and m.member_type=''TEAM_MANAGER'' and m.active
      union select t.manager_id from public.teams t where t.organization_id=l.organization_id and t.id=l.team_id and t.active
    ) recipient
    where l.deleted_at is null and l.first_contacted_at is null and l.lifecycle_status=''New''
      and l.sla_due_at<=target_now and l.sla_due_at>target_now-interval ''1 day''
      and app_private.alert_recipient_allowed(l.organization_id,l.branch_id,l.team_id,l.assigned_user_id,recipient.user_id,''lead.view'')
      and not exists(select 1 from public.calls c where c.organization_id=l.organization_id and c.lead_id=l.id and c.started_at>=l.created_at and c.started_at<=target_now)
      and not exists(select 1 from public.notifications n where n.organization_id=l.organization_id and n.user_id=recipient.user_id and n.dedupe_key=''lead-sla:''||l.id::text)
    order by l.sla_due_at,l.id,recipient.user_id limit target_batch_size
  )
  insert into public.notifications(organization_id,user_id,event_type,title,body,resource_type,resource_id,dedupe_key)
    select organization_id,user_id,''LEAD_SLA_BREACHED'',''Lead is past its SLA'',
      ''This lead has not been contacted within the SLA time. Open the lead and call the customer.'',''lead'',id,key from breached
    on conflict (organization_id,user_id,dedupe_key) where dedupe_key is not null do nothing;
  get diagnostics breach_count=row_count;
  begin rule_count := public.dispatch_alert_rules(';
  old_return constant text := '''customer_dates'',date_count,';
  new_return constant text := '''customer_dates'',date_count,''lead_sla_breach'',breach_count,';
begin
  if position(old_declare in definition) = 0 or position(old_rules in definition) = 0
    or position(old_return in definition) = 0 then
    raise exception 'dispatch_crm_alerts anchors not found';
  end if;
  execute replace(replace(replace(definition, old_declare, new_declare), old_rules, new_rules),
    old_return, new_return);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_lead_alert_settings()'::regprocedure);
  old_object constant text := 'jsonb_build_object(''first_call_alert_minutes'', o.first_call_alert_minutes)';
  new_object constant text := 'jsonb_build_object(''first_call_alert_minutes'', o.first_call_alert_minutes,
    ''lead_sla_minutes'', o.lead_sla_minutes)';
begin
  if position(old_object in definition) = 0 then
    raise exception 'get_lead_alert_settings anchor not found';
  end if;
  execute replace(definition, old_object, new_object);
end;
$patch$;

create function public.update_lead_sla_minutes(target_lead_sla_minutes integer)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  previous integer;
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'team.manage') then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  if target_lead_sla_minutes is null or target_lead_sla_minutes not between 5 and 10080 then
    raise exception using errcode = '22023', message = 'INVALID_LEAD_SLA_MINUTES';
  end if;
  select o.lead_sla_minutes into previous from public.organizations o where o.id = org for update;
  if previous is distinct from target_lead_sla_minutes then
    update public.organizations set lead_sla_minutes = target_lead_sla_minutes, updated_at = now()
    where id = org;
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
    values (org, auth.uid(), 'lead_settings.sla_changed', 'organization', org::text,
      jsonb_build_object('from', previous, 'to', target_lead_sla_minutes));
  end if;
  return jsonb_build_object('lead_sla_minutes', target_lead_sla_minutes);
end;
$$;

revoke all on function app_private.set_lead_sla_due_at() from public, anon, authenticated;
revoke all on function public.update_lead_sla_minutes(integer) from public, anon;
grant execute on function public.update_lead_sla_minutes(integer) to authenticated, service_role;
