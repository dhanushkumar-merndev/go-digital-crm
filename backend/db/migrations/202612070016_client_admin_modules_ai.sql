-- Client Admin, phase 4: Modules & Access (§54.6 §43-45) and AI & Usage (§54.6 §50-55).
--
-- Modules & Access
-- * A module the Super Admin enabled can be switched off for the dealership
--   (organization_module_entitlements.tenant_disabled). Only Super Admin can switch on a module
--   the plan does not include; the tenant switch never widens the entitlement.
-- * Per module, each custom role gets No access / View / Manage: the module's permissions are
--   granted or revoked on that role ("finance.view = true, finance.manage = false"). System
--   role presets stay immutable (validate_role_permission_write refuses any change), so the
--   page shows their access read-only and offers "Clone as custom role". The caller must
--   outrank the role and hold every permission that changes (the delegation ceiling), exactly
--   as save_delegated_role / revoke_role_permission.
--
-- AI & Usage
-- * organization_ai_feature_settings turns an AI feature off for the dealership. The check
--   sits in the three functions every AI charge goes through (reserve_ai_credits,
--   consume_credits, consume_platform_ai_credits), so no caller can skip it.
-- * get_tenant_ai_usage: allocation / usage / remaining KPIs, a per-feature daily series,
--   usage by user, tracking usage and the feature switches, in one call.

alter table public.organization_module_entitlements
  add column if not exists tenant_disabled boolean not null default false,
  add column if not exists tenant_updated_by uuid references public.profiles(id),
  add column if not exists tenant_updated_at timestamptz;

create table if not exists public.organization_ai_feature_settings (
  organization_id uuid not null references public.organizations(id),
  feature_key text not null check (feature_key in (
    'TRANSCRIPTION', 'CALL_SUMMARY', 'FIELD_EXTRACTION', 'BUSINESS_SUMMARY', 'AI_IMAGE',
    'VEHICLE_COMPARISON', 'REVIEW_REPHRASE'
  )),
  enabled boolean not null default true,
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now(),
  primary key (organization_id, feature_key)
);
alter table public.organization_ai_feature_settings enable row level security;
revoke all on table public.organization_ai_feature_settings from anon, authenticated;

-- ---------------------------------------------------------------------------------------
-- AI feature switches
-- ---------------------------------------------------------------------------------------

