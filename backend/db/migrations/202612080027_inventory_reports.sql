-- Inventory reports in the existing export pipeline (CSV / XLSX / PDF built by crm-worker from
-- the rows returned here). Each needs report.export plus inventory.view, and is limited to the
-- requester's branches (or the one branch they picked).
--   INVENTORY_STOCK_REGISTER  every sales car in stock, with booking and hold reason
--   INVENTORY_AGEING          unsold cars with age band and value
--   INVENTORY_REQUESTS        requests of the last 90 days: who took and closed them, how fast
--   INVENTORY_REPLACEMENTS    replaced and released allocations with the reason
--   INVENTORY_TRANSFERS       branch transfers with dispatch / receive times
--   INVENTORY_FLEET           test-drive fleet papers, condition and drives
--   INVENTORY_ACCESSORIES     accessory stock per branch with reserved and reorder level
--   INVENTORY_TEAM            each inventory person's requests over the last 30 days
-- Inventory executives may request exports (report.export), as Reports is on their menu.

alter table public.report_exports drop constraint if exists report_exports_report_key_check;
alter table public.report_exports add constraint report_exports_report_key_check check (report_key in (
  'LEADS', 'CALLS', 'APPOINTMENTS', 'SALES', 'INVENTORY', 'MARKETING', 'USER_ACTIVITY',
  'USER_DISTRIBUTION', 'LOGIN_SECURITY', 'BRANCH_USAGE', 'ASSIGNMENT_HEALTH', 'MODULE_USAGE',
  'INTEGRATION_HEALTH', 'INTEGRATION_ERRORS', 'AI_USAGE', 'AUDIT_EXPORT',
  'INVENTORY_STOCK_REGISTER', 'INVENTORY_AGEING', 'INVENTORY_REQUESTS', 'INVENTORY_REPLACEMENTS',
  'INVENTORY_TRANSFERS', 'INVENTORY_FLEET', 'INVENTORY_ACCESSORIES', 'INVENTORY_TEAM'));

-- Each inventory report needs inventory.view on top of report.export.
do $patch$
declare
  definition text := pg_get_functiondef('app_private.admin_report_permission(text)'::regprocedure);
  old_text text := $o$    when 'AUDIT_EXPORT' then array['audit.view']$o$;
  new_text text := $n$    when 'AUDIT_EXPORT' then array['audit.view']
    when 'INVENTORY_STOCK_REGISTER' then array['inventory.view']
    when 'INVENTORY_AGEING' then array['inventory.view']
    when 'INVENTORY_REQUESTS' then array['inventory.view']
    when 'INVENTORY_REPLACEMENTS' then array['inventory.view']
    when 'INVENTORY_TRANSFERS' then array['inventory.view']
    when 'INVENTORY_FLEET' then array['inventory.view']
    when 'INVENTORY_ACCESSORIES' then array['inventory.view']
    when 'INVENTORY_TEAM' then array['inventory.view']$n$;
begin
  if position('INVENTORY_STOCK_REGISTER' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'admin_report_permission anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.request_report_export(text, uuid, uuid, text)'::regprocedure);
  old_text text := $o$      'MODULE_USAGE', 'INTEGRATION_HEALTH', 'INTEGRATION_ERRORS', 'AI_USAGE', 'AUDIT_EXPORT') then$o$;
  new_text text := $n$      'MODULE_USAGE', 'INTEGRATION_HEALTH', 'INTEGRATION_ERRORS', 'AI_USAGE', 'AUDIT_EXPORT',
      'INVENTORY_STOCK_REGISTER', 'INVENTORY_AGEING', 'INVENTORY_REQUESTS', 'INVENTORY_REPLACEMENTS',
      'INVENTORY_TRANSFERS', 'INVENTORY_FLEET', 'INVENTORY_ACCESSORIES', 'INVENTORY_TEAM') then$n$;
