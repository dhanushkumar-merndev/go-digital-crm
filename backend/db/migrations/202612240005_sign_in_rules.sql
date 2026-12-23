-- System Administrator operations, part 5 (product decision 2026-12-23): sign-in rules.
--
--  * Sign out when idle: off by default; the browser watches it across tabs.
--  * Longest sign-in for staff: 12 hours to 7 days (default 7, as before). Owner, admins and GM, and
--    anyone who already needed a code before this, keep 3 hours.
--  * Authenticator code by role. A role switched on here keeps the staff length, not 3 hours.
--  * No row means today's behaviour, so nobody is signed out by this release.
--
-- These functions run on every permission check, so they are plpgsql (planned once) with one
-- primary-key lookup added.

create table if not exists public.organization_security_settings (
  organization_id uuid primary key references public.organizations (id),
  idle_minutes integer not null default 0 check (idle_minutes in (0, 15, 30, 60, 120, 240)),
  staff_session_hours integer not null default 168 check (staff_session_hours in (12, 24, 72, 168)),
  mfa_role_keys text[] not null default '{}',
  version bigint not null default 1,
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);
alter table public.organization_security_settings enable row level security;
revoke all on public.organization_security_settings from anon, authenticated;

-- Everyone who needed a code before this release: short sign-in, unchanged rule.
do $$
declare
  body text;