-- The switch a ledger feature name belongs to; null for features that have no switch.
create or replace function app_private.ai_feature_group(target_feature text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case lower(btrim(coalesce(target_feature, '')))
    when 'transcription' then 'TRANSCRIPTION'
    when 'call_transcription' then 'TRANSCRIPTION'
    when 'ai_summary' then 'CALL_SUMMARY'
    when 'summary' then 'CALL_SUMMARY'
    when 'call_summary' then 'CALL_SUMMARY'
    when 'call_summary_and_extraction' then 'CALL_SUMMARY'
    when 'field_extraction' then 'FIELD_EXTRACTION'
    when 'business_summary' then 'BUSINESS_SUMMARY'
    when 'dashboard_ai_summary' then 'BUSINESS_SUMMARY'
    when 'customer_ai_summary' then 'BUSINESS_SUMMARY'
    when 'ai_image_generation' then 'AI_IMAGE'
    when 'ai_image' then 'AI_IMAGE'
    when 'vehicle_comparison' then 'VEHICLE_COMPARISON'
    when 'review_rephrase' then 'REVIEW_REPHRASE'
    else null
  end;
$$;

create or replace function app_private.assert_ai_feature_enabled(
  target_organization_id uuid,
  target_feature text
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.organization_ai_feature_settings setting_row
    where setting_row.organization_id = target_organization_id
      and setting_row.feature_key = app_private.ai_feature_group(target_feature)
      and not setting_row.enabled
  ) then
    raise exception using errcode = 'P0001', message = 'AI_FEATURE_DISABLED',
      detail = app_private.ai_feature_group(target_feature);
  end if;
end;
$$;
revoke all on function app_private.assert_ai_feature_enabled(uuid, text) from public, anon, authenticated;

do $patch$
declare
  definition text;
  check_sql text := $c$  perform app_private.assert_ai_feature_enabled(target_organization_id, target_feature);
$c$;
begin
  definition := pg_get_functiondef('public.reserve_ai_credits(uuid,integer,text,text)'::regprocedure);
  if position('assert_ai_feature_enabled' in definition) = 0 then
    if position($a$  select coalesce(balance_row.balance, 0) into current_balance$a$ in definition) = 0 then
      raise exception 'reserve_ai_credits anchor not found';
    end if;
    -- After the idempotent replay, so a reservation already made still resolves.
    execute replace(definition, $a$  select coalesce(balance_row.balance, 0) into current_balance$a$,
      check_sql || $a$  select coalesce(balance_row.balance, 0) into current_balance$a$);
  end if;

  definition := pg_get_functiondef('public.consume_platform_ai_credits(uuid,integer,text,text)'::regprocedure);
  if position('assert_ai_feature_enabled' in definition) = 0 then
    if position($a$  select coalesce(sum(amount), 0) into current_balance from public.credit_ledger$a$ in definition) = 0 then
      raise exception 'consume_platform_ai_credits anchor not found';
    end if;
    execute replace(definition,
      $a$  select coalesce(sum(amount), 0) into current_balance from public.credit_ledger$a$,
      check_sql || $a$  select coalesce(sum(amount), 0) into current_balance from public.credit_ledger$a$);
  end if;

  definition := pg_get_functiondef(
    'public.consume_credits(uuid,credit_ledger_kind,bigint,text,text,text)'::regprocedure);
  if position('assert_ai_feature_enabled' in definition) = 0 then
    if position($a$  perform pg_advisory_xact_lock(
    hashtextextended(target_organization_id::text || ':' || target_ledger::text, 0)
  );$a$ in definition) = 0 then
      raise exception 'consume_credits anchor not found';
    end if;
    execute replace(definition, $a$  perform pg_advisory_xact_lock(
    hashtextextended(target_organization_id::text || ':' || target_ledger::text, 0)
  );$a$, $r$  if target_ledger = 'AI' then
    perform app_private.assert_ai_feature_enabled(target_organization_id, target_feature);
  end if;
  perform pg_advisory_xact_lock(
    hashtextextended(target_organization_id::text || ':' || target_ledger::text, 0)
  );$r$);
  end if;
end;
$patch$;

-- Organization-wide administrators who may change dealership configuration.
create or replace function app_private.assert_tenant_configuration_admin()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null
    or current_organization_id is null
    or not app_private.mfa_policy_satisfied(current_organization_id)
    or not app_private.has_organization_wide_scope(current_organization_id)
    or not app_private.has_permission(current_organization_id, 'role.manage')
  then
    raise exception using errcode = '42501', message = 'TENANT_CONFIGURATION_ACCESS_REQUIRED';
  end if;
  return current_organization_id;
end;
$$;
revoke all on function app_private.assert_tenant_configuration_admin() from public, anon, authenticated;

create or replace function public.set_tenant_ai_feature(
  target_feature_key text,
  target_enabled boolean,
  target_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.assert_tenant_configuration_admin();
  normalized_key text := upper(btrim(coalesce(target_feature_key, '')));
  normalized_reason text := btrim(coalesce(target_reason, ''));
begin
  if normalized_key not in ('TRANSCRIPTION', 'CALL_SUMMARY', 'FIELD_EXTRACTION', 'BUSINESS_SUMMARY',
      'AI_IMAGE', 'VEHICLE_COMPARISON', 'REVIEW_REPHRASE')
    or target_enabled is null
    or char_length(normalized_reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'INVALID_AI_FEATURE_SETTING';
  end if;
  insert into public.organization_ai_feature_settings (
    organization_id, feature_key, enabled, updated_by, updated_at
  ) values (current_organization_id, normalized_key, target_enabled, auth.uid(), now())
  on conflict (organization_id, feature_key) do update
    set enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = now();
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    current_organization_id, auth.uid(),
    case when target_enabled then 'ai.feature_enabled' else 'ai.feature_disabled' end,
    'ai_feature', normalized_key, jsonb_build_object('reason', normalized_reason)
  );
  return jsonb_build_object('feature_key', normalized_key, 'enabled', target_enabled);
end;
$$;
revoke all on function public.set_tenant_ai_feature(text, boolean, text) from public, anon;
grant execute on function public.set_tenant_ai_feature(text, boolean, text) to authenticated;

create or replace function public.get_tenant_ai_usage(target_days integer default 30)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.current_tenant_organization();
  range_start date;
  today date := timezone('Asia/Kolkata', now())::date;
begin
  if target_days not in (7, 30, 90) then
    raise exception using errcode = '22023', message = 'INVALID_AI_USAGE_PERIOD';
  end if;
  if current_organization_id is null
    or not app_private.has_organization_wide_scope(current_organization_id)
    or not app_private.has_permission(current_organization_id, 'credit.view')
  then
    raise exception using errcode = '42501', message = 'AI_USAGE_PERMISSION_REQUIRED';
  end if;
  range_start := today - (target_days - 1);

  return (
    with ledger as materialized (
      select ledger_row.amount, ledger_row.transaction_type, ledger_row.feature,
        ledger_row.user_id, ledger_row.created_at,
        timezone('Asia/Kolkata', ledger_row.created_at)::date as local_date,
        coalesce(app_private.ai_feature_group(ledger_row.feature),
          case when upper(coalesce(ledger_row.feature, '')) = 'TRACKING_BOOST' then 'TRACKING'
               when upper(coalesce(ledger_row.feature, '')) = 'PLATFORM_EMAIL' then 'EMAIL'
               else 'OTHER' end) as feature_group
      from public.credit_ledger ledger_row
      where ledger_row.organization_id = current_organization_id
        and ledger_row.ledger_kind = 'AI'
    ), usage as materialized (
      -- Net spend: a reversal refunds the consumption it reverses.
      select * from ledger
      where transaction_type in ('CONSUMPTION', 'REVERSAL') and feature_group not in ('EMAIL')
    ), period_usage as materialized (
      select * from usage where local_date >= range_start
    ), daily as (
      select day_row.day::date as usage_date,
        coalesce(sum(-period_row.amount) filter (where period_row.feature_group = 'TRANSCRIPTION'), 0) as transcription,
        coalesce(sum(-period_row.amount) filter (where period_row.feature_group = 'CALL_SUMMARY'), 0) as summary,
        coalesce(sum(-period_row.amount) filter (where period_row.feature_group = 'FIELD_EXTRACTION'), 0) as extraction,
        coalesce(sum(-period_row.amount) filter (where period_row.feature_group not in ('TRANSCRIPTION', 'CALL_SUMMARY', 'FIELD_EXTRACTION')), 0) as other
      from generate_series(range_start, today, interval '1 day') as day_row(day)
      left join period_usage period_row on period_row.local_date = day_row.day::date
      group by day_row.day
    ), by_user as (
      select period_row.user_id,
        coalesce(sum(-period_row.amount) filter (where period_row.feature_group = 'TRANSCRIPTION'), 0) as transcription,
        coalesce(sum(-period_row.amount) filter (where period_row.feature_group = 'CALL_SUMMARY'), 0) as summary,
        coalesce(sum(-period_row.amount) filter (where period_row.feature_group = 'FIELD_EXTRACTION'), 0) as extraction,
        coalesce(sum(-period_row.amount), 0) as credits_used,
        max(period_row.created_at) as last_used_at
      from period_usage period_row
      where period_row.user_id is not null
      group by period_row.user_id
      having sum(-period_row.amount) > 0
    )
    select jsonb_build_object(
      'period_days', target_days,
      'kpis', jsonb_build_object(
        'credits_allocated', coalesce((select sum(amount) from ledger
          where transaction_type in ('ALLOCATION', 'ADJUSTMENT') and amount > 0), 0),
        'credits_used', coalesce((select sum(-amount) from period_usage), 0),
        'credits_remaining', coalesce((select sum(amount) from ledger), 0),
        'used_today', coalesce((select sum(-amount) from usage where local_date = today), 0),
        'used_this_month', coalesce((select sum(-amount) from usage
          where local_date >= date_trunc('month', today)::date), 0),
        'active_ai_users', (select count(*) from by_user),
        'unattributed_credits', coalesce((select sum(-amount) from period_usage where user_id is null), 0)
      ),
      'daily', coalesce((select jsonb_agg(jsonb_build_object(
        'date', daily.usage_date, 'transcription', daily.transcription, 'summary', daily.summary,
        'extraction', daily.extraction, 'other', daily.other) order by daily.usage_date)
        from daily), '[]'::jsonb),
      'by_feature', coalesce((select jsonb_agg(jsonb_build_object('name', grouped.feature_group,
          'value', grouped.credits) order by grouped.credits desc)
        from (
          select feature_group, sum(-amount) as credits from period_usage
          group by feature_group having sum(-amount) > 0
        ) grouped), '[]'::jsonb),
      'by_user', coalesce((select jsonb_agg(jsonb_build_object(
          'user_id', user_row.user_id,
          'full_name', coalesce(profile_row.full_name, 'Former user'),
          'role_name', (
            select role_row.name from public.user_role_assignments assignment_row
            join public.roles role_row on role_row.id = assignment_row.role_id
            where assignment_row.user_id = user_row.user_id and assignment_row.active
            order by role_row.authority_level desc limit 1
          ),
          'branch_name', (
            select branch_row.name from public.user_branch_access access_row
            join public.branches branch_row on branch_row.id = access_row.branch_id
            where access_row.user_id = user_row.user_id and access_row.active
            order by branch_row.name limit 1
          ),
          'transcription', user_row.transcription,
          'summary', user_row.summary,
          'extraction', user_row.extraction,
          'credits_used', user_row.credits_used,
          'last_used_at', user_row.last_used_at
        ) order by user_row.credits_used desc, user_row.user_id)
        from (select * from by_user order by credits_used desc limit 25) user_row
        left join public.profiles profile_row on profile_row.id = user_row.user_id
      ), '[]'::jsonb),
      'tracking', jsonb_build_object(
        'boost_sessions', (select count(*) from period_usage where feature_group = 'TRACKING'
          and transaction_type = 'CONSUMPTION'),
        'credits_used', coalesce((select sum(-amount) from period_usage where feature_group = 'TRACKING'), 0)
      ),
      'features', (
        select jsonb_agg(jsonb_build_object(
          'feature_key', feature_row.key,
          'enabled', coalesce(setting_row.enabled, true),
          'updated_at', setting_row.updated_at,
          'credits_used', coalesce((select sum(-amount) from period_usage
            where feature_group = feature_row.key), 0)
        ) order by feature_row.position)
        from unnest(array['TRANSCRIPTION', 'CALL_SUMMARY', 'FIELD_EXTRACTION', 'BUSINESS_SUMMARY',
          'AI_IMAGE', 'VEHICLE_COMPARISON', 'REVIEW_REPHRASE']) with ordinality as feature_row(key, position)
        left join public.organization_ai_feature_settings setting_row
          on setting_row.organization_id = current_organization_id
         and setting_row.feature_key = feature_row.key
      ),
      'can_manage_features', app_private.has_permission(current_organization_id, 'role.manage')
    )
  );
end;
$$;
revoke all on function public.get_tenant_ai_usage(integer) from public, anon;
grant execute on function public.get_tenant_ai_usage(integer) to authenticated;

-- ---------------------------------------------------------------------------------------
-- Modules & Access
-- ---------------------------------------------------------------------------------------

-- The permissions one access level of a module stands for.
create or replace function app_private.module_access_permission_ids(
  target_module_key text,
  target_level text
)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(permission_row.id order by permission_row.permission_key), '{}')
  from public.permissions permission_row
  where permission_row.module = target_module_key
    and (
      target_level = 'MANAGE'
      or (target_level = 'VIEW'
          and (permission_row.permission_key like '%.view' or permission_row.permission_key = 'inventory.stock_check'))
    );
$$;
revoke all on function app_private.module_access_permission_ids(text, text) from public, anon, authenticated;

create or replace function public.get_tenant_module_access()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.assert_tenant_configuration_admin();
  actor_authority integer;
  actor_permission_ids uuid[];
begin
  select max(role_row.authority_level) into actor_authority
  from public.user_role_assignments assignment_row
  join public.roles role_row on role_row.id = assignment_row.role_id
  where assignment_row.user_id = auth.uid() and assignment_row.active;
  select coalesce(array_agg(distinct role_permission_row.permission_id), '{}') into actor_permission_ids
  from public.user_role_assignments assignment_row
  join public.role_permissions role_permission_row on role_permission_row.role_id = assignment_row.role_id
  where assignment_row.user_id = auth.uid() and assignment_row.active;

  return jsonb_build_object(
    'modules', coalesce((
      select jsonb_agg(jsonb_build_object(
        'module_key', module_row.module_key,
        'name', module_row.name,
        'status', case
          when entitlement_row.id is null then 'NOT_CONFIGURED'
          when not entitlement_row.enabled then 'DISABLED'
          when entitlement_row.valid_until is not null and entitlement_row.valid_until <= now() then 'EXPIRED'
          when entitlement_row.tenant_disabled then 'TURNED_OFF'
          else 'ENABLED'
        end,
        'platform_enabled', coalesce(entitlement_row.enabled, false)
          and (entitlement_row.valid_until is null or entitlement_row.valid_until > now()),
        'valid_until', entitlement_row.valid_until,
        'users_with_access', (
          select count(distinct assignment_row.user_id)
          from public.user_role_assignments assignment_row
          join public.profiles profile_row on profile_row.id = assignment_row.user_id and profile_row.active
          join public.role_permissions role_permission_row on role_permission_row.role_id = assignment_row.role_id
          join public.permissions permission_row on permission_row.id = role_permission_row.permission_id
          where assignment_row.organization_id = current_organization_id
            and assignment_row.active
            and permission_row.module = module_row.module_key
        ),
        'branches', (
          select count(*) from public.branches branch_row
          where branch_row.organization_id = current_organization_id
            and branch_row.active and branch_row.deleted_at is null
        ),
        'usage_last_30_days', coalesce((
          select sum(usage_row.quantity) from public.module_usage usage_row
          where usage_row.organization_id = current_organization_id
            and usage_row.module_id = module_row.id
            and usage_row.usage_date >= current_date - 29
        ), 0),
        'roles', coalesce((
          select jsonb_agg(jsonb_build_object(
            'role_id', role_row.id,
            'level', case
              when not exists (
                select 1 from public.role_permissions role_permission_row
                join public.permissions permission_row on permission_row.id = role_permission_row.permission_id
                where role_permission_row.role_id = role_row.id and permission_row.module = module_row.module_key
              ) then 'NONE'
              when app_private.module_access_permission_ids(module_row.module_key, 'MANAGE') <@ array(
                select role_permission_row.permission_id from public.role_permissions role_permission_row
                where role_permission_row.role_id = role_row.id
              ) then 'MANAGE'
              when app_private.module_access_permission_ids(module_row.module_key, 'VIEW') <@ array(
                select role_permission_row.permission_id from public.role_permissions role_permission_row
                where role_permission_row.role_id = role_row.id
              ) then 'VIEW'
              else 'PARTIAL'
            end
          ) order by role_row.authority_level desc, role_row.name)
          from public.roles role_row
          where role_row.organization_id = current_organization_id
            and role_row.archived_at is null
            and role_row.role_key not in ('super_admin')
        ), '[]'::jsonb)
      ) order by module_row.name)
      from public.modules module_row
      left join public.organization_module_entitlements entitlement_row
        on entitlement_row.organization_id = current_organization_id
       and entitlement_row.module_id = module_row.id
      where module_row.active
        and module_row.module_key not in ('ai', 'integrations')
    ), '[]'::jsonb),
    'roles', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', role_row.id,
        'name', role_row.name,
        'role_key', role_row.role_key,
        'system_role', role_row.system_role,
        'authority_level', role_row.authority_level,
        'can_edit', role_row.authority_level < coalesce(actor_authority, 0)
          and not role_row.system_role
          and role_row.role_key not in ('business_owner', 'client_admin', 'super_admin')
      ) order by role_row.authority_level desc, role_row.name)
      from public.roles role_row
      where role_row.organization_id = current_organization_id
        and role_row.archived_at is null
        and role_row.role_key <> 'super_admin'
    ), '[]'::jsonb),
    'grantable_permission_ids', to_jsonb(actor_permission_ids)
  );
