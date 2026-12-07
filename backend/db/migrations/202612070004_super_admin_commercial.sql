-- Super Admin, part 4: plans, per-dealership module entitlements, and Credits.
--
-- * subscription_plans carries its limits (users, branches, storage, monthly Credits,
--   integrations, reports, support level). save_platform_subscription_plan takes them in
--   target_details; assign_tenant_plan links a dealership to a plan and can copy the plan's
--   modules into its entitlements.
-- * set_tenant_module_entitlement turns one module on or off for one dealership, with an
--   optional end date and a reason; get_platform_entitlement_page lists dealership × module
--   with the plan default, 30-day usage and whether the row overrides the plan.
-- * grant_platform_credits replaces the allocation RPC: ALLOCATION or ADJUSTMENT (an
--   adjustment may be negative but never below zero), a reference, an optional expiry, and
--   the balance before and after. Expiring allocations are reversed by the worker through
--   expire_platform_credits, keeping the ledger append-only.
-- * get_platform_tenant_credit_detail backs the per-dealership Credits page.
--
-- One Credits wallet (AGENTS.md §20.1): everything here is ledger_kind 'AI'.

-- ------------------------------------------------------------------ plans

alter table public.subscription_plans
  add column if not exists description text
    check (description is null or char_length(description) <= 500),
  add column if not exists max_users integer check (max_users is null or max_users between 1 and 100000),
  add column if not exists max_branches integer check (max_branches is null or max_branches between 1 and 10000),
  add column if not exists storage_limit_gb integer check (storage_limit_gb is null or storage_limit_gb between 1 and 100000),
  add column if not exists monthly_credit_allowance bigint
    check (monthly_credit_allowance is null or monthly_credit_allowance between 0 and 100000000),
  add column if not exists integration_limit integer check (integration_limit is null or integration_limit between 0 and 1000),
  add column if not exists report_limit integer check (report_limit is null or report_limit between 0 and 100000),
  add column if not exists support_level text not null default 'STANDARD'
    check (support_level in ('STANDARD', 'PRIORITY', 'DEDICATED')),
  add column if not exists updated_at timestamptz not null default now();

-- The details a plan form sends, validated in one place. Unknown keys are refused.
create or replace function app_private.plan_details_valid(target_details jsonb)
 returns boolean
 language sql
 immutable
 set search_path to ''
as $function$
  select jsonb_typeof(target_details) = 'object'
    and not exists (
      select 1 from jsonb_object_keys(target_details) detail_key
      where detail_key not in ('description', 'max_users', 'max_branches', 'storage_limit_gb',
        'monthly_credit_allowance', 'integration_limit', 'report_limit', 'support_level')
    )
    and coalesce(target_details->>'support_level', 'STANDARD') in ('STANDARD', 'PRIORITY', 'DEDICATED')
    and not exists (
      select 1 from jsonb_each(target_details) detail_entry
      where detail_entry.key not in ('description', 'support_level')
        and jsonb_typeof(detail_entry.value) not in ('number', 'null')
    );
$function$;

drop function if exists public.save_platform_subscription_plan(uuid, text, boolean, uuid[], uuid);
create or replace function public.save_platform_subscription_plan(
  target_plan_id uuid,
  target_name text,
  target_active boolean,
  target_module_ids uuid[],
  target_request_id uuid,
  target_details jsonb default '{}'::jsonb
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  normalized_name text;
  normalized_module_ids uuid[];
  saved_plan public.subscription_plans%rowtype;
  replayed_resource_id uuid;
  details jsonb := coalesce(target_details, '{}'::jsonb);
begin
  if auth.uid() is null
    or not app_private.is_platform_admin()
    or not app_private.mfa_policy_satisfied(null)
  then
    raise exception using errcode = '42501', message = 'PLATFORM_SUBSCRIPTION_PLAN_MANAGE_REQUIRED';
  end if;
  normalized_name := left(btrim(coalesce(target_name, '')), 120);
  if char_length(normalized_name) < 2 or target_request_id is null
    or not app_private.plan_details_valid(details)
  then
    raise exception using errcode = '22023', message = 'INVALID_PLATFORM_SUBSCRIPTION_PLAN';
  end if;
  select coalesce(array_agg(distinct module_id), '{}'::uuid[]) into normalized_module_ids
  from unnest(coalesce(target_module_ids, '{}'::uuid[])) module_id;
  if cardinality(normalized_module_ids) > 100 or (select count(*) from public.modules
      where id = any(normalized_module_ids)) <> cardinality(normalized_module_ids) then
    raise exception using errcode = '22023', message = 'INVALID_PLATFORM_PLAN_MODULES';
  end if;
  select audit_row.resource_id::uuid into replayed_resource_id
  from public.audit_logs audit_row
  where audit_row.organization_id is null
    and audit_row.actor_id = auth.uid()
    and audit_row.request_id = target_request_id
    and audit_row.action = 'platform_subscription_plan.saved'
  limit 1;
  if found then
    select * into saved_plan from public.subscription_plans where id = replayed_resource_id;
    return jsonb_build_object('id', saved_plan.id, 'name', saved_plan.name, 'active', saved_plan.active, 'replayed', true);
  end if;

  if target_plan_id is null then
    insert into public.subscription_plans (name, active)
    values (normalized_name, target_active)
    returning * into saved_plan;
  else
    update public.subscription_plans
    set name = normalized_name, active = target_active
    where id = target_plan_id
    returning * into saved_plan;
    if not found then
      raise exception using errcode = 'P0002', message = 'PLATFORM_SUBSCRIPTION_PLAN_NOT_FOUND';
    end if;
  end if;

  update public.subscription_plans set
    description = nullif(btrim(coalesce(details->>'description', '')), ''),
    max_users = (details->>'max_users')::integer,
    max_branches = (details->>'max_branches')::integer,
    storage_limit_gb = (details->>'storage_limit_gb')::integer,
    monthly_credit_allowance = (details->>'monthly_credit_allowance')::bigint,
    integration_limit = (details->>'integration_limit')::integer,
    report_limit = (details->>'report_limit')::integer,
    support_level = coalesce(details->>'support_level', 'STANDARD'),
    updated_at = now()
  where id = saved_plan.id
  returning * into saved_plan;

  delete from public.plan_modules where plan_id = saved_plan.id;
  insert into public.plan_modules (plan_id, module_id, limits)
  select saved_plan.id, module_id, '{}'::jsonb
  from unnest(normalized_module_ids) module_id;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    null, auth.uid(), 'platform_subscription_plan.saved', 'subscription_plan', saved_plan.id::text,
    target_request_id, jsonb_build_object(
      'name', saved_plan.name, 'active', saved_plan.active,
      'module_count', cardinality(normalized_module_ids),
      'details', details,
      'safe_message', 'Platform subscription plan saved'
    )
  );
  return jsonb_build_object('id', saved_plan.id, 'name', saved_plan.name, 'active', saved_plan.active, 'replayed', false);
