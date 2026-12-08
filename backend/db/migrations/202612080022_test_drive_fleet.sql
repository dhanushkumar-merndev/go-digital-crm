-- Test-drive fleet (AGENTS.md §54.2 §18-27, §54.7 §8): Sales books a test drive with the model
-- and slot, and may leave the car to Inventory. Inventory assigns a ready fleet car from the
-- request queue, and keeps every fleet car's papers, condition and service up to date.
--
--   * test_drive_appointments.requested_variant_id: the model the customer wants to drive.
--   * A SCHEDULED (or CANCELLED) appointment may have no car yet; it cannot start without one.
--   * create_test_drive(..., target_variant_id): no car → opens a TEST_DRIVE_CAR request.
--   * Giving the appointment a car closes the request; cancelling the drive cancels it.
--   * get_fleet_assign_candidates / assign_fleet_car: the queue's "Assign fleet car".
--   * get_test_drive_fleet_page, update_test_drive_fleet_vehicle, move_stock_unit_to_fleet,
--     retire_fleet_vehicle: the Test-Drive Fleet page.

alter table public.test_drive_appointments
  add column if not exists requested_variant_id uuid references public.vehicle_variants(id);

-- A drive may be booked before Inventory gives it a car (it still cannot start without one).
do $relax$
declare
  definition text;
begin
  select pg_get_constraintdef(oid) into definition from pg_constraint
  where conrelid = 'public.test_drive_appointments'::regclass and conname = 'test_drive_appointments_schedule_check';
  if position('(stock_unit_id IS NOT NULL)' in definition) = 0 then
    return;
  end if;
  alter table public.test_drive_appointments drop constraint test_drive_appointments_schedule_check;
  execute 'alter table public.test_drive_appointments add constraint test_drive_appointments_schedule_check '
    || replace(definition, '(stock_unit_id IS NOT NULL)',
               '((stock_unit_id IS NOT NULL) OR (status = ANY (ARRAY[''SCHEDULED''::text, ''CANCELLED''::text])))');
end;
$relax$;

