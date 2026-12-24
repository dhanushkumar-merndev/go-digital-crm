-- Client Admin, part 3 (product decision 2026-12-24): working hours and holidays that count.
--
--  * branches.working_hours is {"monday": {"opens": "09:00", "closes": "19:00"}, ...}; a day that is
--    missing is closed. {} means hours are not set, so every minute counts.
--  * branch_holidays: one branch, or every branch when branch_id is null.
--  * organizations.sla_open_hours_only (off by default): a new lead's first-contact deadline and the
--    first-call alert count open minutes only. Leads that already exist keep their deadline.

create table if not exists public.branch_holidays (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  branch_id uuid references public.branches (id),
  holiday_on date not null,
  name text not null check (char_length(btrim(name)) between 2 and 80),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by uuid references public.profiles (id)
);
create unique index if not exists branch_holidays_day_idx
  on public.branch_holidays (organization_id, branch_id, holiday_on) nulls not distinct where deleted_at is null;
alter table public.branch_holidays enable row level security;
alter table public.branch_holidays force row level security;
revoke all on public.branch_holidays from public, anon, authenticated;

alter table public.organizations add column if not exists sla_open_hours_only boolean not null default false;

create or replace function app_private.valid_working_hours(hours jsonb)
returns boolean
language plpgsql immutable set search_path to ''
as $function$
declare
  day record;
begin
  if hours is null or jsonb_typeof(hours) <> 'object' then return false; end if;
  for day in select key, value from jsonb_each(hours) loop
    if day.key not in ('monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday')
      or jsonb_typeof(day.value) <> 'object'
      or coalesce(day.value ->> 'opens', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      or coalesce(day.value ->> 'closes', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      or (day.value ->> 'closes') <= (day.value ->> 'opens') then
      return false;
    end if;
  end loop;
  return true;
end;
$function$;

-- The hours were free JSON until now. "mon_sat": "09:00-19:00" was the only other form in use;
-- anything that still cannot be read is cleared (nothing ever read it) and kept in the audit log.
update public.branches b
set working_hours = (select jsonb_object_agg(d, jsonb_build_object('opens', split_part(b.working_hours ->> 'mon_sat', '-', 1),
    'closes', split_part(b.working_hours ->> 'mon_sat', '-', 2)))
  from unnest(array['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']) d)
where b.working_hours ->> 'mon_sat' ~ '^[0-2][0-9]:[0-5][0-9]-[0-2][0-9]:[0-5][0-9]$'
  and (select count(*) from jsonb_object_keys(b.working_hours)) = 1;
insert into public.audit_logs (organization_id, action, resource_type, resource_id, branch_id, metadata)
select organization_id, 'branch.working_hours_cleared', 'branch', id::text, id, jsonb_build_object('previous', working_hours)
from public.branches where not app_private.valid_working_hours(working_hours);
update public.branches set working_hours = '{}'::jsonb where not app_private.valid_working_hours(working_hours);

do $$
declare
  body text := pg_get_functiondef('app_private.validate_branch_administration_row()'::regprocedure);
  mark text := '    or jsonb_typeof(new.working_hours) <> ''object''';
begin
  if strpos(body, mark) = 0 then
    raise exception 'branch validation patch missed';
  end if;
  execute replace(body, mark, '    or not app_private.valid_working_hours(new.working_hours)');
end $$;

-- start + minutes, counting only the minutes the branch is open.
create or replace function app_private.add_open_minutes(target_branch_id uuid, start_at timestamptz, minutes integer)
returns timestamptz
language plpgsql stable security definer set search_path to ''
as $function$
declare
  b record;
  day date;
  slot jsonb;
  opens timestamptz;
  closes timestamptz;
  left_over interval := make_interval(mins => minutes);
begin
  select branch.organization_id, branch.working_hours, branch.timezone into b from public.branches branch where branch.id = target_branch_id;
  if b.working_hours is null or b.working_hours = '{}'::jsonb then
    return start_at + left_over;
  end if;
  day := (start_at at time zone b.timezone)::date;
  for i in 0..90 loop
    slot := b.working_hours -> (array['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'])[extract(isodow from day + i)::integer];
    if slot is not null and not exists (select 1 from public.branch_holidays h
      where h.organization_id = b.organization_id and h.deleted_at is null and h.holiday_on = day + i
        and (h.branch_id is null or h.branch_id = target_branch_id)) then
      opens := greatest(start_at, ((day + i) + (slot ->> 'opens')::time) at time zone b.timezone);
      closes := ((day + i) + (slot ->> 'closes')::time) at time zone b.timezone;
      if closes > opens then
        if closes - opens >= left_over then
          return opens + left_over;
        end if;
        left_over := left_over - (closes - opens);
      end if;
    end if;
  end loop;
  return start_at + make_interval(mins => minutes);
end;
$function$;

-- When a lead waiting since start_at runs out of its minutes, by the dealership's choice.
create or replace function app_private.response_deadline(org uuid, target_branch_id uuid, start_at timestamptz, minutes integer)
returns timestamptz
language sql stable security definer set search_path to ''
as $function$
  select case when (select o.sla_open_hours_only from public.organizations o where o.id = org)
    then app_private.add_open_minutes(target_branch_id, start_at, minutes)
    else start_at + make_interval(mins => minutes) end;
$function$;

create or replace function app_private.set_lead_sla_due_at()
returns trigger
language plpgsql security definer set search_path to ''
as $function$
begin
  new.sla_due_at := app_private.response_deadline(new.organization_id, new.branch_id, coalesce(new.created_at, now()),
    (select o.lead_sla_minutes from public.organizations o where o.id = new.organization_id));
  return new;
end;
$function$;

-- The first-call alert keeps its cheap time filter and adds the open-hours test only when it is on.
do $$
declare
  fn regprocedure := (select p.oid from pg_proc p where p.oid = 'public.dispatch_crm_alerts'::regproc);
  body text := pg_get_functiondef(fn);
  mark text := '      and l.created_at<=target_now-make_interval(mins => (select o.first_call_alert_minutes from public.organizations o where o.id=l.organization_id))';
begin
  if strpos(body, mark) = 0 then
    raise exception 'first-call alert patch missed';
  end if;
  execute replace(body, mark, mark || '
      and (not (select o.sla_open_hours_only from public.organizations o where o.id=l.organization_id)
        or app_private.add_open_minutes(l.branch_id, l.created_at, (select o.first_call_alert_minutes from public.organizations o where o.id=l.organization_id)) <= target_now)');
end $$;

create or replace function public.get_working_time()
returns jsonb
language plpgsql stable security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['team.manage']);
begin
  return jsonb_build_object(
    'open_hours_only', (select o.sla_open_hours_only from public.organizations o where o.id = org),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name, 'hours_set', b.working_hours <> '{}'::jsonb) order by b.name)
      from public.branches b where b.organization_id = org and b.active and b.deleted_at is null
        and app_private.can_access_branch(org, b.id)), '[]'::jsonb),
    'holidays', coalesce((select jsonb_agg(jsonb_build_object('id', h.id, 'branch_id', h.branch_id, 'branch_name', b.name,
        'holiday_on', h.holiday_on, 'name', h.name) order by h.holiday_on, h.name)
      from public.branch_holidays h left join public.branches b on b.id = h.branch_id
      where h.organization_id = org and h.deleted_at is null and h.holiday_on >= (now() at time zone 'Asia/Kolkata')::date
        and (h.branch_id is null or app_private.can_access_branch(org, h.branch_id))), '[]'::jsonb));