end;
$function$;
revoke all on function public.save_platform_subscription_plan(uuid, text, boolean, uuid[], uuid, jsonb) from public, anon;
grant execute on function public.save_platform_subscription_plan(uuid, text, boolean, uuid[], uuid, jsonb) to authenticated;

create or replace function public.get_platform_subscription_plan_workspace()
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
begin
  if auth.uid() is null
    or not app_private.is_platform_admin()
    or not app_private.mfa_policy_satisfied(null)
  then
    raise exception using errcode = '42501', message = 'PLATFORM_SUBSCRIPTION_PLAN_ACCESS_REQUIRED';
  end if;

  return jsonb_build_object(
    'kpis', jsonb_build_object(
      'total_plans', (select count(*) from public.subscription_plans),
      'active_plans', (select count(*) from public.subscription_plans where active),
      'module_assignments', (select count(*) from public.plan_modules),
      'active_modules', (select count(*) from public.modules where active),
      'tenants_without_plan', (select count(*) from public.organizations
        where plan_id is null and deleted_at is null)
    ),
    'available_modules', coalesce((select jsonb_agg(jsonb_build_object(
      'id', module_row.id, 'module_key', module_row.module_key, 'name', module_row.name,
      'active', module_row.active
    ) order by module_row.active desc, module_row.name, module_row.id) from public.modules module_row), '[]'::jsonb),
    'plans', coalesce((select jsonb_agg(jsonb_build_object(
      'id', plan_row.id, 'name', plan_row.name, 'active', plan_row.active,
      'created_at', plan_row.created_at,
      'description', plan_row.description,
      'max_users', plan_row.max_users,
      'max_branches', plan_row.max_branches,
      'storage_limit_gb', plan_row.storage_limit_gb,
      'monthly_credit_allowance', plan_row.monthly_credit_allowance,
      'integration_limit', plan_row.integration_limit,
      'report_limit', plan_row.report_limit,
      'support_level', plan_row.support_level,
      'tenant_count', (select count(*) from public.organizations organization_row
        where organization_row.plan_id = plan_row.id and organization_row.deleted_at is null),
      'modules', coalesce((select jsonb_agg(jsonb_build_object(
        'id', module_row.id, 'module_key', module_row.module_key, 'name', module_row.name,
        'active', module_row.active, 'limits', plan_module_row.limits
      ) order by module_row.name, module_row.id)
        from public.plan_modules plan_module_row
        join public.modules module_row on module_row.id = plan_module_row.module_id
        where plan_module_row.plan_id = plan_row.id), '[]'::jsonb)
    ) order by plan_row.active desc, plan_row.name, plan_row.id) from public.subscription_plans plan_row), '[]'::jsonb)
  );
end;
$function$;