-- The scope check only applies once there is a car.
do $patch$
declare
  definition text := pg_get_functiondef('app_private.validate_test_drive_appointment_scope()'::regprocedure);
  old_text text := $o$  if not exists (
    select 1
    from public.stock_units stock_row
    where stock_row.organization_id = new.organization_id
      and stock_row.id = new.stock_unit_id$o$;
  new_text text := $n$  if new.stock_unit_id is not null and not exists (
    select 1
    from public.stock_units stock_row
    where stock_row.organization_id = new.organization_id
      and stock_row.id = new.stock_unit_id$n$;
begin
  if position('new.stock_unit_id is not null and not exists' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'validate_test_drive_appointment_scope anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- A drive without a car cannot start, and its request follows the appointment.
create or replace function app_private.sync_test_drive_car_request()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.status = 'ACTIVE' and new.stock_unit_id is null then
    raise exception using errcode = '23514', message = 'TEST_DRIVE_WAITING_FOR_CAR';
  end if;
  if tg_op = 'UPDATE' and new.stock_unit_id is not null and old.stock_unit_id is null then
    perform app_private.close_inventory_requests(null, new.id, array['TEST_DRIVE_CAR'], 'DONE',
      new.stock_unit_id, 'Fleet car assigned', auth.uid());
  end if;
  if tg_op = 'UPDATE' and new.status = 'CANCELLED' and old.status <> 'CANCELLED' then
    perform app_private.close_inventory_requests(null, new.id, array['TEST_DRIVE_CAR'], 'CANCELLED',
      null, coalesce(new.cancellation_reason, 'Test drive cancelled'), auth.uid());
  end if;
  if tg_op = 'UPDATE' and new.scheduled_at is distinct from old.scheduled_at then
    update public.inventory_requests set due_at = new.scheduled_at, updated_at = now()
    where test_drive_appointment_id = new.id and status in ('PENDING', 'IN_PROCESS');
  end if;
  return new;
end;
$$;
drop trigger if exists test_drive_appointments_car_request on public.test_drive_appointments;
create trigger test_drive_appointments_car_request
before update on public.test_drive_appointments
for each row execute function app_private.sync_test_drive_car_request();

-- create_test_drive: a car is optional when a variant is given; no car opens a request.
do $patch$
declare
  definition text := pg_get_functiondef('public.create_test_drive(uuid, uuid, timestamp with time zone, integer, text, jsonb, jsonb, uuid)'::regprocedure);
  pairs text[][] := array[
    [$o$target_destination jsonb, target_request_id uuid)$o$,
     $n$target_destination jsonb, target_request_id uuid, target_variant_id uuid DEFAULT NULL::uuid)$n$],
    [$o$  if target_request_id is null or target_lead_id is null or target_stock_unit_id is null$o$,
     $n$  if target_request_id is null or target_lead_id is null
    or (target_stock_unit_id is null and target_variant_id is null)$n$],
    [$o$    or normalized_registration !~ '^[A-Z0-9 -]{4,24}$'$o$,
     $n$    or (target_stock_unit_id is not null and normalized_registration !~ '^[A-Z0-9 -]{4,24}$')$n$],
    [$o$    'stock_unit_id', target_stock_unit_id,$o$,
     $n$    'stock_unit_id', target_stock_unit_id,
    'variant_id', target_variant_id,$n$],
    [$o$  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    current_organization_id::text || ':test-drive-stock:' || target_stock_unit_id::text, 0
  ));$o$,
     $n$  if target_stock_unit_id is null then
    if not exists (
      select 1 from public.vehicle_variants variant_row
      where variant_row.id = target_variant_id and variant_row.organization_id = current_organization_id
        and variant_row.active
    ) then raise exception using errcode = '22023', message = 'TEST_DRIVE_VARIANT_INVALID'; end if;
  else
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    current_organization_id::text || ':test-drive-stock:' || target_stock_unit_id::text, 0
  ));$n$],
    [$o$  ) then raise exception using errcode = '23P01', message = 'TEST_DRIVE_VEHICLE_SCHEDULE_CONFLICT'; end if;$o$,
     $n$  ) then raise exception using errcode = '23P01', message = 'TEST_DRIVE_VEHICLE_SCHEDULE_CONFLICT'; end if;
  end if;$n$],
    [$o$    expected_duration_minutes, start_location, vehicle_registration, created_by
  ) values ($o$,
     $n$    expected_duration_minutes, start_location, vehicle_registration, created_by,
    requested_variant_id
  ) values ($n$],
    [$o$    target_start_location, normalized_registration, auth.uid()
  ) returning * into appointment_row;$o$,
     $n$    target_start_location, nullif(normalized_registration, ''), auth.uid(),
    coalesce(target_variant_id, stock_row.variant_id)
  ) returning * into appointment_row;$n$],
    [$o$    lead_row.customer_id, lead_row.id, lead_row.assigned_user_id, 'READY'
  ) returning * into drive_row;$o$,
     $n$    lead_row.customer_id, lead_row.id, lead_row.assigned_user_id, 'READY'
  ) returning * into drive_row;
  if appointment_row.stock_unit_id is null then
    perform app_private.open_inventory_request(current_organization_id, lead_row.branch_id,
      'TEST_DRIVE_CAR', null, appointment_row.id, null, target_scheduled_at,
      'Test-drive car needed', auth.uid());
  end if;$n$],
    [$o$    'status', drive_row.status,
    'replayed', false$o$,
     $n$    'status', drive_row.status,
    'waiting_for_car', appointment_row.stock_unit_id is null,
    'replayed', false$n$]
  ];
  i integer;
