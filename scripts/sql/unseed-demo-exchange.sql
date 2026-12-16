-- Undo scripts/sql/seed-demo-exchange.sql: remove the credits, cases and cars the seed added,
-- restore every case, inspection point and paper from its 'demo_seed' snapshot, then remove the
-- seed's events.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/unseed-demo-exchange.sql

begin;

create temp table ctx on commit drop as
select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if not exists (select 1 from public.exchange_case_events event_row, ctx
                 where event_row.organization_id = ctx.org and event_row.event = 'demo_seed') then
    raise exception 'Exchange demo data is not seeded';
  end if;
end;
$check$;

-- Credits first: the cases point at them. The seed's own, and any posted on a seeded case since
-- (someone clicking through the demo), so a restored case has no stray credit on its booking.
create temp table stray_credits on commit drop as
select case_row.credit_payment_id as id
from public.exchange_cases case_row
join public.exchange_case_events event_row
  on event_row.exchange_case_id = case_row.id and event_row.event = 'demo_seed'
where case_row.credit_payment_id is not null
  and event_row.metadata -> 'case' ->> 'credit_payment_id' is null
union
select payment_row.id from public.booking_payments payment_row, ctx
where payment_row.organization_id = ctx.org and payment_row.reference like 'DEMO-EXC-%';

update public.exchange_cases set credit_payment_id = null
where credit_payment_id in (select id from stray_credits);

delete from public.booking_payments where id in (select id from stray_credits);

-- Timeline lines written on a seeded case after the seed.
delete from public.exchange_case_events later_row
using public.exchange_case_events seed_row, ctx
where seed_row.organization_id = ctx.org and seed_row.event = 'demo_seed'
  and later_row.exchange_case_id = seed_row.exchange_case_id
  and later_row.event <> 'demo_seed' and later_row.created_at > seed_row.created_at;

-- Cases the seed added (valuations asked before booking) with their points, papers and events.
create temp table added on commit drop as
select event_row.exchange_case_id as id
from public.exchange_case_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed'
  and (event_row.metadata ->> 'added')::boolean is true;

delete from public.exchange_inspection_items item_row using added where item_row.exchange_case_id = added.id;
delete from public.exchange_paper_items paper_row using added where paper_row.exchange_case_id = added.id;
delete from public.exchange_case_events event_row using added where event_row.exchange_case_id = added.id;
delete from public.exchange_cases case_row using added where case_row.id = added.id;

do $restore$
declare
  columns text;
begin
  select string_agg(format('%1$I = snapshot.%1$I', column_name), ', ')
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'exchange_cases' and column_name <> 'id';
  execute format($sql$
    update public.exchange_cases case_row set %s
    from public.exchange_case_events event_row
    cross join lateral jsonb_populate_record(null::public.exchange_cases, event_row.metadata -> 'case') snapshot
    where event_row.event = 'demo_seed' and event_row.exchange_case_id = case_row.id
      and event_row.metadata ? 'case'
      and event_row.organization_id = (select org from ctx)
  $sql$, columns);

  select string_agg(format('%1$I = snapshot.%1$I', column_name), ', ')
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'exchange_inspection_items' and column_name <> 'id';
  execute format($sql$
    update public.exchange_inspection_items item_row set %s
    from public.exchange_case_events event_row
    cross join lateral jsonb_array_elements(event_row.metadata -> 'items') element
    cross join lateral jsonb_populate_record(null::public.exchange_inspection_items, element) snapshot
    where event_row.event = 'demo_seed' and snapshot.id = item_row.id
      and event_row.organization_id = (select org from ctx)
  $sql$, columns);

  select string_agg(format('%1$I = snapshot.%1$I', column_name), ', ')
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'exchange_paper_items' and column_name <> 'id';
  execute format($sql$
    update public.exchange_paper_items paper_row set %s
    from public.exchange_case_events event_row
    cross join lateral jsonb_array_elements(event_row.metadata -> 'papers') element
    cross join lateral jsonb_populate_record(null::public.exchange_paper_items, element) snapshot
    where event_row.event = 'demo_seed' and snapshot.id = paper_row.id
      and event_row.organization_id = (select org from ctx)
  $sql$, columns);
end;
$restore$;

-- Points and papers a case did not have before the seed (made by the seed for that case).
delete from public.exchange_inspection_items item_row
using public.exchange_case_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed'
  and item_row.exchange_case_id = event_row.exchange_case_id
  and not exists (select 1 from jsonb_array_elements(event_row.metadata -> 'items') element
                  where (element ->> 'id')::uuid = item_row.id);
delete from public.exchange_paper_items paper_row
using public.exchange_case_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed'
  and paper_row.exchange_case_id = event_row.exchange_case_id
  and not exists (select 1 from jsonb_array_elements(event_row.metadata -> 'papers') element
                  where (element ->> 'id')::uuid = paper_row.id);

-- The cars the seed gave to cases that had none.
delete from public.customer_vehicles vehicle_row
using public.exchange_case_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed'
  and vehicle_row.id = (event_row.metadata ->> 'added_vehicle')::uuid
  and not exists (select 1 from public.exchange_cases other where other.vehicle_id = vehicle_row.id);

delete from public.exchange_case_events event_row
using ctx
where event_row.organization_id = ctx.org
  and (event_row.event = 'demo_seed' or (event_row.metadata ->> 'demo_seed_added')::boolean is true);

commit;