create or replace function public.assign_tenant_plan(
  target_organization_id uuid,
  target_plan_id uuid,
  target_apply_modules boolean,
  target_reason text,
  target_request_id uuid
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  organization_row public.organizations%rowtype;
  plan_row public.subscription_plans%rowtype;
  normalized_reason text := btrim(coalesce(target_reason, ''));
  changed_modules integer := 0;
begin
  perform app_private.require_platform_admin();
  if char_length(normalized_reason) not between 5 and 1000 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  select * into organization_row from public.organizations
  where id = target_organization_id and deleted_at is null
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'ORGANIZATION_NOT_FOUND';
  end if;
  select * into plan_row from public.subscription_plans where id = target_plan_id and active;
  if not found then
    raise exception using errcode = 'P0002', message = 'PLAN_NOT_FOUND';
  end if;

  update public.organizations set plan_id = plan_row.id, updated_at = now()
  where id = organization_row.id;

  if coalesce(target_apply_modules, false) then
    -- Plan modules on; modules outside the plan off. Rows are kept, never deleted.
    with desired as (
      select module_row.id as module_id,
        exists (select 1 from public.plan_modules plan_module_row
          where plan_module_row.plan_id = plan_row.id
            and plan_module_row.module_id = module_row.id) as enabled
      from public.modules module_row
    ), written as (
      insert into public.organization_module_entitlements (organization_id, module_id, enabled, limits)
      select organization_row.id, desired.module_id, desired.enabled, '{}'::jsonb
      from desired
      on conflict (organization_id, module_id) do update
        set enabled = excluded.enabled
        where public.organization_module_entitlements.enabled is distinct from excluded.enabled
      returning 1
    )
    select count(*) into changed_modules from written;
  end if;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    organization_row.id, auth.uid(), 'tenant.plan_assigned', 'organization', organization_row.id::text,
    target_request_id, jsonb_build_object(
      'previous_plan_id', organization_row.plan_id, 'plan_id', plan_row.id, 'plan', plan_row.name,
      'applied_modules', coalesce(target_apply_modules, false), 'modules_changed', changed_modules,
      'reason', normalized_reason, 'platform', true)
  );
  return jsonb_build_object(
    'organization_id', organization_row.id, 'plan_id', plan_row.id, 'plan', plan_row.name,
    'modules_changed', changed_modules
  );
end;
$function$;
revoke all on function public.assign_tenant_plan(uuid, uuid, boolean, text, uuid) from public, anon;
grant execute on function public.assign_tenant_plan(uuid, uuid, boolean, text, uuid) to authenticated;

-- ------------------------------------------------------------------ entitlements

create unique index if not exists organization_module_entitlements_org_module_key
  on public.organization_module_entitlements (organization_id, module_id);
alter table public.organization_module_entitlements
  add column if not exists updated_by uuid references public.profiles (id),
  add column if not exists updated_at timestamptz not null default now(),
  add column if not exists override_reason text
    check (override_reason is null or char_length(override_reason) <= 1000);

create or replace function public.set_tenant_module_entitlement(
  target_organization_id uuid,
  target_module_id uuid,
  target_enabled boolean,
  target_valid_until timestamptz,
  target_reason text,
  target_request_id uuid
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  normalized_reason text := btrim(coalesce(target_reason, ''));
  module_row public.modules%rowtype;
  previous public.organization_module_entitlements%rowtype;
begin
  perform app_private.require_platform_admin();
  if char_length(normalized_reason) not between 5 and 1000 or target_enabled is null
    or (target_valid_until is not null and target_valid_until <= now())
  then
    raise exception using errcode = '22023', message = 'INVALID_ENTITLEMENT';
  end if;
  if not exists (select 1 from public.organizations where id = target_organization_id and deleted_at is null) then
    raise exception using errcode = 'P0002', message = 'ORGANIZATION_NOT_FOUND';
  end if;
  select * into module_row from public.modules where id = target_module_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'MODULE_NOT_FOUND';
  end if;
  select * into previous from public.organization_module_entitlements
  where organization_id = target_organization_id and module_id = target_module_id
  for update;

  insert into public.organization_module_entitlements (
    organization_id, module_id, enabled, limits, valid_until, updated_by, updated_at, override_reason
  ) values (
    target_organization_id, target_module_id, target_enabled, coalesce(previous.limits, '{}'::jsonb),
    case when target_enabled then target_valid_until end, auth.uid(), now(), normalized_reason
  )
  on conflict (organization_id, module_id) do update set
    enabled = excluded.enabled,
    valid_until = excluded.valid_until,
    updated_by = excluded.updated_by,
    updated_at = excluded.updated_at,
    override_reason = excluded.override_reason;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    target_organization_id, auth.uid(),
    case when target_enabled then 'tenant.module_enabled' else 'tenant.module_disabled' end,
    'module', module_row.module_key, target_request_id, jsonb_build_object(
      'module', module_row.module_key, 'previous_enabled', previous.enabled,
      'enabled', target_enabled, 'valid_until', target_valid_until,
      'reason', normalized_reason, 'platform', true)
  );
  return jsonb_build_object('organization_id', target_organization_id,
    'module_key', module_row.module_key, 'enabled', target_enabled);
end;
$function$;
revoke all on function public.set_tenant_module_entitlement(uuid, uuid, boolean, timestamptz, text, uuid) from public, anon;
grant execute on function public.set_tenant_module_entitlement(uuid, uuid, boolean, timestamptz, text, uuid) to authenticated;