end;
$$;
revoke all on function public.get_tenant_module_access() from public, anon;
grant execute on function public.get_tenant_module_access() to authenticated;

create or replace function public.set_role_module_access(
  target_role_id uuid,
  target_module_key text,
  target_level text,
  target_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.assert_tenant_configuration_admin();
  normalized_level text := upper(btrim(coalesce(target_level, '')));
  normalized_reason text := btrim(coalesce(target_reason, ''));
  role_row public.roles%rowtype;
  actor_authority integer;
  module_ids uuid[];
  wanted_ids uuid[];
  current_ids uuid[];
  changed_ids uuid[];
begin
  if normalized_level not in ('NONE', 'VIEW', 'MANAGE')
    or char_length(normalized_reason) not between 5 and 500
    or not exists (
      select 1 from public.modules module_row
      where module_row.module_key = target_module_key and module_row.active
        and module_row.module_key not in ('ai', 'integrations')
    )
  then
    raise exception using errcode = '22023', message = 'INVALID_MODULE_ACCESS';
  end if;
  select * into role_row from public.roles
  where id = target_role_id and organization_id = current_organization_id
  for update;
  if not found or role_row.archived_at is not null then
    raise exception using errcode = 'P0002', message = 'ROLE_NOT_FOUND';
  end if;
  if role_row.system_role then
    raise exception using errcode = '42501', message = 'SYSTEM_ROLE_PERMISSIONS_IMMUTABLE';
  end if;
  select max(actor_role.authority_level) into actor_authority
  from public.user_role_assignments assignment_row
  join public.roles actor_role on actor_role.id = assignment_row.role_id
  where assignment_row.user_id = auth.uid() and assignment_row.active;
  if role_row.authority_level >= coalesce(actor_authority, 0)
    or role_row.role_key in ('business_owner', 'client_admin', 'super_admin') then
    raise exception using errcode = '42501', message = 'ROLE_PERMISSION_AUTHORITY_CEILING_EXCEEDED';
  end if;

  module_ids := app_private.module_access_permission_ids(target_module_key, 'MANAGE');
  wanted_ids := case normalized_level
    when 'NONE' then '{}'::uuid[]
    else app_private.module_access_permission_ids(target_module_key, normalized_level)
  end;
  select coalesce(array_agg(role_permission_row.permission_id), '{}') into current_ids
  from public.role_permissions role_permission_row
  where role_permission_row.role_id = role_row.id
    and role_permission_row.permission_id = any(module_ids);
  -- Everything that would be added or removed.
  select coalesce(array_agg(changed.id), '{}') into changed_ids
  from (
    select added.id from (select unnest(wanted_ids) as id except select unnest(current_ids)) added
    union
    select removed.id from (select unnest(current_ids) as id except select unnest(wanted_ids)) removed
  ) changed;
  if exists (
    select 1 from unnest(changed_ids) changed(id)
    where not exists (
      select 1 from public.user_role_assignments assignment_row
      join public.role_permissions role_permission_row on role_permission_row.role_id = assignment_row.role_id
      where assignment_row.user_id = auth.uid() and assignment_row.active
        and role_permission_row.permission_id = changed.id
    )
  ) then
    raise exception using errcode = '42501', message = 'PERMISSION_DELEGATION_CEILING_EXCEEDED';
  end if;

  delete from public.role_permissions
  where role_id = role_row.id
    and permission_id = any(module_ids)
    and not (permission_id = any(wanted_ids));
  insert into public.role_permissions (role_id, permission_id)
  select role_row.id, wanted.id from unnest(wanted_ids) wanted(id)
  on conflict do nothing;
  update public.roles set updated_at = now() where id = role_row.id;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'role.module_access_changed', 'role', role_row.id::text,
    jsonb_build_object(
      'module', target_module_key, 'level', normalized_level, 'reason', normalized_reason,
      'role_key', role_row.role_key,
      'before', (select coalesce(jsonb_agg(permission_key order by permission_key), '[]')
        from public.permissions where id = any(current_ids)),
      'after', (select coalesce(jsonb_agg(permission_key order by permission_key), '[]')
        from public.permissions where id = any(wanted_ids))
    )
  );
  return jsonb_build_object('role_id', role_row.id, 'module_key', target_module_key,
    'level', normalized_level, 'changed', cardinality(changed_ids));