end;
$function$;

create or replace function public.set_sla_open_hours_only(target_enabled boolean)
returns boolean
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['team.manage']);
begin
  perform app_private.assert_admin_branch_write(org, null);
  if target_enabled is null then
    raise exception using errcode = '22023', message = 'INVALID_SETTING';
  end if;
  update public.organizations set sla_open_hours_only = target_enabled where id = org and sla_open_hours_only <> target_enabled;
  if found then
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
    values (org, auth.uid(), 'lead_settings.open_hours_changed', 'organization', org::text, jsonb_build_object('enabled', target_enabled));
  end if;
  return target_enabled;
end;
$function$;

create or replace function public.add_branch_holiday(target_branch_id uuid, target_date date, target_name text)
returns uuid
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['team.manage']);
  saved uuid;
begin
  perform app_private.assert_admin_branch_write(org, target_branch_id);
  if target_date is null or target_date < (now() at time zone 'Asia/Kolkata')::date or target_date > current_date + 800
    or char_length(btrim(coalesce(target_name, ''))) not between 2 and 80 then
    raise exception using errcode = '22023', message = 'INVALID_HOLIDAY';
  end if;
  insert into public.branch_holidays (organization_id, branch_id, holiday_on, name, created_by)
  values (org, target_branch_id, target_date, btrim(target_name), auth.uid())
  on conflict do nothing returning id into saved;
  if saved is null then
    raise exception using errcode = 'PT409', message = 'HOLIDAY_EXISTS';
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (org, auth.uid(), 'branch.holiday_added', 'branch_holiday', saved::text, target_branch_id,
    jsonb_build_object('date', target_date, 'name', btrim(target_name)));
  return saved;
end;
$function$;

create or replace function public.remove_branch_holiday(target_holiday_id uuid)
returns boolean
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['team.manage']);
  old public.branch_holidays%rowtype;
begin
  select * into old from public.branch_holidays h
  where h.id = target_holiday_id and h.organization_id = org and h.deleted_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'HOLIDAY_NOT_FOUND';
  end if;
  perform app_private.assert_admin_branch_write(org, old.branch_id);
  update public.branch_holidays set deleted_at = now(), deleted_by = auth.uid() where id = old.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (org, auth.uid(), 'branch.holiday_removed', 'branch_holiday', old.id::text, old.branch_id,
    jsonb_build_object('date', old.holiday_on, 'name', old.name));
  return true;
end;
$function$;

do $$
declare
  fn regprocedure;
begin
  foreach fn in array array['app_private.valid_working_hours(jsonb)', 'app_private.add_open_minutes(uuid,timestamptz,integer)',
    'app_private.response_deadline(uuid,uuid,timestamptz,integer)']::regprocedure[] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
  end loop;
  foreach fn in array array['public.get_working_time()', 'public.set_sla_open_hours_only(boolean)',
    'public.add_branch_holiday(uuid,date,text)', 'public.remove_branch_holiday(uuid)']::regprocedure[] loop
    execute format('revoke all on function %s from public, anon', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;