begin
  if position('INVENTORY_STOCK_REGISTER' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'request_report_export anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- The branches a report may cover: the picked branch, else every branch the requester can reach.
create or replace function app_private.report_branch_ids(target_organization_id uuid, target_user_id uuid, target_branch_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select case when target_branch_id is not null then array[target_branch_id] else coalesce((
    select array_agg(distinct branch_row.id)
    from public.branches branch_row
    join public.user_role_assignments assignment_row on assignment_row.user_id = target_user_id and assignment_row.active
    where branch_row.organization_id = target_organization_id and branch_row.deleted_at is null
      and (assignment_row.data_scope::text in ('ALL_BRANCHES', 'ORGANIZATION', 'PLATFORM')
           or assignment_row.scope_branch_id = branch_row.id
           or branch_row.id = any(coalesce(assignment_row.selected_branch_ids, '{}')))), '{}') end;
$$;

create or replace function app_private.inventory_report_rows(export_row public.report_exports)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := export_row.organization_id;
  branch_ids uuid[] := app_private.report_branch_ids(export_row.organization_id, export_row.requested_by, export_row.branch_id);
  result jsonb;
begin
  case export_row.report_key
  when 'INVENTORY_STOCK_REGISTER' then
    select coalesce(jsonb_agg(item order by item ->> 'branch', item ->> 'vehicle', item ->> 'vin'), '[]'::jsonb) into result from (
      select jsonb_build_object('vin', unit_row.vin, 'chassis', unit_row.chassis_number, 'engine', unit_row.engine_number,
        'vehicle', model_row.name || ' ' || variant_row.name, 'colour', unit_row.color, 'branch', branch_row.name,
        'status', initcap(replace(unit_row.status, '_', ' ')), 'received', unit_row.received_at::date,
        'days_in_stock', current_date - coalesce(unit_row.received_at::date, unit_row.created_at::date),
        'booking', (select booking_row.booking_number from public.stock_allocations allocation_row
                    join public.bookings booking_row on booking_row.id = allocation_row.booking_id
                    where allocation_row.stock_unit_id = unit_row.id and allocation_row.status = 'ALLOCATED' limit 1),
        'hold_reason', unit_row.hold_reason, 'ex_showroom_price', variant_row.ex_showroom_price) as item
      from public.stock_units unit_row
      join public.branches branch_row on branch_row.id = unit_row.branch_id
      join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      where unit_row.organization_id = organization and unit_row.deleted_at is null
        and unit_row.stock_class = 'SALE' and unit_row.status <> 'DELIVERED' and unit_row.branch_id = any(branch_ids)
      limit 10000) rows;
  when 'INVENTORY_AGEING' then
    select coalesce(jsonb_agg(item order by (item ->> 'days_in_stock')::int desc), '[]'::jsonb) into result from (
      select jsonb_build_object('vin', unit_row.vin, 'vehicle', model_row.name || ' ' || variant_row.name,
        'colour', unit_row.color, 'branch', branch_row.name, 'status', initcap(replace(unit_row.status, '_', ' ')),
        'days_in_stock', age_days,
        'age_band', case when age_days <= 30 then '0-30' when age_days <= 60 then '31-60' when age_days <= 90 then '61-90' else '90+' end,
        'ex_showroom_price', variant_row.ex_showroom_price) as item
      from public.stock_units unit_row
      cross join lateral (select current_date - coalesce(unit_row.received_at::date, unit_row.created_at::date) as age_days) age
      join public.branches branch_row on branch_row.id = unit_row.branch_id
      join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      where unit_row.organization_id = organization and unit_row.deleted_at is null and unit_row.stock_class = 'SALE'
        and unit_row.status in ('AVAILABLE', 'RESERVED', 'HOLD', 'INCOMING', 'IN_TRANSIT') and unit_row.branch_id = any(branch_ids)
      limit 10000) rows;
  when 'INVENTORY_REQUESTS' then
    select coalesce(jsonb_agg(item order by item ->> 'raised' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('kind', initcap(replace(request_row.kind, '_', ' ')), 'status', initcap(replace(request_row.status, '_', ' ')),
        'booking', booking_row.booking_number, 'customer', customer_row.full_name, 'branch', branch_row.name,
        'raised', request_row.created_at, 'due', coalesce(booking_row.expected_delivery_date::timestamptz, request_row.due_at),
        'taken_by', claimer.full_name, 'taken_at', request_row.claimed_at,
        'closed_by', closer.full_name, 'closed_at', request_row.closed_at,
        'hours_to_close', round((extract(epoch from request_row.closed_at - coalesce(request_row.claimed_at, request_row.created_at)) / 3600)::numeric, 1),
        'outcome', request_row.outcome_note) as item
      from public.inventory_requests request_row
      join public.branches branch_row on branch_row.id = request_row.branch_id
      left join public.bookings booking_row on booking_row.id = request_row.booking_id
      left join public.customers customer_row on customer_row.id = booking_row.customer_id
      left join public.profiles claimer on claimer.id = request_row.claimed_by
      left join public.profiles closer on closer.id = request_row.closed_by
      where request_row.organization_id = organization and request_row.branch_id = any(branch_ids)
        and request_row.created_at >= now() - interval '90 days'
      limit 10000) rows;
  when 'INVENTORY_REPLACEMENTS' then
    select coalesce(jsonb_agg(item order by item ->> 'when' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('when', audit_row.created_at, 'action',
          case audit_row.action when 'inventory.allocation_replaced' then 'Replaced' else 'Released' end,
        'by', actor.full_name, 'branch', branch_row.name,
        'booking', (select booking_number from public.bookings where id::text = audit_row.metadata ->> 'booking_id'),
        'old_car', audit_row.metadata ->> 'old_unit', 'new_car', audit_row.metadata ->> 'new_unit',
        'reason', initcap(replace(coalesce(audit_row.metadata ->> 'reason', ''), '_', ' ')),
        'note', audit_row.metadata ->> 'note') as item
      from public.audit_logs audit_row
      left join public.profiles actor on actor.id = audit_row.actor_id
      left join public.branches branch_row on branch_row.id = audit_row.branch_id
      where audit_row.organization_id = organization
        and audit_row.action in ('inventory.allocation_replaced', 'inventory.allocation_released')
        and (audit_row.branch_id is null or audit_row.branch_id = any(branch_ids))
      limit 10000) rows;
  when 'INVENTORY_TRANSFERS' then
    select coalesce(jsonb_agg(item order by item ->> 'requested' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('transfer', transfer_row.transfer_number, 'status', initcap(transfer_row.status),
        'origin', initcap(transfer_row.origin), 'vin', unit_row.vin, 'vehicle', model_row.name || ' ' || variant_row.name,
        'from_branch', from_row.name, 'to_branch', to_row.name, 'reason', transfer_row.reason,
        'requested', transfer_row.requested_at, 'requested_by', requester.full_name,
        'dispatched', transfer_row.dispatched_at, 'transporter', transfer_row.transporter, 'eta', transfer_row.eta,
        'received', transfer_row.received_at, 'received_by', receiver.full_name,
        'days_in_transit', round((extract(epoch from coalesce(transfer_row.received_at, now()) - transfer_row.dispatched_at) / 86400)::numeric, 1),
        'closing_reason', transfer_row.closed_reason) as item
      from public.stock_transfers transfer_row
      join public.stock_units unit_row on unit_row.id = transfer_row.stock_unit_id
      join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      join public.branches from_row on from_row.id = transfer_row.from_branch_id
      join public.branches to_row on to_row.id = transfer_row.to_branch_id
      left join public.profiles requester on requester.id = transfer_row.requested_by
      left join public.profiles receiver on receiver.id = transfer_row.received_by
      where transfer_row.organization_id = organization
        and (transfer_row.from_branch_id = any(branch_ids) or transfer_row.to_branch_id = any(branch_ids))
      limit 10000) rows;
  when 'INVENTORY_FLEET' then
    select coalesce(jsonb_agg(item order by item ->> 'vehicle'), '[]'::jsonb) into result from (
      select jsonb_build_object('registration', fleet_row.registration_number, 'vin', unit_row.vin,
        'vehicle', model_row.name || ' ' || variant_row.name, 'branch', branch_row.name,
        'condition', initcap(replace(fleet_row.condition, '_', ' ')), 'odometer_km', fleet_row.odometer_km,
        'insurance_policy', fleet_row.insurance_policy_number, 'insurance_expiry', fleet_row.insurance_expiry,
        'puc_expiry', fleet_row.puc_expiry, 'next_service', fleet_row.next_service_date,
        'key_location', fleet_row.key_location,
        'drives_30_days', (select count(*) from public.test_drive_appointments drive_row
          where drive_row.stock_unit_id = fleet_row.stock_unit_id and drive_row.status in ('ACTIVE', 'COMPLETED')
            and drive_row.scheduled_at >= now() - interval '30 days'),
        'retired', fleet_row.retired_at::date, 'retire_reason', fleet_row.retire_reason) as item
      from public.test_drive_fleet_vehicles fleet_row
      join public.stock_units unit_row on unit_row.id = fleet_row.stock_unit_id
      join public.branches branch_row on branch_row.id = fleet_row.branch_id
      join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      where fleet_row.organization_id = organization and fleet_row.branch_id = any(branch_ids)
      limit 10000) rows;
  when 'INVENTORY_ACCESSORIES' then
    select coalesce(jsonb_agg(item order by item ->> 'accessory', item ->> 'branch'), '[]'::jsonb) into result from (
      select jsonb_build_object('accessory', accessory_row.name, 'part_number', accessory_row.part_number,
        'category', initcap(replace(accessory_row.category, '_', ' ')), 'price', accessory_row.price,
        'branch', branch_row.name, 'in_stock', stock_row.quantity, 'reorder_level', stock_row.reorder_level,
        'reserved', (select coalesce(sum(item_row.quantity), 0) from public.booking_accessories item_row
          join public.bookings booking_row on booking_row.id = item_row.booking_id
          where item_row.accessory_id = accessory_row.id and item_row.status = 'ALLOCATED' and booking_row.branch_id = branch_row.id),
        'low_stock', stock_row.quantity <= stock_row.reorder_level) as item
      from public.accessory_branch_stock stock_row
      join public.accessories accessory_row on accessory_row.id = stock_row.accessory_id
      join public.branches branch_row on branch_row.id = stock_row.branch_id
      where stock_row.organization_id = organization and stock_row.branch_id = any(branch_ids)
      limit 10000) rows;
  when 'INVENTORY_TEAM' then
    select coalesce(jsonb_agg(item order by (item ->> 'done')::int desc), '[]'::jsonb) into result from (
      select jsonb_build_object('person', profile_row.full_name,
        'taken', count(*) filter (where request_row.claimed_by = profile_row.id and request_row.claimed_at >= now() - interval '30 days'),
        'done', count(*) filter (where request_row.closed_by = profile_row.id and request_row.status = 'DONE' and request_row.closed_at >= now() - interval '30 days'),
        'failed', count(*) filter (where request_row.closed_by = profile_row.id and request_row.status = 'FAILED' and request_row.closed_at >= now() - interval '30 days'),
        'open_now', count(*) filter (where request_row.claimed_by = profile_row.id and request_row.status in ('PENDING', 'IN_PROCESS')),
        'avg_hours_to_close', round((avg(extract(epoch from request_row.closed_at - request_row.claimed_at))
          filter (where request_row.closed_by = profile_row.id and request_row.status = 'DONE'
                  and request_row.closed_at >= now() - interval '30 days') / 3600)::numeric, 1)) as item
      from public.profiles profile_row
      left join public.inventory_requests request_row on (request_row.claimed_by = profile_row.id or request_row.closed_by = profile_row.id)
        and request_row.branch_id = any(branch_ids)
      where profile_row.organization_id = organization and profile_row.deleted_at is null
        and exists (select 1 from public.user_role_assignments assignment_row
                    join public.roles role_row on role_row.id = assignment_row.role_id
                    where assignment_row.user_id = profile_row.id and assignment_row.active
                      and role_row.role_key in ('inventory_manager', 'inventory_executive'))
      group by profile_row.id, profile_row.full_name) rows;
  else
    result := '[]'::jsonb;
  end case;
  return result;
end;
$$;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  old_text text := $o$  elsif export_row.report_key = 'INVENTORY' then$o$;
  new_text text := $n$  elsif export_row.report_key like 'INVENTORY\_%' then
    result := app_private.inventory_report_rows(export_row);
  elsif export_row.report_key = 'INVENTORY' then$n$;
begin
  if position('inventory_report_rows' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_report_export_payload anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- Reports is on the executive menu, so executives may request exports too.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.role_permissions (role_id, permission_id)
select role_row.id, permission_row.id
from public.roles role_row
cross join public.permissions permission_row
where role_row.role_key = 'inventory_executive' and role_row.system_role
  and permission_row.permission_key = 'report.export'
on conflict do nothing;
select set_config('request.jwt.claims', '', true);

do $patch$
declare
  definition text := pg_get_functiondef('app_private.apply_default_inventory_role_permissions()'::regprocedure);
  old_text text := $o$      'inventory.update', 'inventory.allocate', 'inventory.move',
      'document.upload', 'document.download'
    )$o$;
  new_text text := $n$      'inventory.update', 'inventory.allocate', 'inventory.move',
      'document.upload', 'document.download', 'report.export'
    )$n$;
begin
  if position($c$'document.download', 'report.export'$c$ in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'apply_default_inventory_role_permissions anchor not found: report.export not added';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