create or replace function public.get_platform_entitlement_page(
  target_search text default null,
  target_module_id uuid default null,
  target_plan_id uuid default null,
  target_overrides_only boolean default false,
  target_page integer default 1,
  target_page_size integer default 25
)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
  page_number integer := greatest(coalesce(target_page, 1), 1);
  search_text text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  perform app_private.require_platform_admin();
  with usage_30 as materialized (
    select usage_row.organization_id, usage_row.module_id, sum(usage_row.quantity)::bigint as quantity
    from public.module_usage usage_row
    where usage_row.usage_date >= current_date - 29
    group by 1, 2
  ), grid as materialized (
    select
      organization_row.id as organization_id,
      organization_row.name as organization_name,
      organization_row.status,
      plan_row.id as plan_id,
      plan_row.name as plan_name,
      module_row.id as module_id,
      module_row.module_key,
      module_row.name as module_name,
      module_row.active as catalog_active,
      coalesce(entitlement_row.enabled, false) as enabled,
      entitlement_row.valid_until,
      entitlement_row.updated_at,
      entitlement_row.override_reason,
      updater.full_name as updated_by,
      (plan_row.id is not null and exists (
        select 1 from public.plan_modules plan_module_row
        where plan_module_row.plan_id = plan_row.id and plan_module_row.module_id = module_row.id
      )) as in_plan,
      coalesce(usage_30.quantity, 0) as usage_30_days
    from public.organizations organization_row
    cross join public.modules module_row
    left join public.subscription_plans plan_row on plan_row.id = organization_row.plan_id
    left join public.organization_module_entitlements entitlement_row
      on entitlement_row.organization_id = organization_row.id
     and entitlement_row.module_id = module_row.id
    left join public.profiles updater on updater.id = entitlement_row.updated_by
    left join usage_30 on usage_30.organization_id = organization_row.id
      and usage_30.module_id = module_row.id
    where organization_row.deleted_at is null
      and (search_text is null or organization_row.name ilike '%' || search_text || '%')
      and (target_module_id is null or module_row.id = target_module_id)
      and (target_plan_id is null or organization_row.plan_id = target_plan_id)
  ), filtered as materialized (
    select grid.*, (grid.plan_id is not null and grid.enabled <> grid.in_plan) as overridden
    from grid
    where not coalesce(target_overrides_only, false)
       or (grid.plan_id is not null and grid.enabled <> grid.in_plan)
  ), page_rows as (
    select * from filtered
    order by organization_name, organization_id, module_name, module_id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'kpis', jsonb_build_object(
      'enabled', (select count(*) from filtered where enabled),
      'overrides', (select count(*) from filtered where overridden),
      'expiring_30_days', (select count(*) from filtered where enabled and valid_until is not null
        and valid_until <= now() + interval '30 days'),
      'without_plan', (select count(distinct organization_id) from filtered where plan_id is null)
    ),
    'rows', coalesce((select jsonb_agg(jsonb_build_object(
      'organization_id', organization_id, 'organization_name', organization_name, 'status', status,
      'plan_id', plan_id, 'plan_name', plan_name,
      'module_id', module_id, 'module_key', module_key, 'module_name', module_name,
      'catalog_active', catalog_active, 'enabled', enabled, 'in_plan', in_plan,
      'overridden', overridden, 'valid_until', valid_until, 'usage_30_days', usage_30_days,
      'updated_at', updated_at, 'updated_by', updated_by, 'override_reason', override_reason
    ) order by organization_name, organization_id, module_name, module_id) from page_rows), '[]'::jsonb)
  ) into result;
  return result;
end;
$function$;
revoke all on function public.get_platform_entitlement_page(text, uuid, uuid, boolean, integer, integer) from public, anon;
grant execute on function public.get_platform_entitlement_page(text, uuid, uuid, boolean, integer, integer) to authenticated;

-- Module keys the signed-in user's dealership has switched off (or that expired). The
-- sidebar hides pages that belong to them and the page route shows "not enabled". An
-- empty list for platform users and for dealerships with no entitlement rows at all.
create or replace function public.get_my_disabled_modules()
 returns text[]
 language sql
 stable security definer
 set search_path to ''
as $function$
  select coalesce(array_agg(module_row.module_key order by module_row.module_key), '{}'::text[])
  from public.profiles profile_row
  join public.modules module_row on true
  left join public.organization_module_entitlements entitlement_row
    on entitlement_row.organization_id = profile_row.organization_id
   and entitlement_row.module_id = module_row.id
  where profile_row.id = auth.uid()
    and profile_row.organization_id is not null
    and exists (
      select 1 from public.organization_module_entitlements any_row
      where any_row.organization_id = profile_row.organization_id
    )
    and (
      not module_row.active
      or entitlement_row.id is null
      or not entitlement_row.enabled
      or (entitlement_row.valid_until is not null and entitlement_row.valid_until <= now())
    );