end;
$$;
revoke all on function public.set_role_module_access(uuid, text, text, text) from public, anon;
grant execute on function public.set_role_module_access(uuid, text, text, text) to authenticated;

create or replace function public.set_tenant_module_enabled(
  target_module_key text,
  target_enabled boolean,
  target_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.assert_tenant_configuration_admin();
  normalized_reason text := btrim(coalesce(target_reason, ''));
  entitlement_row public.organization_module_entitlements%rowtype;
begin
  if target_enabled is null or char_length(normalized_reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'INVALID_MODULE_SWITCH';
  end if;
  select entitlement.* into entitlement_row
  from public.organization_module_entitlements entitlement
  join public.modules module_row on module_row.id = entitlement.module_id
  where entitlement.organization_id = current_organization_id
    and module_row.module_key = target_module_key
  for update of entitlement;
  -- The tenant switch only narrows what the platform entitlement allows.
  if not found or not entitlement_row.enabled
    or (entitlement_row.valid_until is not null and entitlement_row.valid_until <= now()) then
    raise exception using errcode = '42501', message = 'MODULE_NOT_ENTITLED';
  end if;
  update public.organization_module_entitlements
  set tenant_disabled = not target_enabled,
      tenant_updated_by = auth.uid(),
      tenant_updated_at = now()
  where id = entitlement_row.id;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    current_organization_id, auth.uid(),
    case when target_enabled then 'module.tenant_enabled' else 'module.tenant_disabled' end,
    'module', target_module_key, jsonb_build_object('reason', normalized_reason)
  );
  return jsonb_build_object('module_key', target_module_key, 'enabled', target_enabled);
end;
$$;
revoke all on function public.set_tenant_module_enabled(text, boolean, text) from public, anon;
grant execute on function public.set_tenant_module_enabled(text, boolean, text) to authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_my_disabled_modules()'::regprocedure);
  anchor text := $a$      or not entitlement_row.enabled$a$;
begin
  if position('tenant_disabled' in definition) > 0 then
    return;
  end if;
  if position(anchor in definition) = 0 then
    raise exception 'get_my_disabled_modules anchor not found';
  end if;
  execute replace(definition, anchor, $r$      or not entitlement_row.enabled
      or entitlement_row.tenant_disabled$r$);
end;
$patch$;
