-- Inventory dashboard: the work side (AGENTS.md §54.7 §9). One call returns what the stock desk
-- acts on beside the stock numbers:
--   * requests: waiting to be taken, in process, late, replace/release waiting, failed, done today
--   * my_requests: the caller's own open requests, soonest due first (the executive's day)
--   * team_load: open / late / done per person (inventory lead only)
--   * orders: cars on the way from stock orders, due this week, late, next arrivals
--   * fleet: test-drive fleet health (condition, insurance / PUC / service due, papers missing,
--     on a drive now, drives today)
-- Needs inventory.view; every part is limited to the caller's branches (optionally one branch).

create or replace function public.get_inventory_dashboard_work(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
  lead boolean := app_private.is_inventory_lead(organization);
  branch_ids uuid[];
  result jsonb;
begin
  if target_branch_id is not null and not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  branch_ids := array(
    select branch_row.id from public.branches branch_row
    where branch_row.organization_id = organization and branch_row.deleted_at is null
      and (target_branch_id is null or branch_row.id = target_branch_id)
      and app_private.can_access_branch(organization, branch_row.id)
  );

  with requests as materialized (
    select request_row.*,
      coalesce(booking_row.expected_delivery_date::timestamptz, appointment_row.scheduled_at, request_row.due_at) as due,
      booking_row.booking_number, customer_row.full_name as customer_name,
      model_row.name || ' ' || variant_row.name as vehicle
    from public.inventory_requests request_row
    left join public.bookings booking_row on booking_row.id = request_row.booking_id
    left join public.test_drive_appointments appointment_row on appointment_row.id = request_row.test_drive_appointment_id
    left join public.customers customer_row on customer_row.id = coalesce(booking_row.customer_id, appointment_row.customer_id)
    left join public.vehicle_variants variant_row on variant_row.id = booking_row.variant_id
    left join public.vehicle_models model_row on model_row.id = variant_row.model_id
    where request_row.organization_id = organization and request_row.branch_id = any(branch_ids)
  ), open_requests as materialized (
    select * from requests where status in ('PENDING', 'IN_PROCESS')
  ), orders as materialized (
    select order_row.*, model_row.name || ' ' || variant_row.name as vehicle
    from public.stock_orders order_row
    join public.vehicle_variants variant_row on variant_row.id = order_row.variant_id
    join public.vehicle_models model_row on model_row.id = variant_row.model_id
    where order_row.organization_id = organization and order_row.branch_id = any(branch_ids)
      and order_row.status in ('ORDERED', 'DISPATCHED')
  ), fleet as materialized (
    select fleet_row.*, unit_row.status as unit_status
    from public.test_drive_fleet_vehicles fleet_row
    join public.stock_units unit_row on unit_row.id = fleet_row.stock_unit_id and unit_row.deleted_at is null
    where fleet_row.organization_id = organization and fleet_row.branch_id = any(branch_ids)
      and fleet_row.retired_at is null
  )
  select jsonb_build_object(
    'is_lead', lead,
    'requests', jsonb_build_object(
      'unclaimed', (select count(*) from open_requests where claimed_by is null),
      'in_process', (select count(*) from open_requests where status = 'IN_PROCESS'),
      'mine', (select count(*) from open_requests where claimed_by = auth.uid()),
      'late', (select count(*) from open_requests where due < current_date),
      'booking_cars', (select count(*) from open_requests where kind = 'BOOKING_CAR'),
      'test_drive_cars', (select count(*) from open_requests where kind = 'TEST_DRIVE_CAR'),
      'changes', (select count(*) from open_requests where kind in ('REPLACE_CAR', 'RELEASE_CAR')),
      'done_today', (select count(*) from requests where status = 'DONE' and closed_at >= current_date),
      'failed_30d', (select count(*) from requests where status = 'FAILED' and closed_at >= now() - interval '30 days')),
    'my_requests', coalesce((
      select jsonb_agg(item order by item ->> 'due' nulls last) from (
        select jsonb_build_object('id', id, 'kind', kind, 'status', status, 'booking_number', booking_number,
          'customer_name', customer_name, 'vehicle', vehicle, 'due', due, 'late', due < current_date) as item
        from open_requests where claimed_by = auth.uid()
        order by due nulls last limit 6) mine), '[]'::jsonb),
    'team_load', case when lead then coalesce((
      select jsonb_agg(person order by (person ->> 'open')::int desc, person ->> 'name') from (
        select jsonb_build_object('user_id', profile_row.id, 'name', profile_row.full_name,
          'open', count(*) filter (where request_row.status in ('PENDING', 'IN_PROCESS')),
          'late', count(*) filter (where request_row.status in ('PENDING', 'IN_PROCESS') and request_row.due < current_date),
          'done_30d', count(*) filter (where request_row.status = 'DONE' and request_row.closed_at >= now() - interval '30 days')) as person
        from requests request_row
        join public.profiles profile_row on profile_row.id = request_row.claimed_by
        group by profile_row.id, profile_row.full_name) load), '[]'::jsonb) else null end,
    'orders', jsonb_build_object(
      'on_the_way', (select coalesce(sum(quantity - received_quantity), 0) from orders),
      'open_orders', (select count(*) from orders),
      'due_this_week', (select count(*) from orders where expected_at between current_date and current_date + 7),
      'late', (select count(*) from orders where expected_at < current_date),
      'for_bookings', (select count(*) from orders where booking_id is not null),
      'next', coalesce((
        select jsonb_agg(item order by item ->> 'expected_at') from (
          select jsonb_build_object('id', orders.id, 'order_number', order_number, 'vehicle', vehicle, 'color', color,
            'due_quantity', quantity - received_quantity, 'expected_at', expected_at, 'status', status,
            'late', expected_at < current_date,
            'booking_number', (select booking_number from public.bookings where id = orders.booking_id)) as item
          from orders order by expected_at limit 5) upcoming), '[]'::jsonb)),
    'fleet', jsonb_build_object(
      'total', (select count(*) from fleet),
      'ready', (select count(*) from fleet where condition = 'READY'),
      'needs_cleaning', (select count(*) from fleet where condition = 'NEEDS_CLEANING'),
      'damaged', (select count(*) from fleet where condition = 'DAMAGED'),
      'in_service', (select count(*) from fleet where condition = 'IN_SERVICE'),
      'insurance_due', (select count(*) from fleet where insurance_expiry < current_date + 30),
      'puc_due', (select count(*) from fleet where puc_expiry < current_date + 30),
      'service_due', (select count(*) from fleet where next_service_date < current_date + 14
                      or (next_service_km is not null and odometer_km >= next_service_km - 500)),
      'papers_missing', (select count(*) from fleet where registration_number is null
                         or insurance_expiry is null or puc_expiry is null),
      'on_drive_now', (select count(*) from fleet where exists (
        select 1 from public.test_drive_appointments appointment_row
        where appointment_row.stock_unit_id = fleet.stock_unit_id and appointment_row.status = 'ACTIVE')),
      'drives_today', (select count(*) from public.test_drive_appointments appointment_row
        join fleet on fleet.stock_unit_id = appointment_row.stock_unit_id
        where appointment_row.status in ('SCHEDULED', 'ACTIVE', 'COMPLETED')
          and appointment_row.scheduled_at >= current_date and appointment_row.scheduled_at < current_date + 1))
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_inventory_dashboard_work(uuid) from public, anon;
grant execute on function public.get_inventory_dashboard_work(uuid) to authenticated;