$function$;
revoke all on function public.get_my_disabled_modules() from public, anon;
grant execute on function public.get_my_disabled_modules() to authenticated;

-- ------------------------------------------------------------------ credits

create table if not exists public.credit_allocation_expiries (
  ledger_id uuid primary key references public.credit_ledger (id),
  organization_id uuid not null references public.organizations (id),
  amount bigint not null check (amount > 0),
  expires_at timestamptz not null,
  processed_at timestamptz,
  reversed_amount bigint check (reversed_amount is null or reversed_amount >= 0)
);
create index if not exists credit_allocation_expiries_due
  on public.credit_allocation_expiries (expires_at) where processed_at is null;
alter table public.credit_allocation_expiries enable row level security;
alter table public.credit_allocation_expiries force row level security;

insert into public.platform_settings (key, value) values
  ('low_credit_threshold', to_jsonb(500))
on conflict (key) do nothing;

create or replace function public.grant_platform_credits(
  target_organization_id uuid,
  target_type text,
  target_amount bigint,
  target_reason text,
  target_reference text,
  target_expires_at timestamptz,
  target_request_id uuid
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  normalized_reason text := btrim(coalesce(target_reason, ''));
  normalized_reference text := nullif(btrim(coalesce(target_reference, '')), '');
  fingerprint jsonb;
  prior_fingerprint jsonb;
  prior_result jsonb;
  ledger_id uuid;
  balance_before bigint;
  result jsonb;
begin
  perform app_private.require_platform_admin();
  if target_organization_id is null
    or target_request_id is null
    or target_type not in ('ALLOCATION', 'ADJUSTMENT')
    or (target_type = 'ALLOCATION' and target_amount not between 1 and 10000000)
    or (target_type = 'ADJUSTMENT' and (target_amount = 0 or abs(target_amount) > 10000000))
    or char_length(normalized_reason) not between 5 and 500
    or char_length(coalesce(normalized_reference, '')) > 120
    or (target_expires_at is not null and (target_type <> 'ALLOCATION' or target_expires_at <= now()))
  then
    raise exception using errcode = '22023', message = 'INVALID_CREDIT_GRANT';
  end if;
  if not exists (
    select 1 from public.organizations organization_row
    where organization_row.id = target_organization_id
      and organization_row.deleted_at is null
      and organization_row.status in ('ACTIVE', 'SUPPORT_MAINTENANCE', 'SUSPENDED')
  ) then
    raise exception using errcode = 'P0002', message = 'AI_CREDIT_ORGANIZATION_NOT_ACTIVE';
  end if;

  fingerprint := jsonb_build_object('organization_id', target_organization_id, 'type', target_type,
    'amount', target_amount, 'reason', normalized_reason, 'reference', normalized_reference,
    'expires_at', target_expires_at);
  -- One wallet, one writer at a time: the balance check below must see every grant.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    target_organization_id::text || ':AI:wallet', 0));
  select audit_row.metadata -> 'fingerprint', audit_row.metadata -> 'result'
    into prior_fingerprint, prior_result
  from public.audit_logs audit_row
  where audit_row.organization_id = target_organization_id
    and audit_row.actor_id = auth.uid()
    and audit_row.action in ('platform.ai_credits.allocated', 'platform.credits.adjusted')
    and audit_row.request_id = target_request_id
  order by audit_row.id desc
  limit 1;
  if prior_result is not null then
    if prior_fingerprint is distinct from fingerprint then
      raise exception using errcode = '22023', message = 'REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT';
    end if;
    return prior_result || jsonb_build_object('replayed', true);
  end if;

  select coalesce(sum(ledger_row.amount), 0) into balance_before
  from public.credit_ledger ledger_row
  where ledger_row.organization_id = target_organization_id and ledger_row.ledger_kind = 'AI';
  if balance_before + target_amount < 0 then
    raise exception using errcode = '23514', message = 'CREDIT_BALANCE_WOULD_GO_NEGATIVE';
  end if;

  insert into public.credit_ledger (
    organization_id, ledger_kind, transaction_type, amount, feature, source,
    reference_id, reason, created_by
  ) values (
    target_organization_id, 'AI', target_type::public.credit_transaction_type, target_amount,
    case when target_type = 'ALLOCATION' then 'ai_credit_allocation' else 'credit_adjustment' end,
    'PLATFORM_SUPER_ADMIN',
    coalesce(normalized_reference || ':', '') || lower(target_type) || ':' || target_request_id::text,
    normalized_reason, auth.uid()
  ) returning id into ledger_id;

  if target_expires_at is not null then
    insert into public.credit_allocation_expiries (ledger_id, organization_id, amount, expires_at)
    values (ledger_id, target_organization_id, target_amount, target_expires_at);
  end if;

  result := jsonb_build_object(
    'ledger_id', ledger_id,
    'organization_id', target_organization_id,
    'type', target_type,
    'amount', target_amount,
    'balance_before', balance_before,
    'balance', balance_before + target_amount,
    'expires_at', target_expires_at,
    'replayed', false
  );
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    target_organization_id, auth.uid(),
    case when target_type = 'ALLOCATION' then 'platform.ai_credits.allocated' else 'platform.credits.adjusted' end,
    'credit_ledger', ledger_id::text, target_request_id,
    jsonb_build_object('fingerprint', fingerprint, 'result', result, 'platform', true)
  );
  return result;
