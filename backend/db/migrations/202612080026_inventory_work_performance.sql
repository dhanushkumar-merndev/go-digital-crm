-- Inventory My Performance (AGENTS.md §54.7, Inventory plan step 9). One call per date range:
--   * people: one row per inventory person in scope (the inventory lead sees everyone; an executive
--     sees only themselves) with requests taken / done / failed, average take-to-done hours,
--     done on time (before the delivery or drive date), replacements, releases, cars received,
--     transfers dispatched / received, accessories fitted, fleet cars assigned and orders placed.
--   * team: the same totals for the rows returned.
--   * daily: requests done per day; by_kind: requests done by kind.
-- IST dates, both ends inclusive.

create or replace function public.get_inventory_work_performance(
  target_from date, target_to date, target_user_id uuid default null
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
  range_start timestamptz := (target_from::timestamp at time zone 'Asia/Kolkata');
  range_end timestamptz := ((target_to + 1)::timestamp at time zone 'Asia/Kolkata');
  result jsonb;
begin
  if target_from is null or target_to is null or target_to < target_from or target_to - target_from > 366 then
    raise exception using errcode = '22023', message = 'INVALID_DATE_RANGE';
  end if;
  if target_user_id is not null and target_user_id <> auth.uid() and not lead then
    raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
  end if;
  with people as materialized (
    select profile_row.id, profile_row.full_name,
      (select role_row.name from public.user_role_assignments assignment_row
       join public.roles role_row on role_row.id = assignment_row.role_id
       where assignment_row.user_id = profile_row.id and assignment_row.active
       order by role_row.authority_level desc nulls last limit 1) as role_name
    from public.profiles profile_row
    where profile_row.organization_id = organization and profile_row.deleted_at is null
      and (case when target_user_id is not null then profile_row.id = target_user_id
                when lead then exists (
                  select 1 from public.user_role_assignments assignment_row
                  join public.roles role_row on role_row.id = assignment_row.role_id
                  where assignment_row.user_id = profile_row.id and assignment_row.active
                    and role_row.role_key in ('inventory_manager', 'inventory_executive'))
                else profile_row.id = auth.uid() end)
  ), requests as materialized (
    select request_row.*,
      coalesce(booking_row.expected_delivery_date::timestamptz, appointment_row.scheduled_at, request_row.due_at) as due
    from public.inventory_requests request_row
    left join public.bookings booking_row on booking_row.id = request_row.booking_id
    left join public.test_drive_appointments appointment_row on appointment_row.id = request_row.test_drive_appointment_id
    where request_row.organization_id = organization
      and app_private.can_access_branch(organization, request_row.branch_id)
  ), audits as materialized (
    select audit_row.actor_id, audit_row.action, audit_row.created_at
    from public.audit_logs audit_row
    where audit_row.organization_id = organization
      and audit_row.created_at >= range_start and audit_row.created_at < range_end
      and audit_row.actor_id in (select id from people)
      and (audit_row.action like 'inventory%' or audit_row.action like 'stock_%' or audit_row.action like 'accessory.%')
  ), per_person as materialized (
    select people.id as user_id, people.full_name as name, people.role_name,
      (select count(*) from requests where claimed_by = people.id and claimed_at >= range_start and claimed_at < range_end) as taken,
      (select count(*) from requests where closed_by = people.id and status = 'DONE' and closed_at >= range_start and closed_at < range_end) as done,
      (select count(*) from requests where closed_by = people.id and status = 'DONE' and closed_at >= range_start and closed_at < range_end
         and (due is null or closed_at <= due + interval '1 day')) as on_time,
      (select count(*) from requests where closed_by = people.id and status = 'FAILED' and closed_at >= range_start and closed_at < range_end) as failed,
      (select round((avg(extract(epoch from closed_at - claimed_at)) / 3600)::numeric, 1) from requests
       where closed_by = people.id and status = 'DONE' and claimed_at is not null
         and closed_at >= range_start and closed_at < range_end) as avg_hours,
      (select count(*) from requests where claimed_by = people.id and status in ('PENDING', 'IN_PROCESS')) as open_now,
      (select count(*) from audits where actor_id = people.id and action = 'inventory.allocation_replaced') as replacements,
      (select count(*) from audits where actor_id = people.id and action = 'inventory.allocation_released') as releases,
      (select count(*) from audits where actor_id = people.id and action = 'inventory.stock_allocated') as allocations,
      (select count(*) from audits where actor_id = people.id and action in ('inventory.stock_created', 'stock_order.received')) as cars_received,
      (select count(*) from audits where actor_id = people.id and action in ('stock_transfer.sent', 'stock_transfer.dispatch')) as transfers_sent,
      (select count(*) from audits where actor_id = people.id and action = 'stock_transfer.receive') as transfers_received,
      (select count(*) from audits where actor_id = people.id and action = 'accessory.fit') as accessories_fitted,
      (select count(*) from audits where actor_id = people.id and action = 'inventory.fleet_car_assigned') as fleet_assigned,
      (select count(*) from audits where actor_id = people.id and action = 'stock_order.created') as orders_placed
    from people
  )
  select jsonb_build_object(
    'is_lead', lead,
    'people', coalesce((select jsonb_agg(to_jsonb(per_person) order by per_person.done desc, per_person.name) from per_person), '[]'::jsonb),
    'team', (select jsonb_build_object(
      'taken', coalesce(sum(taken), 0), 'done', coalesce(sum(done), 0), 'on_time', coalesce(sum(on_time), 0),
      'failed', coalesce(sum(failed), 0), 'open_now', coalesce(sum(open_now), 0),
      'avg_hours', (select round((avg(extract(epoch from closed_at - claimed_at)) / 3600)::numeric, 1) from requests
                    where closed_by in (select id from people) and status = 'DONE' and claimed_at is not null
                      and closed_at >= range_start and closed_at < range_end),
      'replacements', coalesce(sum(replacements), 0), 'releases', coalesce(sum(releases), 0),
      'allocations', coalesce(sum(allocations), 0), 'cars_received', coalesce(sum(cars_received), 0),
      'transfers_sent', coalesce(sum(transfers_sent), 0), 'transfers_received', coalesce(sum(transfers_received), 0),
      'accessories_fitted', coalesce(sum(accessories_fitted), 0), 'fleet_assigned', coalesce(sum(fleet_assigned), 0),
      'orders_placed', coalesce(sum(orders_placed), 0)) from per_person),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', day, 'done', done, 'taken', taken) order by day)
      from (
        select day::date as day,
          (select count(*) from requests where closed_by in (select id from people) and status = 'DONE'
             and (closed_at at time zone 'Asia/Kolkata')::date = day::date) as done,
          (select count(*) from requests where claimed_by in (select id from people)
             and (claimed_at at time zone 'Asia/Kolkata')::date = day::date) as taken
        from generate_series(target_from, target_to, interval '1 day') day) series), '[]'::jsonb),
    'by_kind', coalesce((
      select jsonb_agg(jsonb_build_object('kind', kind, 'done', done) order by done desc)
      from (select kind, count(*) as done from requests
            where closed_by in (select id from people) and status = 'DONE'
              and closed_at >= range_start and closed_at < range_end group by kind) kinds), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_inventory_work_performance(date, date, uuid) from public, anon;
grant execute on function public.get_inventory_work_performance(date, date, uuid) to authenticated;
