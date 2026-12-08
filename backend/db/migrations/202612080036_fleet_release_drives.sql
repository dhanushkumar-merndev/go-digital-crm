-- Retire with the fix in place: a fleet car with booked drives can hand them back instead of
-- leaving the manager stuck on "This car has test drives booked".
--   get_fleet_car_drives(car)                       the booked and running drives on one fleet car
--   release_fleet_car_drives(car, reason, drives)   the chosen scheduled drives lose this car and
--                                                   go back to "Waiting for a car": each opens a
--                                                   TEST_DRIVE_CAR request, so Inventory can assign
--                                                   another car (assign_fleet_car) right away.
-- A drive on the road (ACTIVE) cannot be released. Inventory Manager only; audited.

create or replace function public.get_fleet_car_drives(target_stock_unit_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
  unit_branch uuid;
begin
  select branch_id into unit_branch from public.stock_units
  where id = target_stock_unit_id and organization_id = organization and deleted_at is null;
  if unit_branch is null or not app_private.can_access_branch(organization, unit_branch) then
    raise exception using errcode = 'P0002', message = 'FLEET_CAR_NOT_FOUND';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', drive_row.id,
      'status', drive_row.status,
      'scheduled_at', drive_row.scheduled_at,
      'customer_name', customer_row.full_name,
      'consultant_name', consultant_row.full_name,
      'request_id', (select request_row.id from public.inventory_requests request_row
                     where request_row.test_drive_appointment_id = drive_row.id
                       and request_row.status in ('PENDING', 'IN_PROCESS')
                     order by request_row.created_at desc limit 1)
    ) order by drive_row.scheduled_at)
    from public.test_drive_appointments drive_row
    left join public.customers customer_row on customer_row.id = drive_row.customer_id
    left join public.profiles consultant_row on consultant_row.id = drive_row.assigned_user_id
    where drive_row.organization_id = organization
      and drive_row.stock_unit_id = target_stock_unit_id
      and drive_row.status in ('SCHEDULED', 'ACTIVE')
  ), '[]'::jsonb);
end;
$$;

create or replace function public.release_fleet_car_drives(
  target_stock_unit_id uuid,
  target_reason text,
  target_drive_ids uuid[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.allocate');
  unit_row public.stock_units%rowtype;
  drive_row public.test_drive_appointments%rowtype;
  released jsonb := '[]'::jsonb;
  request_id uuid;
begin
  if not app_private.is_inventory_lead(organization) then
    raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
  end if;
  if char_length(btrim(coalesce(target_reason, ''))) < 5 then
    raise exception using errcode = '22023', message = 'FLEET_REASON_REQUIRED';
  end if;
  select * into unit_row from public.stock_units
  where id = target_stock_unit_id and organization_id = organization and deleted_at is null;
  if not found or not app_private.can_access_branch(organization, unit_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'FLEET_CAR_NOT_FOUND';
  end if;
  if target_drive_ids is not null and exists (
    select 1 from public.test_drive_appointments active_row
    where active_row.id = any(target_drive_ids) and active_row.status = 'ACTIVE'
  ) then
    raise exception using errcode = '22023', message = 'FLEET_DRIVE_ON_ROAD';
  end if;

  for drive_row in
    select * from public.test_drive_appointments candidate_row
    where candidate_row.organization_id = organization
      and candidate_row.stock_unit_id = target_stock_unit_id
      and candidate_row.status = 'SCHEDULED'
      and (target_drive_ids is null or candidate_row.id = any(target_drive_ids))
    order by candidate_row.scheduled_at
    for update
  loop
    update public.test_drive_appointments
    set stock_unit_id = null, vehicle_registration = null,
        requested_variant_id = coalesce(requested_variant_id, unit_row.variant_id),
        version = version + 1, updated_at = now()
    where id = drive_row.id;
    request_id := app_private.open_inventory_request(organization, drive_row.branch_id,
      'TEST_DRIVE_CAR', null, drive_row.id, null, drive_row.scheduled_at,
      'Fleet car released: ' || btrim(target_reason), auth.uid());
    released := released || jsonb_build_object('drive_id', drive_row.id, 'request_id', request_id,
      'request_version', (select version from public.inventory_requests where id = request_id));
  end loop;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'inventory.fleet_drives_released', 'stock_unit', unit_row.id::text,
          unit_row.branch_id, jsonb_build_object('reason', btrim(target_reason), 'vin', unit_row.vin,
            'released', jsonb_array_length(released)));
  return jsonb_build_object('released', released);
end;
$$;

revoke all on function public.get_fleet_car_drives(uuid) from public, anon;
grant execute on function public.get_fleet_car_drives(uuid) to authenticated;
revoke all on function public.release_fleet_car_drives(uuid, text, uuid[]) from public, anon;
grant execute on function public.release_fleet_car_drives(uuid, text, uuid[]) to authenticated;
