-- Stock orders tell people what is happening (owner request 2026-12-09).
--
-- * The Sales Consultant who owns the booking hears when their customer's car is ordered,
--   dispatched, given a new date, arrives or is cancelled. The notification opens the lead.
-- * On the expected date the person who placed the order (and whoever took the booking
--   request, if someone else) is asked "has it arrived?"; if it is still not marked arrived two
--   days later, they are asked once more. crm-worker calls queue_stock_order_reminders.

create or replace function app_private.stock_order_label(order_row public.stock_orders)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case when order_row.quantity > 1 then order_row.quantity || ' × ' else '' end
    || coalesce(model_row.name || ' ' || variant_row.name, 'car')
    || coalesce(' (' || order_row.color || ')', '')
  from (select 1) one
  left join public.vehicle_variants variant_row on variant_row.id = order_row.variant_id
  left join public.vehicle_models model_row on model_row.id = variant_row.model_id;
$$;

create or replace function app_private.notify_stock_order_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  booking_row public.bookings%rowtype;
  label text := app_private.stock_order_label(new);
  title text;
  body text;
  stage text;
begin
  if new.booking_id is null then
    return new;
  end if;
  select * into booking_row from public.bookings where id = new.booking_id;
  if not found or booking_row.assigned_user_id is null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    stage := 'ordered';
    title := 'Car ordered for ' || booking_row.booking_number;
    body := label || ' is ordered (' || new.order_number || '), expected '
      || to_char(new.expected_at, 'DD Mon') || '. You can tell the customer.';
  elsif new.status is distinct from old.status and new.status = 'DISPATCHED' then
    stage := 'dispatched';
    title := 'Car on the way for ' || booking_row.booking_number;
    body := label || ' is dispatched' || coalesce(' with ' || new.transporter, '')
      || ', expected ' || to_char(new.expected_at, 'DD Mon') || '.';
  elsif new.status is distinct from old.status and new.status = 'ARRIVED' then
    stage := 'arrived';
    title := 'Car arrived for ' || booking_row.booking_number;
    body := label || ' has reached the showroom and is allocated to your customer.';
  elsif new.status is distinct from old.status and new.status = 'CANCELLED' then
    stage := 'cancelled';
    title := 'Car order cancelled for ' || booking_row.booking_number;
    body := new.order_number || ' was cancelled' || coalesce(': ' || new.cancel_reason, '.')
      || ' Inventory will find another car.';
  elsif new.expected_at is distinct from old.expected_at and new.status in ('ORDERED', 'DISPATCHED') then
    stage := 'date:' || new.expected_at;
    title := 'New date for ' || booking_row.booking_number;
    body := label || ' is now expected ' || to_char(new.expected_at, 'DD Mon')
      || ' (was ' || to_char(old.expected_at, 'DD Mon') || ').';
  else
    return new;
  end if;

  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
  select new.organization_id, profile_row.id, 'stock_order.' || split_part(stage, ':', 1), title, body,
    case when booking_row.lead_id is not null then 'lead' end, booking_row.lead_id,
    'stock_order:' || new.id || ':' || stage
  from public.profiles profile_row
  where profile_row.id = booking_row.assigned_user_id
    and profile_row.active and profile_row.deleted_at is null
    and profile_row.id is distinct from auth.uid()
  on conflict do nothing;
  return new;
end;
$$;

drop trigger if exists stock_orders_notify on public.stock_orders;
create trigger stock_orders_notify
after insert or update of status, expected_at on public.stock_orders
for each row execute function app_private.notify_stock_order_change();

-- Due today, or two days late and still not arrived: ask the person who ordered it (and the
-- person working the booking request). One reminder per order, date and stage.
create or replace function public.queue_stock_order_reminders(target_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  today date := (target_now at time zone 'Asia/Kolkata')::date;
  queued integer;
begin
  if (target_now at time zone 'Asia/Kolkata')::time < time '09:00' then
    return 0;
  end if;

  with due as (
    select order_row.*,
      case when order_row.expected_at = today then 'due' else 'late' end as stage,
      app_private.stock_order_label(order_row) as label,
      branch_row.name as branch_name,
      booking_row.booking_number
    from public.stock_orders order_row
    join public.branches branch_row on branch_row.id = order_row.branch_id
    left join public.bookings booking_row on booking_row.id = order_row.booking_id
    where order_row.status in ('ORDERED', 'DISPATCHED')
      and (order_row.expected_at = today or order_row.expected_at = today - 2)
  ), people as (
    select due.id as order_id, due.organization_id, due.ordered_by as user_id from due
    union
    select due.id, due.organization_id, request_row.claimed_by
    from due
    join public.inventory_requests request_row
      on request_row.booking_id = due.booking_id and request_row.kind = 'BOOKING_CAR'
     and request_row.status in ('PENDING', 'IN_PROCESS') and request_row.claimed_by is not null
  ), inserted as (
    insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
    select due.organization_id, people.user_id, 'stock_order.' || due.stage,
      case when due.stage = 'due' then due.order_number || ' is due today. Has it arrived?'
           else due.order_number || ' is 2 days late. Has it arrived?' end,
      due.label || ' for ' || due.branch_name || coalesce(' (' || due.booking_number || ')', '')
        || case when due.status = 'DISPATCHED' then ', dispatched' || coalesce(' with ' || due.transporter, '') else '' end
        || '. Mark it arrived, or change the expected date.',
      'stock_order', due.id,
      'stock_order_reminder:' || due.id || ':' || due.expected_at || ':' || due.stage
    from due
    join people on people.order_id = due.id
    join public.profiles profile_row on profile_row.id = people.user_id
      and profile_row.active and profile_row.deleted_at is null
    on conflict do nothing
    returning 1
  )
  select count(*) into queued from inserted;
  return queued;
end;
$$;

revoke all on function public.queue_stock_order_reminders(timestamptz) from public, anon, authenticated;
grant execute on function public.queue_stock_order_reminders(timestamptz) to service_role;
revoke all on function app_private.stock_order_label(public.stock_orders) from public, anon, authenticated;
revoke all on function app_private.notify_stock_order_change() from public, anon, authenticated;
