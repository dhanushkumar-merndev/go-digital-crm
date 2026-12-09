-- Stock order notifications (migration 202612090048). Rolled back; run against the local
-- database:  docker exec -i gdm-local-db-1 psql -X -U postgres -q < tests/sql/stock-order-notifications.sql
begin;
create temp table o on commit drop as
  select * from public.stock_orders
  where booking_id is not null and status in ('ORDERED', 'DISPATCHED') limit 1;

do $$
declare
  order_row record;
  n integer;
  base timestamptz;
  consultant uuid;
begin
  select * into order_row from o;
  if order_row.id is null then raise exception 'no open booking order in the demo data'; end if;
  select assigned_user_id into consultant from public.bookings where id = order_row.booking_id;

  update public.stock_orders set expected_at = expected_at + 3 where id = order_row.id;
  select count(*) into n from public.notifications
   where user_id = consultant and dedupe_key = 'stock_order:' || order_row.id || ':date:' || (order_row.expected_at + 3);
  if n <> 1 then raise exception 'new date: consultant got % notifications', n; end if;

  update public.stock_orders set status = 'DISPATCHED', transporter = 'VRL Logistics'
   where id = order_row.id and status = 'ORDERED';
  if order_row.status = 'ORDERED' then
    select count(*) into n from public.notifications
     where user_id = consultant and dedupe_key = 'stock_order:' || order_row.id || ':dispatched';
    if n <> 1 then raise exception 'dispatched: consultant got % notifications', n; end if;
  end if;

  base := (order_row.expected_at + 3)::timestamp at time zone 'Asia/Kolkata';
  if public.queue_stock_order_reminders(base + interval '8 hours') <> 0 then
    raise exception 'reminder sent before 09:00';
  end if;
  if public.queue_stock_order_reminders(base + interval '10 hours') < 1 then
    raise exception 'no reminder on the expected date';
  end if;
  if public.queue_stock_order_reminders(base + interval '11 hours') <> 0 then
    raise exception 'due reminder sent twice';
  end if;
  if public.queue_stock_order_reminders(base + interval '1 day 10 hours') <> 0 then
    raise exception 'reminder sent one day late';
  end if;
  if public.queue_stock_order_reminders(base + interval '2 days 10 hours') < 1 then
    raise exception 'no reminder two days late';
  end if;
  select count(*) into n from public.notifications
   where resource_type = 'stock_order' and resource_id = order_row.id
     and title like order_row.order_number || '%Has it arrived?';
  if n < 2 then raise exception 'reminder text: % rows', n; end if;
  raise notice 'stock order notifications: all passed';
end $$;
rollback;
