-- "Pick a car for this booking" (AGENTS.md §54.7 §12): starting from a waiting booking, list
-- the free cars that fit it, best match first.
--   * same branch, same variant, same colour (or the booking has no colour): allocatable
--   * same branch, same variant, other colour: allocatable, flagged so the consultant checks
--   * another branch: shown, but needs a transfer first (allocation is same-branch only)
-- Cars with a scheduled or active test drive and cars on hold are never offered.
-- Needs inventory.view; allocating itself still goes through allocate_stock_unit.

create or replace function public.get_booking_allocation_candidates(target_booking_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid;
  booking_record public.bookings%rowtype;
  today date := timezone('Asia/Kolkata', now())::date;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  select profile_row.organization_id into current_organization_id
  from public.profiles profile_row
  where profile_row.id = auth.uid() and profile_row.active and profile_row.deleted_at is null;
  if current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'inventory.view')
  then
    raise exception using errcode = '42501', message = 'INVENTORY_VIEW_REQUIRED';
  end if;
  select * into booking_record from public.bookings
  where id = target_booking_id and organization_id = current_organization_id and deleted_at is null;
  if not found or not app_private.can_access_branch(current_organization_id, booking_record.branch_id) then
    raise exception using errcode = 'P0002', message = 'BOOKING_NOT_FOUND';
  end if;

  return jsonb_build_object(
    'booking', (
      select jsonb_build_object(
        'id', booking_record.id,
        'booking_number', booking_record.booking_number,
        'status', booking_record.status,
        'branch_id', booking_record.branch_id,
        'branch_name', (select name from public.branches where id = booking_record.branch_id),
        'customer_name', (select full_name from public.customers where id = booking_record.customer_id),
        'variant_id', booking_record.variant_id,
        'vehicle', (select model_row.name || ' ' || variant_row.name
                    from public.vehicle_variants variant_row
                    join public.vehicle_models model_row on model_row.id = variant_row.model_id
                    where variant_row.id = booking_record.variant_id),
        'color', booking_record.color,
        'expected_delivery_date', booking_record.expected_delivery_date,
        'has_car', exists (
          select 1 from public.stock_allocations allocation_row
          where allocation_row.booking_id = booking_record.id
            and allocation_row.status in ('RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY', 'DELIVERED'))
      )
    ),
    'candidates', coalesce((
      select jsonb_agg(to_jsonb(candidate) order by candidate.rank, candidate.days_in_stock desc, candidate.vin)
      from (
        select unit_row.id, unit_row.vin, unit_row.color, unit_row.version, unit_row.branch_id,
          branch_row.name as branch_name,
          greatest(0, today - timezone('Asia/Kolkata', coalesce(unit_row.received_at, unit_row.created_at))::date) as days_in_stock,
          unit_row.branch_id = booking_record.branch_id as same_branch,
          (booking_record.color is null or lower(unit_row.color) = lower(booking_record.color)) as colour_match,
          case
            when unit_row.branch_id = booking_record.branch_id
             and (booking_record.color is null or lower(unit_row.color) = lower(booking_record.color)) then 1
            when unit_row.branch_id = booking_record.branch_id then 2
            else 3
          end as rank
        from public.stock_units unit_row
        join public.branches branch_row on branch_row.id = unit_row.branch_id and branch_row.deleted_at is null
        where unit_row.organization_id = current_organization_id
          and unit_row.deleted_at is null
          and unit_row.status = 'AVAILABLE'
          and booking_record.variant_id is not null
          and unit_row.variant_id = booking_record.variant_id
          and app_private.can_access_branch(current_organization_id, unit_row.branch_id)
          and not exists (
            select 1 from public.test_drive_appointments appointment_row
            where appointment_row.organization_id = unit_row.organization_id
              and appointment_row.stock_unit_id = unit_row.id
              and appointment_row.status in ('SCHEDULED', 'ACTIVE'))
        order by rank, days_in_stock desc
        limit 25
      ) candidate
    ), '[]'::jsonb),
    -- The oldest matching car first within a rank: allocating it keeps ageing down.
    'note', 'Within each group the oldest car comes first.'
  );
end;
$$;
revoke all on function public.get_booking_allocation_candidates(uuid) from public, anon;
grant execute on function public.get_booking_allocation_candidates(uuid) to authenticated;