end;
$function$;
revoke all on function public.grant_platform_credits(uuid, text, bigint, text, text, timestamptz, uuid) from public, anon;
grant execute on function public.grant_platform_credits(uuid, text, bigint, text, text, timestamptz, uuid) to authenticated;

-- The old entry point now goes through the new one, so idempotency and the wallet lock
-- are the same whichever is called.
create or replace function public.grant_platform_ai_credits(
  target_organization_id uuid, target_amount bigint, target_reason text, target_request_id uuid)
 returns jsonb
 language sql
 security definer
 set search_path to ''
as $function$
  select public.grant_platform_credits(target_organization_id, 'ALLOCATION', target_amount,
    target_reason, null, null, target_request_id);
$function$;

-- Expired allocations are reversed: the unspent part, never more than the balance. The
-- worker calls this every few minutes; it is idempotent per allocation.
create or replace function public.expire_platform_credits()
 returns integer
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  due record;
  balance bigint;
  reversal bigint;
  processed integer := 0;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  for due in
    select * from public.credit_allocation_expiries
    where processed_at is null and expires_at <= now()
    order by expires_at
    limit 200
    for update skip locked
  loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      due.organization_id::text || ':AI:wallet', 0));
    select coalesce(sum(amount), 0) into balance
    from public.credit_ledger where organization_id = due.organization_id and ledger_kind = 'AI';
    reversal := least(due.amount, greatest(balance, 0));
    if reversal > 0 then
      insert into public.credit_ledger (
        organization_id, ledger_kind, transaction_type, amount, feature, source, reference_id, reason
      ) values (
        due.organization_id, 'AI', 'REVERSAL', -reversal, 'credit_expiry', 'PLATFORM_EXPIRY',
        'credit-expiry:' || due.ledger_id::text, 'Allocated Credits expired unused'
      )
      on conflict (organization_id, ledger_kind, reference_id) do nothing;
    end if;
    update public.credit_allocation_expiries
    set processed_at = now(), reversed_amount = reversal
    where ledger_id = due.ledger_id;
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
    values (due.organization_id, null, 'platform.credits.expired', 'credit_ledger', due.ledger_id::text,
      jsonb_build_object('allocated', due.amount, 'reversed', reversal, 'platform', true));
    processed := processed + 1;
  end loop;
  return processed;
end;
$function$;
revoke all on function public.expire_platform_credits() from public, anon, authenticated;
grant execute on function public.expire_platform_credits() to service_role;

-- Ledger rows now carry the balance right after each one, and the user behind usage.
create or replace function public.get_platform_ai_credit_ledger(
  target_organization_id uuid,
  target_before_at timestamp with time zone default null,
  target_before_id uuid default null,
  target_page_size integer default 25
)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare result jsonb;
begin
  if auth.uid() is null
    or not app_private.is_platform_admin()
    or not app_private.mfa_policy_satisfied(null)
  then
    raise exception using errcode = '42501', message = 'SUPER_ADMIN_MFA_REQUIRED';
  end if;
  if target_organization_id is null
    or target_page_size not in (25, 50, 100)
    or (target_before_at is null) <> (target_before_id is null)
  then
    raise exception using errcode = '22023', message = 'INVALID_AI_CREDIT_LEDGER_CURSOR';
  end if;
  if not exists (
    select 1 from public.organizations organization_row
    where organization_row.id = target_organization_id and organization_row.deleted_at is null
  ) then
    raise exception using errcode = 'P0002', message = 'AI_CREDIT_ORGANIZATION_NOT_FOUND';
  end if;
  with page_rows as materialized (
    select ledger_row.*, profile_row.full_name as created_by_name, user_row.full_name as user_name,
      (select coalesce(sum(later.amount), 0) from public.credit_ledger later
        where later.organization_id = ledger_row.organization_id and later.ledger_kind = 'AI'
          and (later.created_at, later.id) <= (ledger_row.created_at, ledger_row.id)) as balance_after
    from public.credit_ledger ledger_row
    left join public.profiles profile_row on profile_row.id = ledger_row.created_by
    left join public.profiles user_row on user_row.id = ledger_row.user_id
    where ledger_row.organization_id = target_organization_id
      and ledger_row.ledger_kind = 'AI'
      and (
        target_before_at is null
        or (ledger_row.created_at, ledger_row.id) < (target_before_at, target_before_id)
      )
    order by ledger_row.created_at desc, ledger_row.id desc
    limit target_page_size + 1
  ), rows as materialized (
    select * from page_rows
    order by created_at desc, id desc
    limit target_page_size
  )
  select jsonb_build_object(
    'balance', (select coalesce(sum(ledger_row.amount), 0) from public.credit_ledger ledger_row
      where ledger_row.organization_id = target_organization_id and ledger_row.ledger_kind = 'AI'),
    'has_more', (select count(*) > target_page_size from page_rows),
    'next_cursor', (select jsonb_build_object('created_at', row.created_at, 'id', row.id)
      from rows row order by row.created_at asc, row.id asc limit 1),
    'entries', coalesce((select jsonb_agg(jsonb_build_object(
      'id', row.id,
      'transaction_type', row.transaction_type,
      'amount', row.amount,
      'feature', row.feature,
      'source', row.source,
      'reason', row.reason,
      'reference_id', row.reference_id,
      'created_by_name', coalesce(row.created_by_name, 'System'),
      'user_name', row.user_name,
      'balance_after', row.balance_after,
      'expires_at', (select expires_at from public.credit_allocation_expiries where ledger_id = row.id),
      'created_at', row.created_at
    ) order by row.created_at desc, row.id desc) from rows row), '[]'::jsonb)
  ) into result;
  return result;
