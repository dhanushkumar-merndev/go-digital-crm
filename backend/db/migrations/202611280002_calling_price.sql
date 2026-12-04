-- Calling price per dealership (product decision 2026-11-28): one calling credit is one
-- rupee, and a dealership pays the real cost of its calls (phone + AI providers) plus GST by
-- default. The Super Admin may add a per-minute amount for a dealership when creating it.
--
-- The voice server learns about a dealership only when it becomes ACTIVE
-- (`voice.crm_sync_tenants`), so the price chosen at creation is kept here and copied onto
-- the voice tenant the first time it is created there. Later changes are made on the Super
-- Admin's Calling screen, which writes the voice tenant directly; the sync never overwrites
-- them.

-- 1. The platform's default price card: no fee on top of the real cost.
-- On a new database this file runs before the voice server has created its tables; the voice
-- migration 20261128000001_no_platform_fee.sql sets the same price card there.
do $$
begin
  if to_regclass('voice.platform_settings') is not null then
    update voice.platform_settings
    set value = value || '{"ai_per_min": 0, "staff_per_min": 0, "ivr_per_min": 0}'::jsonb,
      updated_at = now()
    where key = 'rates';
  end if;
end;
$$;

-- 2. The price chosen when the dealership was created.
create table public.organization_calling_prices (
  organization_id uuid primary key references public.organizations (id),
  ai_per_min numeric(10, 2) check (ai_per_min between 0 and 1000),
  staff_per_min numeric(10, 2) check (staff_per_min between 0 and 1000),
  ivr_per_min numeric(10, 2) check (ivr_per_min between 0 and 1000),
  number_rental_per_month numeric(12, 2) check (number_rental_per_month between 0 and 100000),
  set_by uuid not null references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.organization_calling_prices enable row level security;
revoke all on table public.organization_calling_prices from public, anon, authenticated;
grant all on table public.organization_calling_prices to service_role;

comment on table public.organization_calling_prices is
  'Calling price set by the Super Admin at dealership creation; null = the platform default (real cost). Copied to voice.tenants.rates once.';

create or replace function public.set_organization_calling_price(
  target_organization_id uuid,
  target_ai_per_min numeric default null,
  target_staff_per_min numeric default null,
  target_ivr_per_min numeric default null,
  target_number_rental_per_month numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  actor uuid := auth.uid();
  voice_rates jsonb;
begin
  if actor is null
    or not app_private.is_platform_admin()
    or not app_private.mfa_policy_satisfied(null)
  then
    raise exception using errcode = '42501', message = 'CALLING_PRICE_PERMISSION_REQUIRED';
  end if;
  if not exists (select 1 from public.organizations where id = target_organization_id) then
    raise exception using errcode = 'P0002', message = 'ORGANIZATION_NOT_FOUND';
  end if;
  if exists (
    select 1
    from unnest(array[target_ai_per_min, target_staff_per_min, target_ivr_per_min]) v
    where v is not null and (v < 0 or v > 1000)
  ) or (target_number_rental_per_month is not null
    and (target_number_rental_per_month < 0 or target_number_rental_per_month > 100000))
  then
    raise exception using errcode = '22023', message = 'INVALID_CALLING_PRICE';
  end if;

  insert into public.organization_calling_prices as p (
    organization_id, ai_per_min, staff_per_min, ivr_per_min, number_rental_per_month, set_by
  )
  values (
    target_organization_id, target_ai_per_min, target_staff_per_min, target_ivr_per_min,
    target_number_rental_per_month, actor
  )
  on conflict (organization_id) do update set
    ai_per_min = excluded.ai_per_min,
    staff_per_min = excluded.staff_per_min,
    ivr_per_min = excluded.ivr_per_min,
    number_rental_per_month = excluded.number_rental_per_month,
    set_by = excluded.set_by,
    updated_at = now();

  voice_rates := app_private.organization_calling_rates(target_organization_id);
  -- Already on the voice server (an ACTIVE dealership): apply it there now as well.
  update voice.tenants set rates = voice_rates, updated_at = now()
  where id = target_organization_id;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (
    target_organization_id, actor, 'calling.price_set', 'organization',
    target_organization_id::text,
    jsonb_build_object('rates', coalesce(voice_rates, '{}'::jsonb))
  );
  return jsonb_build_object('organization_id', target_organization_id, 'rates', voice_rates);
end;
$$;

revoke all on function public.set_organization_calling_price(uuid, numeric, numeric, numeric, numeric) from public;
grant execute on function public.set_organization_calling_price(uuid, numeric, numeric, numeric, numeric) to authenticated;
grant execute on function public.set_organization_calling_price(uuid, numeric, numeric, numeric, numeric) to service_role;

-- The overrides in the voice server's shape; null when nothing is set (the default card).
create or replace function app_private.organization_calling_rates(target_organization_id uuid)
returns jsonb
language sql
stable
security definer
set search_path to ''
as $$
  select nullif(jsonb_strip_nulls(jsonb_build_object(
    'ai_per_min', p.ai_per_min::float8,
    'staff_per_min', p.staff_per_min::float8,
    'ivr_per_min', p.ivr_per_min::float8,
    'number_rental_per_month', p.number_rental_per_month::float8
  )), '{}'::jsonb)
  from public.organization_calling_prices p
  where p.organization_id = target_organization_id;
$$;

revoke all on function app_private.organization_calling_rates(uuid) from public;
grant execute on function app_private.organization_calling_rates(uuid) to service_role;

-- 3. A dealership's first sync onto the voice server takes the price set at creation. The
-- CRM bridge sends it as `rates` with each organization (`voice_bridge::sync_tenants`); this
-- function runs as `voice_server`, which has no access to the CRM's tables.
create or replace function voice.crm_sync_tenants(organizations jsonb)
returns integer
language plpgsql
security definer
set search_path to 'voice', 'pg_temp'
as $function$
declare
  synced integer;
begin
  if jsonb_typeof(organizations) <> 'array' then
    raise exception 'VOICE_SYNC_INVALID' using errcode = '22023';
  end if;
  insert into tenants (id, name, slug, rates)
  select (o ->> 'id')::uuid,
         left(coalesce(nullif(btrim(o ->> 'name'), ''), 'Organisation'), 200),
         o ->> 'id',
         case when jsonb_typeof(o -> 'rates') = 'object' then o -> 'rates' end
  from jsonb_array_elements(organizations) o
  on conflict (id) do update set name = excluded.name, updated_at = now()
    where tenants.name is distinct from excluded.name;
  get diagnostics synced = row_count;
  return synced;
end
$function$;
