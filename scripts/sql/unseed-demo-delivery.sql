-- Undo scripts/sql/seed-demo-delivery.sql: remove the payments and slots the seed added, restore
-- every case, checklist and PDI from its 'demo_seed' snapshot, then remove the seed's events.
-- Restoring a ready case to Preparing puts its car back to Allocated through the car trigger.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/unseed-demo-delivery.sql

begin;

create temp table ctx on commit drop as
select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if not exists (select 1 from public.delivery_case_events event_row, ctx
                 where event_row.organization_id = ctx.org and event_row.event = 'demo_seed') then
    raise exception 'Delivery demo data is not seeded';
  end if;
end;
$check$;

delete from public.booking_payments payment_row
using ctx
where payment_row.organization_id = ctx.org and payment_row.reference like 'DEMO-DLV-%';

delete from public.delivery_slots slot_row
using ctx
where slot_row.organization_id = ctx.org and slot_row.note = 'demo_seed';

do $restore$
declare
  columns text;
begin
  select string_agg(format('%1$I = snapshot.%1$I', column_name), ', ')
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'delivery_cases' and column_name <> 'id';
  execute format($sql$
    update public.delivery_cases case_row set %s
    from public.delivery_case_events event_row
    cross join lateral jsonb_populate_record(null::public.delivery_cases, event_row.metadata -> 'case') snapshot
    where event_row.event = 'demo_seed' and event_row.delivery_case_id = case_row.id
      and event_row.organization_id = (select org from ctx)
  $sql$, columns);

  select string_agg(format('%1$I = snapshot.%1$I', column_name), ', ')
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'delivery_checklist_items' and column_name <> 'id';
  execute format($sql$
    update public.delivery_checklist_items item_row set %s
    from public.delivery_case_events event_row
    cross join lateral jsonb_array_elements(event_row.metadata -> 'checklist') element
    cross join lateral jsonb_populate_record(null::public.delivery_checklist_items, element) snapshot
    where event_row.event = 'demo_seed' and snapshot.id = item_row.id
      and event_row.organization_id = (select org from ctx)
  $sql$, columns);

  select string_agg(format('%1$I = snapshot.%1$I', column_name), ', ')
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'pdi_inspections' and column_name <> 'id';
  execute format($sql$
    update public.pdi_inspections pdi_row set %s
    from public.delivery_case_events event_row
    cross join lateral jsonb_populate_record(null::public.pdi_inspections, event_row.metadata -> 'pdi') snapshot
    where event_row.event = 'demo_seed' and jsonb_typeof(event_row.metadata -> 'pdi') = 'object'
      and snapshot.id = pdi_row.id
      and event_row.organization_id = (select org from ctx)
  $sql$, columns);

  select string_agg(format('%1$I = snapshot.%1$I', column_name), ', ')
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'pdi_checklist_items' and column_name <> 'id';
  execute format($sql$
    update public.pdi_checklist_items point_row set %s
    from public.delivery_case_events event_row
    cross join lateral jsonb_array_elements(event_row.metadata -> 'pdi_items') element
    cross join lateral jsonb_populate_record(null::public.pdi_checklist_items, element) snapshot
    where event_row.event = 'demo_seed' and snapshot.id = point_row.id
      and event_row.organization_id = (select org from ctx)
  $sql$, columns);
end;
$restore$;

-- Checklist rows and PDIs the seed created (none in the snapshot).
delete from public.delivery_checklist_items item_row
using public.delivery_case_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed'
  and event_row.delivery_case_id = item_row.delivery_id
  and not exists (select 1 from jsonb_array_elements(event_row.metadata -> 'checklist') element
                  where (element ->> 'id')::uuid = item_row.id);

delete from public.pdi_inspections pdi_row
using public.delivery_case_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed'
  and event_row.delivery_case_id = pdi_row.delivery_id
  and coalesce(jsonb_typeof(event_row.metadata -> 'pdi'), 'null') <> 'object';

delete from public.delivery_case_events event_row
using ctx
where event_row.organization_id = ctx.org
  and (event_row.event = 'demo_seed' or event_row.metadata ? 'demo_seed_added');

commit;