begin
  if to_regprocedure('app_private.sensitive_session(uuid)') is null then
    select btrim(prosrc, E' \n;') into body from pg_proc where oid = 'app_private.requires_mfa(uuid)'::regprocedure;
    execute 'create function app_private.sensitive_session(target_organization_id uuid) returns boolean '
      || 'language plpgsql stable security definer set search_path to '''' as $fn$ begin return (' || body || '); end; $fn$';
  end if;
end $$;
revoke all on function app_private.sensitive_session(uuid) from public, anon, authenticated, service_role;

create or replace function app_private.requires_mfa(target_organization_id uuid)
returns boolean
language plpgsql stable security definer set search_path to '' as $$
declare
  chosen text[];
begin
  if app_private.sensitive_session(target_organization_id) then
    return true;
  end if;
  select s.mfa_role_keys into chosen from public.organization_security_settings s where s.organization_id = target_organization_id;
  if coalesce(cardinality(chosen), 0) = 0 then
    return false;
  end if;
  return exists (select 1 from public.user_role_assignments a join public.roles r on r.id = a.role_id and r.organization_id = a.organization_id
    where a.user_id = auth.uid() and a.active and a.organization_id = target_organization_id and r.role_key = any (chosen));
end;
$$;

create or replace function app_private.current_session_expires_at(target_organization_id uuid)
returns timestamptz
language plpgsql stable security definer set search_path to '' as $$
begin
  return (
    select session_row.created_at + case
      when app_private.sensitive_session(target_organization_id) then interval '3 hours'
      else make_interval(hours => coalesce((select s.staff_session_hours from public.organization_security_settings s
        where s.organization_id = target_organization_id), 168))
    end
    from auth.sessions session_row
    where session_row.id = nullif(auth.jwt() ->> 'session_id', '')::uuid
      and session_row.user_id = auth.uid()
    limit 1);
end;
$$;

do $$
declare
  body text := pg_get_functiondef('app_private.get_access_context_with_legacy_policy()'::regprocedure);
  old_text text := E'session_policy := case\n    when mfa_required then';
begin
  if position('app_private.sensitive_session' in body) = 0 then
    if position(old_text in body) = 0 then
      raise exception 'access context patch found no anchor';
    end if;
    execute replace(body, old_text, E'session_policy := case\n    when app_private.sensitive_session(profile_row.organization_id) then');
  end if;
end $$;

create or replace function public.get_access_context()
returns jsonb
language sql stable security definer set search_path to '' as $$
  with access_context as materialized (
    select app_private.get_access_context_with_legacy_policy() as value
  )
  select case
    when value ->> 'session_policy' = 'SENSITIVE_5_HOURS'
      then pg_catalog.jsonb_set(value, '{session_policy}', pg_catalog.to_jsonb('SENSITIVE_3_HOURS'::text))
    else value
  end || case when value ->> 'destination' = 'CRM' then pg_catalog.jsonb_build_object('idle_minutes', coalesce((
      select s.idle_minutes from public.organization_security_settings s
      where s.organization_id = (value ->> 'organization_id')::uuid), 0)) else '{}'::jsonb end
  from access_context;
$$;

-- Users, Security and the dashboard count the people of a chosen role too.
create or replace function app_private.mfa_role_chosen(target_organization_id uuid, target_role_key text)
returns boolean
language plpgsql stable security definer set search_path to '' as $$
begin
  return exists (select 1 from public.organization_security_settings s
    where s.organization_id = target_organization_id and target_role_key = any (s.mfa_role_keys));
end;
$$;
revoke all on function app_private.mfa_role_chosen(uuid, text) from public, anon, authenticated, service_role;

do $$
declare
  p record;
  body text;
begin
  for p in select * from (values
    ('get_tenant_security_overview', '(role_row.mfa_required', '(role_row.mfa_required or app_private.mfa_role_chosen(caller_org, role_row.role_key)'),
    ('get_admin_overview', 'profile_row.mfa_required or role_row.mfa_required as mfa_required',
      'profile_row.mfa_required or role_row.mfa_required or app_private.mfa_role_chosen(role_row.organization_id, role_row.role_key) as mfa_required'),
    ('admin_overview_extras', '(profile_row.mfa_required or role_row.mfa_required)',
      '(profile_row.mfa_required or role_row.mfa_required or app_private.mfa_role_chosen(role_row.organization_id, role_row.role_key))')
  ) v(fn, old_text, new_text) loop
    select pg_get_functiondef(f.oid) into strict body from pg_proc f where f.proname = p.fn;
    if position('mfa_role_chosen' in body) > 0 then continue; end if;
    if (length(body) - length(replace(body, p.old_text, ''))) / length(p.old_text) <> 1 then
      raise exception 'mfa patch of % did not find its text once', p.fn;
    end if;
    execute replace(body, p.old_text, p.new_text);
  end loop;
end $$;

-- ------------------------------------------------------------------ the page
create or replace function public.get_sign_in_rules()
returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org uuid := app_private.current_tenant_organization();
  rules public.organization_security_settings%rowtype;
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'user.manage') then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  select * into rules from public.organization_security_settings where organization_id = org;
  return jsonb_build_object('idle_minutes', coalesce(rules.idle_minutes, 0), 'staff_session_hours', coalesce(rules.staff_session_hours, 168),
    'version', coalesce(rules.version, 0), 'updated_at', rules.updated_at,
    'updated_by_name', (select p.full_name from public.profiles p where p.id = rules.updated_by),
    'can_edit', app_private.has_organization_wide_scope(org),
    'roles', coalesce((select jsonb_agg(jsonb_build_object('key', r.role_key, 'name', r.name, 'always', r.mfa_required,
        'required', r.mfa_required or r.role_key = any (coalesce(rules.mfa_role_keys, '{}')), 'people', n.people, 'without_code', n.without_code)
        order by r.mfa_required desc, r.authority_level desc nulls last, r.name)
      from public.roles r
      cross join lateral (select count(distinct p.id)::int as people,
          (count(distinct p.id) filter (where not app_private.tenant_user_mfa_enrolled(p.id)))::int as without_code
        from public.user_role_assignments a join public.profiles p on p.id = a.user_id and p.active and p.deleted_at is null
        where a.organization_id = org and a.role_id = r.id and a.active) n
      where r.organization_id = org and r.archived_at is null), '[]'::jsonb));
end;
$$;

create or replace function public.save_sign_in_rules(target_idle_minutes integer, target_staff_hours integer, target_mfa_role_keys text[],
  target_reason text, target_expected_version bigint)
returns jsonb
language plpgsql security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org uuid := app_private.current_tenant_organization();
  old public.organization_security_settings%rowtype;
  keys text[] := coalesce((select array_agg(distinct k order by k) from unnest(target_mfa_role_keys) k where k is not null), '{}');
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'user.manage') then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  perform app_private.assert_admin_branch_write(org, null);
  if target_idle_minutes is null or target_idle_minutes not in (0, 15, 30, 60, 120, 240)
    or target_staff_hours is null or target_staff_hours not in (12, 24, 72, 168) then
    raise exception using errcode = '22023', message = 'INVALID_SIGN_IN_RULES';
  end if;
  if char_length(btrim(coalesce(target_reason, ''))) not between 5 and 1000 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  -- Owner, admins and GM always need the code, so they are not part of the choice.
  if exists (select 1 from unnest(keys) k where not exists (select 1 from public.roles r
      where r.organization_id = org and r.role_key = k and r.archived_at is null and not r.mfa_required)) then
    raise exception using errcode = '22023', message = 'INVALID_SIGN_IN_ROLE';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('sign_in_rules:' || org, 0));
  select * into old from public.organization_security_settings where organization_id = org for update;
  if coalesce(old.version, 0) is distinct from target_expected_version then
    raise exception using errcode = 'PT409', message = 'SIGN_IN_RULES_CHANGED';
  end if;
  insert into public.organization_security_settings as s (organization_id, idle_minutes, staff_session_hours, mfa_role_keys, updated_by)
  values (org, target_idle_minutes, target_staff_hours, keys, auth.uid())
  on conflict (organization_id) do update set idle_minutes = excluded.idle_minutes, staff_session_hours = excluded.staff_session_hours,
    mfa_role_keys = excluded.mfa_role_keys, version = s.version + 1, updated_by = excluded.updated_by, updated_at = now();
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'security.sign_in_rules_changed', 'organization', org::text, jsonb_build_object('reason', btrim(target_reason),
    'from', jsonb_build_object('idle_minutes', coalesce(old.idle_minutes, 0), 'staff_session_hours', coalesce(old.staff_session_hours, 168), 'mfa_role_keys', coalesce(old.mfa_role_keys, '{}')),
    'to', jsonb_build_object('idle_minutes', target_idle_minutes, 'staff_session_hours', target_staff_hours, 'mfa_role_keys', keys)));
  return jsonb_build_object('version', coalesce(old.version, 0) + 1);
end;
$$;

revoke all on function public.get_sign_in_rules(), public.save_sign_in_rules(integer, integer, text[], text, bigint) from public, anon;
grant execute on function public.get_sign_in_rules(), public.save_sign_in_rules(integer, integer, text[], text, bigint) to authenticated, service_role;
