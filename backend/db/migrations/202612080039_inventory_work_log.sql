-- My Performance, fuller: the closed requests behind the numbers, and a per-kind breakdown.
--   get_inventory_work_log(from, to, user, page, size)
--     rows:    every request a person closed in the period (or, with no person, everyone the
--              caller may see), with car, booking, customer, time taken, on time or late, and
--              the reason when it failed;
--     by_kind: taken / done / failed / late / average hours per request kind.
-- An executive sees only their own work; the Inventory Manager may pass anyone (same rule as
-- get_inventory_work_performance). "On time" means closed by the due date plus one day, the
-- same definition the performance totals use.

create or replace function public.get_inventory_work_log(
  target_from date,
  target_to date,
  target_user_id uuid default null,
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
  lead boolean := app_private.is_inventory_lead(organization);
  person uuid := case when lead then target_user_id else auth.uid() end;
  range_start timestamptz := (target_from::timestamp at time zone 'Asia/Kolkata');
  range_end timestamptz := ((target_to + 1)::timestamp at time zone 'Asia/Kolkata');
  branch_ids uuid[];
  result jsonb;
begin
  if target_from is null or target_to is null or target_to < target_from or target_to - target_from > 366 then
    raise exception using errcode = '22023', message = 'INVALID_DATE_RANGE';
  end if;
  if target_user_id is not null and target_user_id <> auth.uid() and not lead then
    raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
  end if;
  if page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGINATION';
  end if;

  select coalesce(array_agg(branch_row.id), array[]::uuid[]) into branch_ids
  from public.branches branch_row
  where branch_row.organization_id = organization
    and app_private.can_access_branch(organization, branch_row.id);

  with requests as materialized (
    select request_row.*,
      coalesce(booking_row.expected_delivery_date::timestamptz, appointment_row.scheduled_at, request_row.due_at) as due,
      booking_row.booking_number, customer_row.full_name as customer_name,
      coalesce(model_row.name || ' ' || variant_row.name, '') as vehicle,
      unit_row.vin, closer.full_name as closed_by_name
    from public.inventory_requests request_row
    left join public.bookings booking_row on booking_row.id = request_row.booking_id
    left join public.test_drive_appointments appointment_row on appointment_row.id = request_row.test_drive_appointment_id
    left join public.customers customer_row on customer_row.id = coalesce(booking_row.customer_id, appointment_row.customer_id)
    left join public.vehicle_variants variant_row on variant_row.id = coalesce(booking_row.variant_id, appointment_row.requested_variant_id)
    left join public.vehicle_models model_row on model_row.id = variant_row.model_id
    left join public.stock_units unit_row on unit_row.id = request_row.stock_unit_id
    left join public.profiles closer on closer.id = request_row.closed_by
    where request_row.organization_id = organization
      and request_row.branch_id = any(branch_ids)
      and ((request_row.closed_at >= range_start and request_row.closed_at < range_end)
           or (request_row.claimed_at >= range_start and request_row.claimed_at < range_end))
  ), closed as materialized (
    select requests.*,
      round((extract(epoch from closed_at - coalesce(claimed_at, created_at)) / 3600)::numeric, 1) as hours,
      (status = 'DONE' and (due is null or closed_at <= due + interval '1 day')) as on_time
    from requests
    where status in ('DONE', 'FAILED', 'CANCELLED')
      and closed_at >= range_start and closed_at < range_end
      and (person is null or closed_by = person)
  ), taken as (
    select kind, count(*) as taken from requests
    where claimed_at >= range_start and claimed_at < range_end and (person is null or claimed_by = person)
    group by kind
  )
  select jsonb_build_object(
    'total', (select count(*) from closed),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', page_row.id, 'kind', page_row.kind, 'status', page_row.status,
        'booking_number', page_row.booking_number, 'customer_name', page_row.customer_name,
        'vehicle', nullif(page_row.vehicle, ''), 'vin', page_row.vin,
        'raised_at', page_row.created_at, 'taken_at', page_row.claimed_at, 'closed_at', page_row.closed_at,
        'due', page_row.due, 'hours', page_row.hours, 'on_time', page_row.on_time,
        'note', page_row.outcome_note, 'closed_by_name', page_row.closed_by_name)
        order by page_row.closed_at desc, page_row.id)
      from (select * from closed order by closed_at desc, id
            limit page_size offset (page_number - 1) * page_size) page_row), '[]'::jsonb),
    'by_kind', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', kinds.kind,
        'taken', coalesce((select taken from taken where taken.kind = kinds.kind), 0),
        'done', (select count(*) from closed where closed.kind = kinds.kind and status = 'DONE'),
        'failed', (select count(*) from closed where closed.kind = kinds.kind and status = 'FAILED'),
        'late', (select count(*) from closed where closed.kind = kinds.kind and status = 'DONE' and not on_time),
        'avg_hours', (select round(avg(hours), 1) from closed where closed.kind = kinds.kind and status = 'DONE'))
        order by kinds.kind)
      from (select distinct kind from closed union select kind from taken) kinds), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

revoke all on function public.get_inventory_work_log(date, date, uuid, integer, integer) from public, anon;
grant execute on function public.get_inventory_work_log(date, date, uuid, integer, integer) to authenticated;
