-- First-call alert: how long a fresh lead may wait for its first call before the owner and
-- their Team Manager are notified.
--
-- dispatch_crm_alerts (run every minute by crm-worker) already sends this alert once per
-- lead and recipient, but the wait was fixed at five minutes. The QA checklist asks for it
-- to be configurable, so each organisation now stores first_call_alert_minutes (default 5,
-- 1 to 240) and the alert reads it. The derived SLA Risk work-state is a separate rule
-- (leads.sla_due_at) and does not change.
--
-- get_lead_alert_settings / update_lead_alert_settings are read and written from Lead &
-- Assignment Settings, with team.manage (the same right that sets a team's assignment
-- mode). The change is audited with its old and new value.

alter table public.organizations
  add column first_call_alert_minutes integer not null default 5,
  add constraint organizations_first_call_alert_minutes_check
    check (first_call_alert_minutes between 1 and 240);

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.dispatch_crm_alerts(integer, timestamptz)'::regprocedure);
  old_wait constant text := 'and l.created_at<=target_now-interval ''5 minutes''';
  new_wait constant text := 'and l.created_at<=target_now-make_interval(mins => (select o.first_call_alert_minutes from public.organizations o where o.id=l.organization_id))';
  old_body constant text := '''This lead has had no call recorded within five minutes. Open the lead to follow up.''';
  new_body constant text := '''This lead has had no call recorded within the first-call time. Open the lead to follow up.''';
begin
  if position(old_wait in definition) = 0 or position(old_body in definition) = 0 then
    raise exception 'dispatch_crm_alerts anchors not found';
  end if;
  execute replace(replace(definition, old_wait, new_wait), old_body, new_body);
end;
$patch$;

create function public.get_lead_alert_settings()
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'team.manage') then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  return (select jsonb_build_object('first_call_alert_minutes', o.first_call_alert_minutes)
    from public.organizations o where o.id = org);
end;
$$;

create function public.update_lead_alert_settings(target_first_call_alert_minutes integer)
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
  if target_first_call_alert_minutes is null
    or target_first_call_alert_minutes not between 1 and 240 then
    raise exception using errcode = '22023', message = 'INVALID_FIRST_CALL_ALERT_MINUTES';
  end if;
  select o.first_call_alert_minutes into previous from public.organizations o
  where o.id = org for update;
  if previous is distinct from target_first_call_alert_minutes then
    update public.organizations set first_call_alert_minutes = target_first_call_alert_minutes,
      updated_at = now() where id = org;
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
    values (org, auth.uid(), 'lead_settings.first_call_alert_changed', 'organization', org::text,
      jsonb_build_object('from', previous, 'to', target_first_call_alert_minutes));
  end if;
  return jsonb_build_object('first_call_alert_minutes', target_first_call_alert_minutes);
end;
$$;

revoke all on function public.get_lead_alert_settings() from public, anon;
revoke all on function public.update_lead_alert_settings(integer) from public, anon;
grant execute on function public.get_lead_alert_settings() to authenticated, service_role;
grant execute on function public.update_lead_alert_settings(integer) to authenticated, service_role;
