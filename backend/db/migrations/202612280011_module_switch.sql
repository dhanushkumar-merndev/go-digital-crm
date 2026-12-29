-- A module that is switched off is refused by the server too, not only hidden (2026-12-28).
-- Data is never touched. Customers, leads, follow-ups and tasks are the core and stay on.
-- Work that waits on a department which is switched off stops waiting for it.

create or replace function app_private.permission_module(target_permission text)
returns text language sql immutable parallel safe set search_path to '' as $$
  select case split_part(target_permission, '.', 1)
    when 'call' then 'calls' when 'appointment' then 'appointments' when 'test_drive' then 'test-drives'
    when 'quotation' then 'quotations' when 'booking' then 'bookings' when 'inventory' then 'inventory'
    when 'finance' then 'finance' when 'insurance' then 'insurance' when 'rto' then 'rto'
    when 'exchange' then 'exchange' when 'delivery' then 'delivery' when 'customer_care' then 'customer-care'
    when 'marketing' then 'marketing' end;
$$;

-- Same rule as get_my_disabled_modules: a dealership with no module rows at all has every module.
create or replace function app_private.module_off(target_organization_id uuid, target_module text)
returns boolean language plpgsql stable security definer set search_path to '' set plan_cache_mode to 'force_generic_plan' as $$
begin
  if target_organization_id is null or target_module is null or target_module in ('customers', 'leads') then return false; end if;
  return exists (select 1 from public.organization_module_entitlements a where a.organization_id = target_organization_id)
    and not exists (
      select 1 from public.modules m join public.organization_module_entitlements e on e.module_id = m.id and e.organization_id = target_organization_id
      where m.module_key = target_module and m.active and e.enabled and not e.tenant_disabled and (e.valid_until is null or e.valid_until > now()));
end $$;

create or replace function app_private.permission_off(target_organization_id uuid, target_permission text)
returns boolean language sql stable security definer set search_path to '' as $$
  select case when app_private.permission_module(target_permission) is null then false
    else app_private.module_off(target_organization_id, app_private.permission_module(target_permission)) end;
$$;

create or replace function app_private.enabled_permissions(target_organization_id uuid, target_permission_keys text[])
returns text[] language sql stable security definer set search_path to '' as $$
  select case when target_permission_keys is null then null else coalesce(
    (select array_agg(k order by n) from unnest(target_permission_keys) with ordinality t(k, n)
     where not app_private.permission_off(target_organization_id, k)), '{}'::text[]) end;
$$;
grant execute on function app_private.permission_module(text), app_private.module_off(uuid, text),
  app_private.permission_off(uuid, text), app_private.enabled_permissions(uuid, text[]) to authenticated, service_role;

-- ── Every way a permission is read ───────────────────────────────────────────────────────
select app_private.patch_function('app_private.has_permission(uuid,text)',
$a$    else app_private.can_access_organization(target_organization_id) and exists ($a$,
$b$    when app_private.permission_module(target_permission) is not null
      and app_private.permission_off(target_organization_id, target_permission) then false
    else app_private.can_access_organization(target_organization_id) and exists ($b$);

select app_private.patch_function(f::regprocedure, E'begin\nreturn query',
  E'begin\ntarget_permission_keys := app_private.enabled_permissions(target_organization_id, target_permission_keys);\nreturn query')
from unnest(array['app_private.resolve_permission_record_scope(uuid,text[])', 'app_private.resolve_dashboard_record_scope(uuid,text[])']) f;

select app_private.patch_function('app_private.permission_bound_active_branch_ids(uuid,text[])', E'begin\nreturn (',
  E'begin\ntarget_permission_keys := app_private.enabled_permissions(target_organization_id, target_permission_keys);\nreturn (');

select app_private.patch_function('app_private.operational_case_actor_scope(uuid,text)',
$a$  support_access := app_private.has_active_approved_support_session(target_organization_id);
$a$, $b$  support_access := app_private.has_active_approved_support_session(target_organization_id);
  if app_private.permission_off(target_organization_id, department_permission_key) then
    department_permission_key := 'module.off';
  end if;
$b$);

select app_private.patch_function('app_private.customer_care_actor_scope(uuid,text)',
$a$  with eligible_assignments as materialized ($a$,
$b$  if app_private.permission_off(target_organization_id, normalized_permission) then
    normalized_permission := 'module.off';
  end if;

  with eligible_assignments as materialized ($b$);

select app_private.patch_function('app_private.sales_consultant_permissions(uuid)',
$a$    and assignment_row.active);$a$,
$b$    and assignment_row.active
    and not app_private.permission_off(target_organization_id, permission_row.permission_key));$b$);

select app_private.patch_function('app_private.actor_has_tenant_operation_context(uuid,uuid,text)',
$a$  select nullif(btrim(target_permission), '') is not null
    and ($a$, $b$  select nullif(btrim(target_permission), '') is not null
    and not app_private.permission_off(target_organization_id, target_permission)
    and ($b$);

-- The screens hide the buttons of a module that is off.
select app_private.patch_function('public.get_workspace_bootstrap()',
$a$      and assignment_row.organization_id is not distinct from profile_row.organization_id
  ) permission_source;$a$,
$b$      and assignment_row.organization_id is not distinct from profile_row.organization_id
      and not app_private.permission_off(profile_row.organization_id, permission_row.permission_key)
  ) permission_source;$b$);

-- ── Bookings do not wait for a department that is switched off ───────────────────────────
create or replace function app_private.booking_module_off(target_booking_id uuid, target_module text)
returns boolean language sql stable security definer set search_path to '' as $$
  select coalesce((select app_private.module_off(b.organization_id, target_module) from public.bookings b where b.id = target_booking_id), false);
$$;
revoke all on function app_private.booking_module_off(uuid, text) from public, anon, authenticated;

select app_private.patch_function('app_private.booking_finance_cleared(uuid)',
$a$    when not coalesce(booking_row.finance_required, false) then true$a$,
$b$    when not coalesce(booking_row.finance_required, false) then true
    when app_private.module_off(booking_row.organization_id, 'finance') then true$b$);
select app_private.patch_function('app_private.booking_insured(uuid)',
$a$('POLICY_ISSUED', 'OWN_POLICY'));$a$, $b$('POLICY_ISSUED', 'OWN_POLICY'))
    or app_private.booking_module_off(target_booking_id, 'insurance');$b$);