begin
  if to_regprocedure('public.create_test_drive(uuid, uuid, timestamp with time zone, integer, text, jsonb, jsonb, uuid, uuid)') is not null then
    return;
  end if;
  for i in 1 .. array_length(pairs, 1) loop
    if position(pairs[i][1] in definition) = 0 then
      raise exception 'create_test_drive anchor % not found', i;
    end if;
    definition := replace(definition, pairs[i][1], pairs[i][2]);
  end loop;
  execute definition;
  drop function public.create_test_drive(uuid, uuid, timestamp with time zone, integer, text, jsonb, jsonb, uuid);
  revoke all on function public.create_test_drive(uuid, uuid, timestamp with time zone, integer, text, jsonb, jsonb, uuid, uuid) from public, anon;
  grant execute on function public.create_test_drive(uuid, uuid, timestamp with time zone, integer, text, jsonb, jsonb, uuid, uuid) to authenticated, service_role;
end;
$patch$;

-- The request queue shows which model the customer wants to drive.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_inventory_request_page(text, text, text, uuid, text, integer, integer, date, date)'::regprocedure);
  old_text text := $o$'status', appointment_row.status, 'customer_name', customer_row.full_name,$o$;
  new_text text := $n$'status', appointment_row.status, 'customer_name', customer_row.full_name,
            'requested_vehicle', (select requested_model.name || ' ' || requested_variant.name
              from public.vehicle_variants requested_variant
              join public.vehicle_models requested_model on requested_model.id = requested_variant.model_id
              where requested_variant.id = appointment_row.requested_variant_id),$n$;
