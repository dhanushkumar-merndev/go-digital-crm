-- Undo scripts/sql/seed-demo-accessories.sql for "Go Digital Demo Motors (Test Only)": remove what
-- the desk recorded since the seed (its own work and any clicking through the demo since), then put
-- the catalogue, branch stock, booking accessories, fitting jobs and settings back from the
-- 'demo_seed' snapshot. Audit log rows stay, as they always do.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/unseed-demo-accessories.sql

begin;

create temp table ctx on commit drop as
select event_row.organization_id as org, event_row.id as snapshot_id, event_row.metadata as snap,
  (event_row.metadata ->> 'started_at')::timestamptz as started_at
from public.accessory_events event_row
join public.organizations organization_row on organization_row.id = event_row.organization_id
where organization_row.name = 'Go Digital Demo Motors (Test Only)' and event_row.event = 'demo_seed';

do $check$
begin
  if (select count(*) from ctx) <> 1 then
    raise exception 'Accessories demo data is not seeded';
  end if;
end;
$check$;

create temp table added_sales on commit drop as
select sale_row.id from public.accessory_counter_sales sale_row, ctx
where sale_row.organization_id = ctx.org
  and (sale_row.created_at >= ctx.started_at
       or sale_row.id::text in (select jsonb_array_elements_text(ctx.snap -> 'added' -> 'sales')));
create temp table added_orders on commit drop as
select order_row.id from public.accessory_purchase_orders order_row, ctx
where order_row.organization_id = ctx.org
  and (order_row.created_at >= ctx.started_at
       or order_row.id::text in (select jsonb_array_elements_text(ctx.snap -> 'added' -> 'orders')));

-- Stock movements and timeline lines since the seed.
delete from public.accessory_stock_movements movement_row using ctx
where movement_row.organization_id = ctx.org
  and (movement_row.created_at >= ctx.started_at
       or movement_row.counter_sale_line_id in (select id from public.accessory_counter_sale_lines
                                                where counter_sale_id in (select id from added_sales)));
delete from public.accessory_events event_row using ctx
where event_row.organization_id = ctx.org and event_row.id <> ctx.snapshot_id
  and (event_row.created_at >= ctx.started_at
       or event_row.counter_sale_id in (select id from added_sales)
       or event_row.purchase_order_id in (select id from added_orders));

-- Booking accessories and fitting jobs go back to the snapshot exactly: rows added since are removed,
-- the others are rewritten column by column (older stock movements and timeline lines point at them).
-- Only the columns the snapshot holds are written, so a column added after it was taken (such as
-- free_offer) keeps its value on a rewritten row and its default on a re-inserted one.
create function pg_temp.restore_rows(target regclass, snapshot jsonb, organization uuid) returns void
language plpgsql as $restore$
declare
  columns text;
begin
  execute format('delete from %s t where t.organization_id = $1 and t.id::text not in '
                 '(select value ->> ''id'' from jsonb_array_elements($2))', target)
    using organization, snapshot;
  if jsonb_array_length(coalesce(snapshot, '[]'::jsonb)) = 0 then
    return;
  end if;
  select string_agg(quote_ident(attname), ', ' order by attnum) into columns
  from pg_attribute
  where attrelid = target and attnum > 0 and not attisdropped and attname <> 'id'
    and snapshot -> 0 ? attname;
  execute format('update %1$s t set (%2$s) = (select %2$s from jsonb_populate_record(null::%1$s, r.value)) '
                 'from jsonb_array_elements($1) r where t.id = (r.value ->> ''id'')::uuid', target, columns)
    using snapshot;
  execute format('insert into %1$s (id, %2$s) select id, %2$s from jsonb_populate_recordset(null::%1$s, $1) s '
                 'where not exists (select 1 from %1$s t where t.id = s.id)', target, columns)
    using snapshot;
end;
$restore$;

select pg_temp.restore_rows('public.booking_accessories', snap -> 'booking_accessories', org) from ctx;
select pg_temp.restore_rows('public.accessory_fitment_jobs', snap -> 'jobs', org) from ctx;

-- Counter sales, supplier orders, suppliers, packs and fits the seed (or the demo since) added.
delete from public.accessory_counter_sale_lines where counter_sale_id in (select id from added_sales);
delete from public.accessory_counter_sales where id in (select id from added_sales);
delete from public.accessory_purchase_order_lines where purchase_order_id in (select id from added_orders);
delete from public.accessory_purchase_orders where id in (select id from added_orders);
delete from public.accessory_suppliers supplier_row using ctx
where supplier_row.organization_id = ctx.org
  and (supplier_row.created_at >= ctx.started_at
       or supplier_row.id::text in (select jsonb_array_elements_text(ctx.snap -> 'added' -> 'suppliers')))
  and not exists (select 1 from public.accessory_purchase_orders order_row where order_row.supplier_id = supplier_row.id);
update public.quotation_items set accessory_pack_id = null
where accessory_pack_id in (select pack_row.id from public.accessory_packs pack_row, ctx
                            where pack_row.organization_id = ctx.org and pack_row.created_at >= ctx.started_at);
delete from public.accessory_pack_items where pack_id in (
  select pack_row.id from public.accessory_packs pack_row, ctx
  where pack_row.organization_id = ctx.org and pack_row.created_at >= ctx.started_at);
delete from public.accessory_packs pack_row using ctx
where pack_row.organization_id = ctx.org and pack_row.created_at >= ctx.started_at;
delete from public.accessory_models model_row using ctx
where model_row.organization_id = ctx.org and model_row.created_at >= ctx.started_at;

-- Catalogue cost and HSN, branch stock and settings as they were.
update public.accessories accessory_row
set cost_price = snapshot_row.cost_price, hsn_code = snapshot_row.hsn_code, price = snapshot_row.price,
    active = snapshot_row.active
from jsonb_populate_recordset(null::public.accessories, (select snap -> 'accessories' from ctx)) snapshot_row
where accessory_row.id = snapshot_row.id;
update public.accessory_branch_stock stock_row
set quantity = snapshot_row.quantity, reorder_level = snapshot_row.reorder_level
from jsonb_populate_recordset(null::public.accessory_branch_stock, (select snap -> 'stock' from ctx)) snapshot_row
where stock_row.accessory_id = snapshot_row.accessory_id and stock_row.branch_id = snapshot_row.branch_id;
delete from public.accessories_settings settings_row using ctx where settings_row.organization_id = ctx.org;
insert into public.accessories_settings
select * from jsonb_populate_record(null::public.accessories_settings, (select snap -> 'settings' from ctx))
where (select snap -> 'settings' from ctx) is not null and (select snap -> 'settings' from ctx) <> 'null'::jsonb;

delete from public.accessory_events where id = (select snapshot_id from ctx);

select format('Accessories demo removed: %s jobs, %s booking accessories back as they were',
  (select count(*) from public.accessory_fitment_jobs, ctx where organization_id = ctx.org),
  (select count(*) from public.booking_accessories, ctx where organization_id = ctx.org));

commit;