end;
$function$;

create or replace function public.get_platform_tenant_credit_detail(target_organization_id uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare organization_row public.organizations%rowtype;
declare threshold bigint := coalesce(
  (select (value #>> '{}')::bigint from public.platform_settings where key = 'low_credit_threshold'), 500);
begin
  perform app_private.require_platform_admin();
  select * into organization_row from public.organizations
  where id = target_organization_id and deleted_at is null;
  if not found then
    raise exception using errcode = 'P0002', message = 'ORGANIZATION_NOT_FOUND';
  end if;
  return (
    with ledger as materialized (
      select amount, transaction_type, feature, created_at
      from public.credit_ledger
      where organization_id = organization_row.id and ledger_kind = 'AI'
    )
    select jsonb_build_object(
      'organization', jsonb_build_object('id', organization_row.id, 'name', organization_row.name,
        'status', organization_row.status,
        'plan', (select jsonb_build_object('name', name, 'monthly_credit_allowance', monthly_credit_allowance)
          from public.subscription_plans where id = organization_row.plan_id)),
      'kpis', jsonb_build_object(
        'balance', coalesce((select sum(amount) from ledger), 0),
        'allocated', coalesce((select sum(amount) from ledger where transaction_type = 'ALLOCATION'), 0),
        'used', coalesce((select -sum(amount) from ledger where transaction_type = 'CONSUMPTION'), 0),
        'used_today', coalesce((select -sum(amount) from ledger
          where transaction_type = 'CONSUMPTION' and created_at >= date_trunc('day', now())), 0),
        'used_this_month', coalesce((select -sum(amount) from ledger
          where transaction_type = 'CONSUMPTION' and created_at >= date_trunc('month', now())), 0),
        'last_allocation_at', (select max(created_at) from ledger where transaction_type = 'ALLOCATION'),
        'expiring_30_days', coalesce((select sum(amount) from public.credit_allocation_expiries
          where organization_id = organization_row.id and processed_at is null
            and expires_at <= now() + interval '30 days'), 0),
        'low_threshold', threshold
      ),
      'daily', coalesce((select jsonb_agg(jsonb_build_object(
        'day', to_char(day_row, 'DD Mon'),
        'used', coalesce((select -sum(amount) from ledger where transaction_type = 'CONSUMPTION'
          and created_at >= day_row and created_at < day_row + interval '1 day'), 0),
        'added', coalesce((select sum(amount) from ledger where amount > 0
          and created_at >= day_row and created_at < day_row + interval '1 day'), 0)
      ) order by day_row) from generate_series(date_trunc('day', now()) - interval '29 days',
        date_trunc('day', now()), interval '1 day') day_row), '[]'::jsonb),
      'features', coalesce((select jsonb_agg(jsonb_build_object('name', feature_name, 'value', used)
        order by used desc) from (
          select coalesce(nullif(btrim(feature), ''), 'Not specified') as feature_name, -sum(amount) as used
          from ledger where transaction_type = 'CONSUMPTION' and created_at >= now() - interval '30 days'
          group by 1 order by used desc limit 8) feature_row), '[]'::jsonb)
    )
  );
end;
$function$;
revoke all on function public.get_platform_tenant_credit_detail(uuid) from public, anon;
grant execute on function public.get_platform_tenant_credit_detail(uuid) to authenticated;

-- Patched from the live definition: usage today, low-balance tenants, top tenants.
CREATE OR REPLACE FUNCTION public.get_platform_ai_usage_workspace(target_days integer DEFAULT 7, target_page integer DEFAULT 1, target_page_size integer DEFAULT 25, target_search text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  normalized_search text;
  range_start timestamptz;
  result jsonb;
begin
  if auth.uid() is null
    or not app_private.is_platform_admin()
    or not app_private.mfa_policy_satisfied(null)
  then
    raise exception using errcode = '42501', message = 'PLATFORM_AI_USAGE_ACCESS_REQUIRED';
  end if;
  if target_days not in (7, 14, 30)
    or target_page < 1 or target_page > 100000
    or target_page_size not in (25, 50, 100)
  then
    raise exception using errcode = '22023', message = 'INVALID_PLATFORM_AI_USAGE_QUERY';
  end if;
  normalized_search := nullif(left(btrim(coalesce(target_search, '')), 80), '');
  range_start := date_trunc('day', now()) - make_interval(days => target_days - 1);

  with period_ledger as materialized (
    select ledger_row.organization_id, ledger_row.feature, ledger_row.amount, ledger_row.created_at
    from public.credit_ledger ledger_row
    where ledger_row.ledger_kind = 'AI'
      and ledger_row.created_at >= range_start
  ), filtered_organizations as materialized (
    select organization_row.id, organization_row.name, organization_row.status
    from public.organizations organization_row
    where organization_row.deleted_at is null
      and (normalized_search is null or organization_row.name ilike '%' || normalized_search || '%')
  ), paged_organizations as materialized (
    select organization_row.*
    from filtered_organizations organization_row
    order by organization_row.name, organization_row.id
    limit target_page_size offset ((target_page - 1) * target_page_size)
  )
  select jsonb_build_object(
    'days', target_days,
    'total', (select count(*) from filtered_organizations),
    'kpis', jsonb_build_object(
      'used_period', coalesce((select sum(-least(amount, 0)) from period_ledger), 0),
      'remaining', coalesce((select sum(amount) from public.credit_ledger where ledger_kind = 'AI'), 0),
      'allocated', coalesce((select sum(greatest(amount, 0)) from public.credit_ledger where ledger_kind = 'AI'), 0),
      'average_daily_usage', coalesce((select round(sum(-least(amount, 0))::numeric / target_days, 2) from period_ledger), 0),
      'used_today', coalesce((select sum(-least(amount, 0)) from period_ledger where created_at >= date_trunc('day', now())), 0),
      'low_threshold', (select coalesce((value #>> '{}')::bigint, 500) from public.platform_settings where key = 'low_credit_threshold'),
      'low_balance_tenants', (select count(*) from public.organizations organization_row
        where organization_row.deleted_at is null and organization_row.status in ('ACTIVE', 'SUPPORT_MAINTENANCE')
          and coalesce((select sum(ledger_row.amount) from public.credit_ledger ledger_row
            where ledger_row.ledger_kind = 'AI' and ledger_row.organization_id = organization_row.id), 0)
            < coalesce((select (value #>> '{}')::bigint from public.platform_settings where key = 'low_credit_threshold'), 500))
    ),
    'top_tenants', coalesce((select jsonb_agg(jsonb_build_object('id', top_row.organization_id, 'name', top_row.name, 'value', top_row.used)
      order by top_row.used desc) from (
        select ledger_row.organization_id, organization_row.name, sum(-least(ledger_row.amount, 0))::bigint as used
        from period_ledger ledger_row
        join public.organizations organization_row on organization_row.id = ledger_row.organization_id
        group by 1, 2 having sum(-least(ledger_row.amount, 0)) > 0
        order by used desc limit 10
      ) top_row), '[]'::jsonb),
    'daily', coalesce((select jsonb_agg(jsonb_build_object(
      'name', to_char(day_row.day, 'DD Mon'),
      'value', coalesce((select sum(-least(ledger_row.amount, 0)) from period_ledger ledger_row
        where ledger_row.created_at >= day_row.day and ledger_row.created_at < day_row.day + interval '1 day'), 0)
    ) order by day_row.day) from generate_series(range_start::date, current_date, interval '1 day') day_source(day)
      cross join lateral (select day_source.day::date as day) day_row), '[]'::jsonb),
    'features', coalesce((select jsonb_agg(jsonb_build_object('name', feature_name, 'value', used)
      order by used desc, feature_name) from (
        select coalesce(nullif(btrim(ledger_row.feature), ''), 'Not specified') as feature_name,
          sum(-least(ledger_row.amount, 0))::bigint as used
        from period_ledger ledger_row
        group by 1 order by used desc, feature_name limit 8
      ) feature_row), '[]'::jsonb),
    'organizations', coalesce((select jsonb_agg(jsonb_build_object(
      'id', organization_row.id,
      'name', organization_row.name,
      'status', organization_row.status,
      'credit_allocation_allowed', organization_row.status in ('ACTIVE', 'SUPPORT_MAINTENANCE'),
      'used_period', coalesce((select sum(-least(ledger_row.amount, 0)) from period_ledger ledger_row
        where ledger_row.organization_id = organization_row.id), 0),
      'balance', coalesce((select sum(ledger_row.amount) from public.credit_ledger ledger_row
        where ledger_row.ledger_kind = 'AI' and ledger_row.organization_id = organization_row.id), 0),
      'daily_average', coalesce((select round(sum(-least(ledger_row.amount, 0))::numeric / target_days, 2)
        from period_ledger ledger_row where ledger_row.organization_id = organization_row.id), 0)
    ) order by organization_row.name, organization_row.id) from paged_organizations organization_row), '[]'::jsonb)
  ) into result;
  return result;
end;
$function$;