select app_private.patch_function('app_private.booking_rto_cleared(uuid)',
$a$and case_row.tr_valid_until >= current_date)));$a$, $b$and case_row.tr_valid_until >= current_date)))
    or app_private.booking_module_off(target_booking_id, 'rto');$b$);
select app_private.patch_function('app_private.booking_exchange_pending(uuid)',
$a$  where case_row.booking_id = target_booking_id$a$,
$b$  where not app_private.module_off(case_row.organization_id, 'exchange') and case_row.booking_id = target_booking_id$b$);
select app_private.patch_function('app_private.rto_submit_blockers(rto_cases)',
$a$    case when coalesce(app_private.insurance_booking_car$a$,
$b$    case when not app_private.module_off(case_row.organization_id, 'inventory') and coalesce(app_private.insurance_booking_car$b$);
select app_private.patch_function('app_private.sync_rto_case_checklist(uuid)',
$a$'From the Insurance desk: policy ' || policy_number$a$,
$b$coalesce('From the Insurance desk: policy ' || policy_number, 'Insurance is kept outside the CRM')$b$);

select app_private.patch_function('app_private.delivery_readiness(delivery_cases)',
$a$    'ok', car is not null,
    'detail', case when car is null$a$,
$b$    'ok', car is not null or app_private.module_off(case_row.organization_id, 'inventory'),
    'detail', case when car is null and app_private.module_off(case_row.organization_id, 'inventory') then 'Kept outside the CRM'
                   when car is null$b$,
$a$'No loan'$a$, $b$'No loan'
                   when app_private.module_off(case_row.organization_id, 'finance') then 'Kept outside the CRM'$b$,
$a$    'detail', case when ok then coalesce('Policy '$a$,
$b$    'detail', case when app_private.module_off(case_row.organization_id, 'insurance') then 'Kept outside the CRM'
                   when ok then coalesce('Policy '$b$,
$a$    'detail', case when rto_row.registration_number is not null$a$,
$b$    'detail', case when app_private.module_off(case_row.organization_id, 'rto') then 'Kept outside the CRM'
                   when rto_row.registration_number is not null$b$);

-- No new connections while Integrations is off; the ones there keep working.
select app_private.patch_function('app_private.guard_new_provider_connection()',
$a$  return new;$a$, $b$  if tg_op = 'INSERT' and app_private.module_off(new.organization_id, 'integrations') then
    raise exception using errcode = 'P0001', message = 'MODULE_NOT_ENABLED';
  end if;
  return new;$b$);
select app_private.patch_function('public.rto_vahan_step(uuid,bigint,text,jsonb)',
$a$    if coalesce(car ->> 'chassis_number', '') = '' then$a$,
$b$    if coalesce(car ->> 'chassis_number', '') = '' and not app_private.module_off(case_row.organization_id, 'inventory') then$b$);
select app_private.patch_function('app_private.assert_ai_feature_enabled(uuid,text)',
$a$begin
  if exists ($a$, $b$begin
  if app_private.module_off(target_organization_id, 'ai') then
    raise exception using errcode = 'P0001', message = 'AI_FEATURE_DISABLED', detail = 'AI';
  end if;
  if exists ($b$);

-- Without the Inventory module no car is ever allocated, so a delivery starts at "Preparing".
select app_private.patch_function('app_private.open_delivery_case_for_booking(bookings,text)',
$a$app_private.insurance_booking_car(target_booking.id) is null then$a$,
$b$app_private.insurance_booking_car(target_booking.id) is null and not app_private.module_off(target_booking.organization_id, 'inventory') then$b$);
select app_private.patch_function('public.update_delivery_case_work(uuid,bigint,text,text,uuid,timestamptz,text,date)',
$a$app_private.insurance_booking_car(booking_id) is null then$a$,
$b$app_private.insurance_booking_car(booking_id) is null and not app_private.module_off(organization_id, 'inventory') then$b$);
select app_private.patch_function('app_private.accessory_job_blockers(accessory_fitment_jobs)',
$a$app_private.insurance_booking_car(job_row.booking_id) is null then$a$,
$b$app_private.insurance_booking_car(job_row.booking_id) is null and not app_private.module_off(job_row.organization_id, 'inventory') then$b$);
create or replace function app_private.inventory_switched_off() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  if app_private.module_off(new.organization_id, 'inventory') then
    update public.delivery_cases d set status = 'PREPARING', version = d.version + 1, updated_at = now()
    where d.organization_id = new.organization_id and d.status = 'WAITING' and d.deleted_at is null;
  end if;
  return null;
end $$;
revoke all on function app_private.inventory_switched_off() from public, anon, authenticated;
create trigger entitlements_inventory_off after update of enabled, tenant_disabled on public.organization_module_entitlements
  for each row when ((new.enabled, new.tenant_disabled) is distinct from (old.enabled, old.tenant_disabled) and (not new.enabled or new.tenant_disabled))
  execute function app_private.inventory_switched_off();