begin
  if position('requested_vehicle' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_inventory_request_page anchor not found: requested vehicle not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- Fleet cars that could take a test-drive request: same branch, ready, papers usable, free in
-- that slot. The requested model is listed first.
create or replace function public.get_fleet_assign_candidates(target_request_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.allocate');
  request_row public.inventory_requests%rowtype;
  appointment_row public.test_drive_appointments%rowtype;
begin
  select * into request_row from public.inventory_requests
  where id = target_request_id and organization_id = organization;
  if not found or request_row.kind <> 'TEST_DRIVE_CAR'
     or not app_private.can_access_branch(organization, request_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'INVENTORY_REQUEST_NOT_FOUND';
  end if;
  select * into appointment_row from public.test_drive_appointments where id = request_row.test_drive_appointment_id;
  return jsonb_build_object(
    'scheduled_at', appointment_row.scheduled_at,
    'duration_minutes', appointment_row.expected_duration_minutes,
    'requested_variant_id', appointment_row.requested_variant_id,
    'candidates', coalesce((
      select jsonb_agg(candidate order by (candidate ->> 'same_model')::boolean desc,
                                          (candidate ->> 'ready')::boolean desc,
                                          candidate ->> 'vehicle')
      from (
        select jsonb_build_object(
          'stock_unit_id', unit_row.id,
          'vehicle', model_row.name || ' ' || variant_row.name,
          'color', unit_row.color,
          'registration_number', fleet_row.registration_number,
          'condition', fleet_row.condition,
          'odometer_km', fleet_row.odometer_km,
          'insurance_expiry', fleet_row.insurance_expiry,
          'puc_expiry', fleet_row.puc_expiry,
          'same_model', variant_row.model_id = (select model_id from public.vehicle_variants where id = appointment_row.requested_variant_id),
          'same_variant', unit_row.variant_id = appointment_row.requested_variant_id,
          'ready', fleet_row.condition = 'READY'
            and fleet_row.registration_number is not null
            and (fleet_row.insurance_expiry is null or fleet_row.insurance_expiry >= appointment_row.scheduled_at::date)
            and (fleet_row.puc_expiry is null or fleet_row.puc_expiry >= appointment_row.scheduled_at::date),
          'blocker', case
            when fleet_row.registration_number is null then 'No registration number recorded'
            when fleet_row.condition <> 'READY' then 'Condition: ' || lower(replace(fleet_row.condition, '_', ' '))
            when fleet_row.insurance_expiry < appointment_row.scheduled_at::date then 'Insurance expired'
            when fleet_row.puc_expiry < appointment_row.scheduled_at::date then 'PUC expired'
            else null end,
          'photo_object_file_id', unit_row.photo_object_file_id,
          'cover_image_id', app_private.vehicle_cover_image_id(model_row.catalog_entry_id)
        ) as candidate
        from public.test_drive_fleet_vehicles fleet_row
        join public.stock_units unit_row on unit_row.id = fleet_row.stock_unit_id
        join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
        join public.vehicle_models model_row on model_row.id = variant_row.model_id
        where fleet_row.organization_id = organization
          and fleet_row.branch_id = request_row.branch_id
          and fleet_row.retired_at is null
          and unit_row.deleted_at is null
          and unit_row.stock_class = 'TEST_DRIVE'
          and not exists (
            select 1 from public.test_drive_appointments other_row
            where other_row.stock_unit_id = unit_row.id
              and other_row.id <> appointment_row.id
              and other_row.status in ('SCHEDULED', 'ACTIVE')
              and other_row.scheduled_at < appointment_row.scheduled_at + make_interval(mins => appointment_row.expected_duration_minutes)
              and other_row.scheduled_at + make_interval(mins => other_row.expected_duration_minutes) > appointment_row.scheduled_at)
      ) candidates), '[]'::jsonb));
end;
$$;

create or replace function public.assign_fleet_car(
  target_request_id uuid, expected_version integer, target_stock_unit_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.allocate');
  request_row public.inventory_requests%rowtype;
  appointment_row public.test_drive_appointments%rowtype;
  fleet_row public.test_drive_fleet_vehicles%rowtype;
begin
  request_row := app_private.lock_inventory_request(target_request_id, expected_version, organization);
  if request_row.kind <> 'TEST_DRIVE_CAR' or request_row.status not in ('PENDING', 'IN_PROCESS') then
    raise exception using errcode = '22023', message = 'INVENTORY_REQUEST_NOT_OPEN';
  end if;
  select * into appointment_row from public.test_drive_appointments
  where id = request_row.test_drive_appointment_id for update;
  if appointment_row.status <> 'SCHEDULED' then
    raise exception using errcode = '22023', message = 'TEST_DRIVE_NOT_SCHEDULED';
  end if;
  select * into fleet_row from public.test_drive_fleet_vehicles
  where stock_unit_id = target_stock_unit_id and organization_id = organization for update;
  if not found or fleet_row.retired_at is not null or fleet_row.branch_id <> request_row.branch_id then
    raise exception using errcode = '22023', message = 'FLEET_CAR_NOT_AVAILABLE';
  end if;
  if fleet_row.registration_number is null then
    raise exception using errcode = '22023', message = 'FLEET_CAR_REGISTRATION_MISSING';
  end if;
  if fleet_row.condition <> 'READY' then
    raise exception using errcode = '22023', message = 'FLEET_CAR_NOT_READY';
  end if;
  if (fleet_row.insurance_expiry is not null and fleet_row.insurance_expiry < appointment_row.scheduled_at::date)
     or (fleet_row.puc_expiry is not null and fleet_row.puc_expiry < appointment_row.scheduled_at::date) then
    raise exception using errcode = '22023', message = 'FLEET_CAR_PAPERS_EXPIRED';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    organization::text || ':test-drive-stock:' || target_stock_unit_id::text, 0));
  if exists (
    select 1 from public.test_drive_appointments other_row
    where other_row.stock_unit_id = target_stock_unit_id and other_row.id <> appointment_row.id
      and other_row.status in ('SCHEDULED', 'ACTIVE')
      and other_row.scheduled_at < appointment_row.scheduled_at + make_interval(mins => appointment_row.expected_duration_minutes)
      and other_row.scheduled_at + make_interval(mins => other_row.expected_duration_minutes) > appointment_row.scheduled_at
  ) then
    raise exception using errcode = '23P01', message = 'TEST_DRIVE_VEHICLE_SCHEDULE_CONFLICT';
  end if;
  -- The appointment trigger closes the request (DONE) once the car is set.
  update public.test_drive_appointments
  set stock_unit_id = target_stock_unit_id,
      vehicle_registration = fleet_row.registration_number,
      version = version + 1, updated_at = now()
  where id = appointment_row.id;
  update public.inventory_requests set claimed_by = coalesce(claimed_by, auth.uid()),
    claimed_at = coalesce(claimed_at, now())
  where id = request_row.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'inventory.fleet_car_assigned', 'test_drive_appointment',
    appointment_row.id::text, request_row.branch_id,
    jsonb_build_object('request_id', request_row.id, 'stock_unit_id', target_stock_unit_id,
      'registration_number', fleet_row.registration_number));
  return jsonb_build_object('appointment_id', appointment_row.id, 'stock_unit_id', target_stock_unit_id,
    'registration_number', fleet_row.registration_number);
end;
$$;

-- The Test-Drive Fleet page.
create or replace function public.get_test_drive_fleet_page(
  target_view text default 'ACTIVE',
  target_branch_id uuid default null,
  target_search text default null,
  page_number integer default 1,
  page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
  view_key text := upper(coalesce(target_view, 'ACTIVE'));
  search_text text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if view_key not in ('ACTIVE', 'READY', 'ATTENTION', 'ON_DRIVE', 'RETIRED') then
    raise exception using errcode = '22023', message = 'INVALID_FLEET_VIEW';
  end if;
  if page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGINATION';
  end if;
  if target_branch_id is not null and not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  with accessible as materialized (
    select branch_row.id from public.branches branch_row
    where branch_row.organization_id = organization and branch_row.deleted_at is null
      and (target_branch_id is null or branch_row.id = target_branch_id)
      and app_private.can_access_branch(organization, branch_row.id)
  ), fleet as materialized (
    select fleet_row.*, unit_row.vin, unit_row.color, unit_row.status as unit_status,
      unit_row.photo_object_file_id, branch_row.name as branch_name,
      model_row.name || ' ' || variant_row.name as vehicle,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
      (fleet_row.insurance_expiry is not null and fleet_row.insurance_expiry < current_date + 30) as insurance_due,
      (fleet_row.puc_expiry is not null and fleet_row.puc_expiry < current_date + 30) as puc_due,
      (fleet_row.next_service_date < current_date + 14
        or (fleet_row.next_service_km is not null and fleet_row.odometer_km >= fleet_row.next_service_km - 500)) as service_due,
      (fleet_row.registration_number is null or fleet_row.insurance_expiry is null or fleet_row.puc_expiry is null) as papers_missing,
      exists (select 1 from public.test_drive_appointments drive_row
              where drive_row.stock_unit_id = fleet_row.stock_unit_id and drive_row.status = 'ACTIVE') as on_drive,
      (select count(*) from public.test_drive_appointments drive_row
       where drive_row.stock_unit_id = fleet_row.stock_unit_id and drive_row.status in ('ACTIVE', 'COMPLETED')
         and drive_row.scheduled_at >= now() - interval '30 days') as drives_30d,
      (select min(drive_row.scheduled_at) from public.test_drive_appointments drive_row
       where drive_row.stock_unit_id = fleet_row.stock_unit_id and drive_row.status = 'SCHEDULED'
         and drive_row.scheduled_at >= now()) as next_drive_at
    from public.test_drive_fleet_vehicles fleet_row
    join accessible on accessible.id = fleet_row.branch_id
    join public.stock_units unit_row on unit_row.id = fleet_row.stock_unit_id and unit_row.deleted_at is null
    join public.branches branch_row on branch_row.id = fleet_row.branch_id
    join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
    join public.vehicle_models model_row on model_row.id = variant_row.model_id
    where fleet_row.organization_id = organization
  ), filtered as materialized (
    select * from fleet
    where (case view_key
            when 'RETIRED' then retired_at is not null
            when 'READY' then retired_at is null and condition = 'READY' and not papers_missing
                              and not insurance_due and not puc_due
            when 'ATTENTION' then retired_at is null and (condition <> 'READY' or papers_missing
                              or insurance_due or puc_due or service_due)
            when 'ON_DRIVE' then retired_at is null and on_drive
            else retired_at is null end)
      and (search_text is null or vehicle ilike '%' || search_text || '%'
           or coalesce(registration_number, '') ilike '%' || search_text || '%'
           or vin ilike '%' || search_text || '%')
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'can_edit', app_private.has_permission(organization, 'inventory.update'),
    'is_lead', app_private.is_inventory_lead(organization),
    'kpis', jsonb_build_object(
      'total', (select count(*) from fleet where retired_at is null),
      'ready', (select count(*) from fleet where retired_at is null and condition = 'READY'
                and not papers_missing and not insurance_due and not puc_due),
      'attention', (select count(*) from fleet where retired_at is null and (condition <> 'READY'
                    or papers_missing or insurance_due or puc_due or service_due)),
      'on_drive', (select count(*) from fleet where retired_at is null and on_drive),
      'papers_due', (select count(*) from fleet where retired_at is null and (insurance_due or puc_due)),
      'service_due', (select count(*) from fleet where retired_at is null and service_due),
      'drives_today', (select count(*) from public.test_drive_appointments drive_row
        join fleet on fleet.stock_unit_id = drive_row.stock_unit_id
        where drive_row.status in ('SCHEDULED', 'ACTIVE', 'COMPLETED')
          and (drive_row.scheduled_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date),
      'retired', (select count(*) from fleet where retired_at is not null)),
    'rows', coalesce((
      select jsonb_agg(to_jsonb(page_row) - 'organization_id' - 'added_by' - 'retired_by' order by page_row.vehicle, page_row.registration_number)
      from (select * from filtered order by vehicle, registration_number nulls last, stock_unit_id
            limit page_size offset (page_number - 1) * page_size) page_row), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

create or replace function public.update_test_drive_fleet_vehicle(
  target_stock_unit_id uuid, expected_version integer, target_fields jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.update');
  fleet_row public.test_drive_fleet_vehicles%rowtype;
  allowed text[] := array['registration_number', 'registration_date', 'insurance_policy_number',
    'insurance_expiry', 'puc_expiry', 'odometer_km', 'fuel_level', 'condition', 'last_service_at',
    'next_service_date', 'next_service_km', 'key_location', 'notes'];
  unknown text;
  registration text;
begin
  select key into unknown from jsonb_object_keys(coalesce(target_fields, '{}'::jsonb)) key
  where key <> all(allowed) limit 1;
  if unknown is not null then
    raise exception using errcode = '22023', message = 'FLEET_FIELD_NOT_ALLOWED';
  end if;
  select * into fleet_row from public.test_drive_fleet_vehicles
  where stock_unit_id = target_stock_unit_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, fleet_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'FLEET_CAR_NOT_FOUND';
  end if;
  if fleet_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'FLEET_CAR_VERSION_CONFLICT';
  end if;
  if fleet_row.retired_at is not null then
    raise exception using errcode = '22023', message = 'FLEET_CAR_RETIRED';
  end if;
  registration := case when target_fields ? 'registration_number'
    then nullif(upper(regexp_replace(btrim(target_fields ->> 'registration_number'), '\s+', ' ', 'g')), '')
    else fleet_row.registration_number end;
  if registration is not null and registration !~ '^[A-Z0-9 -]{4,24}$' then
    raise exception using errcode = '22023', message = 'FLEET_REGISTRATION_INVALID';
  end if;
  if registration is not null and exists (
    select 1 from public.test_drive_fleet_vehicles other_row
    where other_row.organization_id = organization and other_row.stock_unit_id <> target_stock_unit_id
      and upper(other_row.registration_number) = registration and other_row.retired_at is null
  ) then
    raise exception using errcode = '23505', message = 'FLEET_REGISTRATION_TAKEN';
  end if;
  if (target_fields ? 'odometer_km') and (target_fields ->> 'odometer_km')::integer < coalesce(fleet_row.odometer_km, 0) then
    raise exception using errcode = '22023', message = 'FLEET_ODOMETER_BACKWARDS';
  end if;
  update public.test_drive_fleet_vehicles set
    registration_number = registration,
    registration_date = case when target_fields ? 'registration_date' then nullif(target_fields ->> 'registration_date', '')::date else registration_date end,
    insurance_policy_number = case when target_fields ? 'insurance_policy_number' then nullif(btrim(target_fields ->> 'insurance_policy_number'), '') else insurance_policy_number end,
    insurance_expiry = case when target_fields ? 'insurance_expiry' then nullif(target_fields ->> 'insurance_expiry', '')::date else insurance_expiry end,
    puc_expiry = case when target_fields ? 'puc_expiry' then nullif(target_fields ->> 'puc_expiry', '')::date else puc_expiry end,
    odometer_km = case when target_fields ? 'odometer_km' then (target_fields ->> 'odometer_km')::integer else odometer_km end,
    fuel_level = case when target_fields ? 'fuel_level' then nullif(target_fields ->> 'fuel_level', '') else fuel_level end,
    condition = case when target_fields ? 'condition' then coalesce(nullif(target_fields ->> 'condition', ''), condition) else condition end,
    last_service_at = case when target_fields ? 'last_service_at' then nullif(target_fields ->> 'last_service_at', '')::date else last_service_at end,
    next_service_date = case when target_fields ? 'next_service_date' then nullif(target_fields ->> 'next_service_date', '')::date else next_service_date end,
    next_service_km = case when target_fields ? 'next_service_km' then nullif(target_fields ->> 'next_service_km', '')::integer else next_service_km end,
    key_location = case when target_fields ? 'key_location' then nullif(btrim(target_fields ->> 'key_location'), '') else key_location end,
    notes = case when target_fields ? 'notes' then nullif(btrim(target_fields ->> 'notes'), '') else notes end,
    version = version + 1, updated_at = now()
  where stock_unit_id = target_stock_unit_id
  returning * into fleet_row;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'inventory.fleet_car_updated', 'stock_unit', target_stock_unit_id::text,
    fleet_row.branch_id, jsonb_build_object('fields', (select jsonb_agg(key) from jsonb_object_keys(target_fields) key)));
  return jsonb_build_object('stock_unit_id', fleet_row.stock_unit_id, 'version', fleet_row.version);
end;
$$;

-- Manager only: a free sales car becomes a demo car (it leaves sales stock).
create or replace function public.move_stock_unit_to_fleet(
  target_stock_unit_id uuid, target_registration_number text, target_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.update');
  unit_row public.stock_units%rowtype;
  registration text := nullif(upper(regexp_replace(btrim(coalesce(target_registration_number, '')), '\s+', ' ', 'g')), '');
begin
  if not app_private.is_inventory_lead(organization) then
    raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
  end if;
  if char_length(btrim(coalesce(target_reason, ''))) < 5 then
    raise exception using errcode = '22023', message = 'FLEET_REASON_REQUIRED';
  end if;
  if registration is not null and registration !~ '^[A-Z0-9 -]{4,24}$' then
    raise exception using errcode = '22023', message = 'FLEET_REGISTRATION_INVALID';
  end if;
  select * into unit_row from public.stock_units
  where id = target_stock_unit_id and organization_id = organization and deleted_at is null for update;
  if not found or not app_private.can_access_branch(organization, unit_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'STOCK_UNIT_NOT_FOUND';
  end if;
  if unit_row.stock_class <> 'SALE' or unit_row.status <> 'AVAILABLE' then
    raise exception using errcode = '22023', message = 'ONLY_FREE_SALES_CAR_CAN_JOIN_FLEET';
  end if;
  update public.stock_units set stock_class = 'TEST_DRIVE', version = version + 1, updated_at = now()
  where id = unit_row.id;
  insert into public.test_drive_fleet_vehicles (stock_unit_id, organization_id, branch_id,
    registration_number, condition, added_by)
  values (unit_row.id, organization, unit_row.branch_id, registration, 'READY', auth.uid())
  on conflict (stock_unit_id) do update set retired_at = null, retired_by = null, retire_reason = null,
    registration_number = coalesce(excluded.registration_number, public.test_drive_fleet_vehicles.registration_number),
    branch_id = excluded.branch_id, version = public.test_drive_fleet_vehicles.version + 1, updated_at = now();
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'inventory.fleet_car_added', 'stock_unit', unit_row.id::text,
    unit_row.branch_id, jsonb_build_object('reason', btrim(target_reason), 'vin', unit_row.vin));
  return jsonb_build_object('stock_unit_id', unit_row.id);
end;
$$;

-- Manager only: a demo car leaves the fleet, either kept aside or returned to sales stock.
create or replace function public.retire_fleet_vehicle(
  target_stock_unit_id uuid, expected_version integer, target_reason text, target_back_to_sales boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.update');
  fleet_row public.test_drive_fleet_vehicles%rowtype;
begin
  if not app_private.is_inventory_lead(organization) then
    raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
  end if;
  if char_length(btrim(coalesce(target_reason, ''))) < 5 then
    raise exception using errcode = '22023', message = 'FLEET_REASON_REQUIRED';
  end if;
  select * into fleet_row from public.test_drive_fleet_vehicles
  where stock_unit_id = target_stock_unit_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, fleet_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'FLEET_CAR_NOT_FOUND';
  end if;
  if fleet_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'FLEET_CAR_VERSION_CONFLICT';
  end if;
  if exists (select 1 from public.test_drive_appointments drive_row
             where drive_row.stock_unit_id = target_stock_unit_id and drive_row.status in ('SCHEDULED', 'ACTIVE')) then
    raise exception using errcode = '22023', message = 'FLEET_CAR_HAS_DRIVES';
  end if;
  update public.test_drive_fleet_vehicles set retired_at = now(), retired_by = auth.uid(),
    retire_reason = btrim(target_reason), version = version + 1, updated_at = now()
  where stock_unit_id = target_stock_unit_id;
  if target_back_to_sales then
    update public.stock_units set stock_class = 'SALE', version = version + 1, updated_at = now()
    where id = target_stock_unit_id;
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'inventory.fleet_car_retired', 'stock_unit', target_stock_unit_id::text,
    fleet_row.branch_id, jsonb_build_object('reason', btrim(target_reason), 'back_to_sales', target_back_to_sales));
  return jsonb_build_object('stock_unit_id', target_stock_unit_id, 'back_to_sales', target_back_to_sales);
end;
$$;

revoke all on function public.get_fleet_assign_candidates(uuid) from public, anon;
revoke all on function public.assign_fleet_car(uuid, integer, uuid) from public, anon;
revoke all on function public.get_test_drive_fleet_page(text, uuid, text, integer, integer) from public, anon;
revoke all on function public.update_test_drive_fleet_vehicle(uuid, integer, jsonb) from public, anon;
revoke all on function public.move_stock_unit_to_fleet(uuid, text, text) from public, anon;
revoke all on function public.retire_fleet_vehicle(uuid, integer, text, boolean) from public, anon;
grant execute on function public.get_fleet_assign_candidates(uuid) to authenticated;
grant execute on function public.assign_fleet_car(uuid, integer, uuid) to authenticated;
grant execute on function public.get_test_drive_fleet_page(text, uuid, text, integer, integer) to authenticated;
grant execute on function public.update_test_drive_fleet_vehicle(uuid, integer, jsonb) to authenticated;
grant execute on function public.move_stock_unit_to_fleet(uuid, text, text) to authenticated;
grant execute on function public.retire_fleet_vehicle(uuid, integer, text, boolean) to authenticated;
