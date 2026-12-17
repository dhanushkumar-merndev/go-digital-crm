-- Accessories desk end-to-end flows against the local database, as the real demo users, inside one
-- transaction that is rolled back (nothing is kept). Needs the demo organization
-- "Go Digital Demo Motors (Test Only)" and its Accessories Manager
-- (scripts/sql/demo-accessories-manager-users.sql).
--
--   npm run test:accessories:sql
--
-- Each check prints "ok <what>"; the first failure stops the run with "FAILED: <what>".

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;

create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
  return 'ok  ' || label;
end;
$$;
create function pg_temp.expect_error(statement text, message text, label text) returns text language plpgsql as $$
begin
  begin
    execute statement;
  exception when others then
    if sqlerrm = message then return 'ok  ' || label; end if;
    raise exception 'FAILED: % (got %)', label, sqlerrm;
  end;
  raise exception 'FAILED: % (no error)', label;
end;
$$;
create function pg_temp.act_as(user_id uuid, session_id uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session_id)::text, true);
$$;
create function pg_temp.v(job_id uuid) returns bigint language sql as $$
  select version from public.accessory_fitment_jobs where id = job_id;
$$;
create function pg_temp.job(job_id uuid) returns setof public.accessory_fitment_jobs language sql as $$
  select * from public.accessory_fitment_jobs where id = job_id;
$$;
create function pg_temp.item(item_id uuid) returns setof public.booking_accessories language sql as $$
  select * from public.booking_accessories where id = item_id;
$$;
create function pg_temp.stock(accessory uuid, branch uuid) returns integer language sql as $$
  select coalesce((select quantity from public.accessory_branch_stock where accessory_id = accessory and branch_id = branch), 0);
$$;
create function pg_temp.set_stock(accessory uuid, branch uuid, qty integer) returns void language sql as $$
  insert into public.accessory_branch_stock (organization_id, accessory_id, branch_id, quantity)
  select organization_id, id, branch, qty from public.accessories where id = accessory
  on conflict (accessory_id, branch_id) do update set quantity = excluded.quantity;
$$;
create function pg_temp.job_file(job_id uuid, actor uuid) returns uuid language sql as $$
  insert into public.object_files (organization_id, branch_id, resource_type, resource_id, bucket, object_key,
    mime_type, size_bytes, checksum, uploaded_by, original_file_name)
  select organization_id, branch_id, 'accessory_job', id, 'test', 'accessories/' || id || '/' || gen_random_uuid(),
    'image/jpeg', 1000, 'test', actor, 'photo.jpg'
  from public.accessory_fitment_jobs where id = job_id
  returning id;
$$;
create function pg_temp.order_version(order_id uuid) returns bigint language sql as $$
  select version from public.accessory_purchase_orders where id = order_id;
$$;
create function pg_temp.sale_version(sale_id uuid) returns bigint language sql as $$
  select version from public.accessory_counter_sales where id = sale_id;
$$;

create temp table ctx as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.profiles where email = 'accessories-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'accessories-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc,
  (select id from public.profiles where email = 'delivery-manager@demo.go-digital.invalid') as dlv,
  (select id from public.profiles where email = 'inventory-manager@demo.go-digital.invalid') as inv,
  (select id from public.profiles where email = 'accessories-executive@sapphire.demo.go-digital.invalid') as other
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where org is not null and demo is not null and mgr is not null
  and exe is not null and sc is not null and dlv is not null and inv is not null and other is not null) = 1,
  'demo organization, branch and people exist (Accessories Manager included)');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000a001'::uuid, mgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000a002'::uuid, exe, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000a003'::uuid, sc, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000a004'::uuid, dlv, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000a005'::uuid, inv, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000a006'::uuid, other, now(), now(), 'aal2'::auth.aal_level from ctx;
select mgr as mgr, exe as exe, sc as sc, dlv as dlv, inv as inv, other as other, org as org, demo as demo from ctx \gset

-- A consultant's open lead with a customer and no booking; a model with an active variant; three items.
select l.id as lead1 from public.leads l
where l.organization_id = :'org' and l.assigned_user_id = :'sc' and l.branch_id = :'demo'
  and l.customer_id is not null and l.lifecycle_status <> 'Lost' and l.deleted_at is null
  and not exists (select 1 from public.bookings b where b.lead_id = l.id)
order by l.created_at desc limit 1 \gset
select l.id as lead2 from public.leads l
where l.organization_id = :'org' and l.assigned_user_id = :'sc' and l.branch_id = :'demo'
  and l.customer_id is not null and l.lifecycle_status <> 'Lost' and l.deleted_at is null and l.id <> :'lead1'
  and not exists (select 1 from public.bookings b where b.lead_id = l.id)
order by l.created_at desc limit 1 \gset
select v.id as variant, v.model_id as model from public.vehicle_variants v
where v.organization_id = :'org' and v.active order by v.created_at limit 1 \gset
select (array_agg(a.id order by a.part_number))[1] as acc_a, (array_agg(a.id order by a.part_number))[2] as acc_b,
  (array_agg(a.id order by a.part_number))[3] as acc_c
from public.accessories a where a.organization_id = :'org' and a.active and a.price between 500 and 50000
  -- Items the demo data does not already have on order or tied to models, so the checks below hold
  -- with or without scripts/sql/seed-demo-accessories.sql.
  and not exists (select 1 from public.accessory_purchase_order_lines line_row
                  join public.accessory_purchase_orders order_row on order_row.id = line_row.purchase_order_id
                  where line_row.accessory_id = a.id
                    and order_row.status in ('DRAFT', 'SUBMITTED', 'PLACED', 'PARTLY_RECEIVED'))
  and not exists (select 1 from public.accessory_models fit_row where fit_row.accessory_id = a.id)
  and not exists (select 1 from public.booking_accessories open_row where open_row.accessory_id = a.id
                  and open_row.status in ('ORDERED', 'ALLOCATED')) \gset
select pg_temp.expect(:'lead2' <> '' and :'acc_c' <> '' and :'variant' <> '', 'two leads, a variant and three items to work with');
select pg_temp.set_stock(:'acc_a', :'demo', 5);
select pg_temp.set_stock(:'acc_b', :'demo', 0);
select pg_temp.set_stock(:'acc_c', :'demo', 4);
select price as price_a from public.accessories where id = :'acc_a' \gset
select price as price_b from public.accessories where id = :'acc_b' \gset
select price as price_c from public.accessories where id = :'acc_c' \gset

-- ------------------------------------------------------------------ grants and roles
select pg_temp.expect(bool_and(has_function_privilege('authenticated', p.oid, 'execute')),
  'the app can call every Accessories desk function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in ('get_accessory_jobs_page', 'get_accessory_job_detail',
  'get_accessory_assignees', 'get_booking_accessories_card', 'get_accessory_picker', 'get_accessory_counter_sales_page',
  'get_accessory_counter_sale_detail', 'get_accessory_orders_page', 'get_accessory_order_detail', 'get_accessory_suppliers',
  'get_accessory_reorder_suggestions', 'get_accessory_catalogue_page', 'get_accessory_packs', 'get_accessories_settings',
  'get_accessories_dashboard', 'get_accessories_performance', 'update_accessory_job_work', 'assign_accessory_jobs',
  'reserve_accessory_parts', 'add_accessory_job_item', 'decide_accessory_item', 'remove_accessory_job_item',
  'decide_accessory_return', 'start_accessory_fitting', 'mark_accessories_fitted', 'record_accessory_qc',
  'cancel_accessory_job', 'request_accessory_change', 'save_accessory_order', 'update_accessory_order_status',
  'receive_accessory_order', 'save_accessory_supplier', 'create_accessory_counter_sale', 'decide_accessory_counter_sale',
  'cancel_accessory_counter_sale', 'search_accessory_customers', 'save_accessory_item', 'save_accessory_pack',
  'save_accessories_settings');
select pg_temp.expect(not bool_or(has_function_privilege('anon', p.oid, 'execute')),
  'signed-out callers cannot call any Accessories function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and (p.proname like '%accessor%');
select pg_temp.expect(has_function_privilege('service_role', 'public.run_accessories_reorder_alerts()', 'execute')
  and not has_function_privilege('authenticated', 'public.run_accessories_reorder_alerts()', 'execute'),
  'only the worker runs the reorder alert');
select pg_temp.expect(not bool_or(has_table_privilege('authenticated', c.oid, 'INSERT')
    or has_table_privilege('authenticated', c.oid, 'UPDATE') or has_table_privilege('authenticated', c.oid, 'DELETE')),
  'the app cannot write the Accessories tables directly')
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
  and c.relname in ('accessories_settings', 'accessory_models', 'accessory_packs', 'accessory_pack_items',
    'accessory_fitment_jobs', 'accessory_suppliers', 'accessory_purchase_orders', 'accessory_purchase_order_lines',
    'accessory_counter_sales', 'accessory_counter_sale_lines', 'accessory_events');
select pg_temp.expect((select count(*) from public.roles where organization_id = :'org' and role_key = 'accessories_manager') = 1,
  'the dealership has an Accessories Manager role');
select pg_temp.expect(not exists (select 1 from public.role_permissions rp join public.roles r on r.id = rp.role_id
    join public.permissions p on p.id = rp.permission_id
    where r.organization_id = :'org' and r.role_key in ('inventory_manager', 'inventory_executive')
      and p.permission_key = 'accessories.manage'),
  'Inventory no longer manages accessories');

-- ------------------------------------------------------------------ the Manager sets up
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000a002');
select pg_temp.expect_error(format('select public.save_accessory_item(%L, %L)', :'acc_a',
    jsonb_build_object('name', 'X', 'part_number', 'X1', 'category', 'EXTERIOR', 'price', 100)),
  'ACCESSORIES_LEAD_REQUIRED', 'the Executive cannot edit the catalogue');
select pg_temp.expect_error(format('select public.save_accessories_settings(1, %L)', '{}'),
  'ACCESSORIES_LEAD_REQUIRED', 'the Executive cannot change the settings');
select pg_temp.expect_error(format('select public.adjust_accessory_stock(%L, %L, %L, -1, %L)', :'acc_a', :'demo', 'ADJUST', 'Count was off'),
  'ACCESSORIES_LEAD_REQUIRED', 'the Executive cannot correct stock by hand');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000a001');
select (public.get_accessories_settings() ->> 'version') as settings_v \gset
select pg_temp.expect((public.save_accessories_settings(:'settings_v'::bigint, jsonb_build_object(
    'executive_discount_limit_pct', 10, 'due_days_before_delivery', 1, 'reorder_alerts', true,
    'qc_items', jsonb_build_array('No scratches or marks', 'Wiring safe and hidden', 'Works as it should'))) ->> 'version')::int
  > :'settings_v'::int, 'the Manager saves the settings: 10% limit, three checks');
select pg_temp.expect_error(format('select public.save_accessories_settings(%s, %L)', :'settings_v',
    '{"executive_discount_limit_pct": 10, "due_days_before_delivery": 1, "reorder_alerts": true, "qc_items": ["a"]}'),
  'ACCESSORIES_SETTINGS_VERSION_CONFLICT', 'saving over a newer version is refused');
select (public.save_accessory_item(:'acc_a', (select jsonb_build_object('name', name, 'part_number', part_number,
    'category', category, 'price', price, 'cost_price', round(price * 0.6), 'hsn_code', '87089900', 'oem', oem,
    'active', true, 'fits', jsonb_build_array(:'model')) from public.accessories where id = :'acc_a')) ->> 'id') as saved \gset
select pg_temp.expect((select cost_price is not null and hsn_code = '87089900' from public.accessories where id = :'acc_a')
  and exists (select 1 from public.accessory_models where accessory_id = :'acc_a' and model_id = :'model'),
  'the Manager adds cost, HSN and the model it fits');
select (public.save_accessory_supplier(null, null, jsonb_build_object('name', 'QA Accessories Supplier', 'gstin', '29ABCDE1234F1Z5',
    'phone', '9800000001', 'lead_days', 5)) ->> 'id') as supplier \gset
select pg_temp.expect_error(format('select public.save_accessory_supplier(null, null, %L)',
    '{"name": "QA Accessories Supplier"}'), 'ACCESSORY_SUPPLIER_EXISTS', 'a supplier name is used once');
select (public.save_accessory_pack(null, null, jsonb_build_object('model_id', :'model', 'name', 'QA Essential',
    'price', round((:'price_a'::numeric + :'price_b'::numeric) * 0.9),
    'items', jsonb_build_array(jsonb_build_object('accessory_id', :'acc_a', 'quantity', 1),
                               jsonb_build_object('accessory_id', :'acc_b', 'quantity', 1)))) ->> 'id') as pack \gset
select pg_temp.expect((select count(*) = 2 from public.accessory_pack_items where pack_id = :'pack'),
  'the Manager makes a pack for the model');

-- ------------------------------------------------------------------ Sales picks the pack
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000a003');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_accessory_picker(null, :'model', null, null) -> 'packs') p
                              where p ->> 'id' = :'pack'),
  'Sales sees the pack for the car in the quotation picker');
select pg_temp.expect_error(format('select public.save_quotation(null, null, %L, %L, gen_random_uuid())', :'lead1',
    jsonb_build_array(jsonb_build_object('item_type', 'ACCESSORY', 'description', 'Nothing', 'quantity', 1,
      'unit_price', 100, 'accessory_id', gen_random_uuid()))),
  'QUOTATION_ACCESSORY_NOT_FOUND', 'a quotation cannot name an item that is not in the catalogue');
select pg_temp.expect_error(format('select public.save_quotation(null, null, %L, %L, gen_random_uuid())', :'lead1',
    jsonb_build_array(jsonb_build_object('item_type', 'VEHICLE', 'description', 'Car', 'quantity', 1,
      'unit_price', 100, 'accessory_id', :'acc_a'))),
  'INVALID_QUOTATION_ITEM', 'only an accessory line can name a catalogue item');
select (public.save_quotation(null, null, :'lead1', jsonb_build_array(
    jsonb_build_object('item_type', 'VEHICLE', 'description', 'Ex-showroom', 'quantity', 1, 'unit_price', 1000000),
    jsonb_build_object('item_type', 'ACCESSORY', 'description', 'QA Essential', 'quantity', 1,
      'unit_price', round((:'price_a'::numeric + :'price_b'::numeric) * 0.9), 'accessory_pack_id', :'pack')),
  gen_random_uuid()) ->> 'id') as quote1 \gset
select pg_temp.expect((select accessory_pack_id = :'pack' from public.quotation_items
                       where quotation_id = :'quote1' and item_type = 'ACCESSORY'),
  'the quotation keeps the pack it was picked from');
select pg_temp.expect(exists (
    select 1 from jsonb_array_elements(app_private.get_sales_consultant_quotation_workspace_page(:'org', :'sc',
      array[:'demo']::uuid[], true, null, 'ALL', 1, 25, 'updated:desc') -> 'records') record_row,
      jsonb_array_elements(record_row -> 'items') item_row
    where record_row ->> 'id' = :'quote1' and item_row ->> 'accessory_pack_id' = :'pack'),
  'the quotation list returns the picked pack, so a revision keeps it');
reset role;
update public.quotations set status = 'ACCEPTED' where id = :'quote1';
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000a003');
select (public.create_booking_from_quotation(:'quote1', (select version from public.quotations where id = :'quote1'),
  25000, false, false, current_date + 6, gen_random_uuid(), :'variant', 'White') ->> 'id') as booking1 \gset
select id as job1 from public.accessory_fitment_jobs where booking_id = :'booking1' \gset
select pg_temp.expect((select count(*) = 2 and bool_and(source = 'QUOTATION' and status = 'ORDERED' and pack_id = :'pack'
                                                  and job_id = :'job1')
                       from public.booking_accessories where booking_id = :'booking1'),
  'booking copies the pack as its two items, on one fitting job');
select pg_temp.expect((select sum(unit_price * quantity) between round((:'price_a'::numeric + :'price_b'::numeric) * 0.9) - 1
                                                              and round((:'price_a'::numeric + :'price_b'::numeric) * 0.9) + 1
                       from public.booking_accessories where booking_id = :'booking1'),
  'the pack price is shared across its items');
select pg_temp.expect((select stage = 'OPEN' and assigned_user_id is null and due_on = current_date + 5 and job_number like 'AF-%'
                       from pg_temp.job(:'job1')),
  'the job is open, not taken, due a day before delivery');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'exe' and resource_id = :'job1'),
  'the desk is told about the new job');
select pg_temp.expect(app_private.copy_quotation_accessories((select b from public.bookings b where b.id = :'booking1')) = 0,
  'copying again adds nothing');
select pg_temp.expect((public.get_booking_accessories_card(:'booking1') -> 'job' ->> 'job_number') =
                      (select job_number from pg_temp.job(:'job1')),
  'Sales sees the Accessories card on the booking');
select pg_temp.expect_error(format('select public.get_accessory_jobs_page()'),
  'ACCESSORIES_PERMISSION_REQUIRED', 'Sales cannot open the desk');
select pg_temp.expect_error(format('select public.add_booking_accessory(%L, %L, 1, 100)', :'booking1', :'acc_c'),
  'USE_ACCESSORIES_DESK', 'the old add-accessory path is closed');

-- ------------------------------------------------------------------ other people cannot work it
select pg_temp.act_as(:'inv', '00000000-0000-4000-8000-00000000a005');
select pg_temp.expect_error(format('select public.update_accessory_job_work(%L, %s, %L)', :'job1', pg_temp.v(:'job1'), 'TAKE'),
  'ACCESSORIES_PERMISSION_REQUIRED', 'Inventory cannot work a fitting job');
select pg_temp.expect_error(format('select public.upsert_accessory(%L, %L, %L, %L, 100, 0, true, true, null, false)',
    :'acc_a', 'X', 'X1', 'EXTERIOR'),
  'ACCESSORIES_LEAD_REQUIRED', 'Inventory cannot edit the catalogue any more');
select pg_temp.expect_error(format('select public.update_booking_accessory_fitment(%L, 1, %L)',
    (select id from public.booking_accessories where booking_id = :'booking1' limit 1), 'FIT'),
  'USE_ACCESSORIES_DESK', 'the old fitting path is closed');
select pg_temp.act_as(:'other', '00000000-0000-4000-8000-00000000a006');
select pg_temp.expect_error(format('select public.get_accessory_job_detail(%L)', :'job1'),
  'ACCESSORY_JOB_NOT_FOUND', 'another dealership cannot read the job');

-- ------------------------------------------------------------------ the Executive takes it and reserves parts
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000a002');
select pg_temp.expect((public.get_accessory_jobs_page('UNTAKEN', null, null, (select job_number from pg_temp.job(:'job1'))) ->> 'total')::int = 1,
  'the Executive sees it in Not taken');
select pg_temp.expect_error(format('select public.assign_accessory_jobs(array[%L]::uuid[], %L)', :'job1', :'exe'),
  'ACCESSORIES_LEAD_REQUIRED', 'only the Manager assigns');
select public.update_accessory_job_work(:'job1', pg_temp.v(:'job1'), 'TAKE');
select pg_temp.expect((select assigned_user_id = :'exe' from pg_temp.job(:'job1')), 'the Executive takes it');
select pg_temp.expect_error(format('select public.update_accessory_job_work(%L, %s, %L)', :'job1', pg_temp.v(:'job1') - 1, 'NOTE'),
  'ACCESSORY_JOB_VERSION_CONFLICT', 'a stale version is refused');
select pg_temp.expect((public.reserve_accessory_parts(:'job1', pg_temp.v(:'job1')) ->> 'short')::int = 1,
  'reserve parts: one item is in stock, one is short');
select pg_temp.expect((select status from public.booking_accessories where job_id = :'job1' and accessory_id = :'acc_a') = 'ALLOCATED'
  and (select status from public.booking_accessories where job_id = :'job1' and accessory_id = :'acc_b') = 'ORDERED',
  'the item in stock is reserved; the short one waits');
select pg_temp.expect((public.get_accessory_job_detail(:'job1') -> 'blockers') ?& array['CAR', 'PARTS']
  and public.get_accessory_job_detail(:'job1') ->> 'stage' = 'WAITING',
  'the job waits for the car and the parts');
select pg_temp.expect_error(format('select public.start_accessory_fitting(%L, %s, %L)', :'job1', pg_temp.v(:'job1'), 'Ravi'),
  'ACCESSORY_WAITING_CAR', 'fitting cannot start before the car is allocated');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_accessory_reorder_suggestions(:'demo')) s
                              where s ->> 'accessory_id' = :'acc_b'),
  'the short item is suggested for ordering');

-- ------------------------------------------------------------------ supplier order: draft, place, receive
select (public.save_accessory_order(null, null, :'demo', :'supplier', current_date + 5, 'For AF job',
  jsonb_build_array(jsonb_build_object('accessory_id', :'acc_b', 'quantity', 3, 'unit_cost', 500)),
  '00000000-0000-4000-8000-0000000aa101') ->> 'id') as order1 \gset
select pg_temp.expect((public.save_accessory_order(null, null, :'demo', :'supplier', current_date + 5, 'For AF job',
    jsonb_build_array(jsonb_build_object('accessory_id', :'acc_b', 'quantity', 3, 'unit_cost', 500)),
    '00000000-0000-4000-8000-0000000aa101') ->> 'replayed')::boolean,
  'the same order request again returns the same order');
select pg_temp.expect((select status = 'DRAFT' and po_number like 'PO-%' and total_amount = 1500
                       from public.accessory_purchase_orders where id = :'order1'),
  'the Executive drafts an order: numbered, totalled');
select public.update_accessory_order_status(:'order1', pg_temp.order_version(:'order1'), 'SUBMIT');
select pg_temp.expect_error(format('select public.update_accessory_order_status(%L, %s, %L)', :'order1',
    pg_temp.order_version(:'order1'), 'PLACE'), 'ACCESSORIES_LEAD_REQUIRED', 'only the Manager places an order');
select pg_temp.expect_error(format('select public.receive_accessory_order(%L, %s, %L)', :'order1',
    pg_temp.order_version(:'order1'), '[]'), 'ACCESSORY_ORDER_NOT_PLACED', 'goods cannot come in before the order is placed');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000a001');
select public.update_accessory_order_status(:'order1', pg_temp.order_version(:'order1'), 'PLACE');
select pg_temp.expect((select status = 'PLACED' and placed_by = :'mgr' from public.accessory_purchase_orders where id = :'order1'),
  'the Manager places it');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000a002');
select pg_temp.expect_error(format('select public.receive_accessory_order(%L, %s, %L)', :'order1', pg_temp.order_version(:'order1'),
    jsonb_build_array(jsonb_build_object('line_id', (select id from public.accessory_purchase_order_lines where purchase_order_id = :'order1'),
      'quantity', 4))), 'ACCESSORY_RECEIPT_TOO_MANY', 'more than ordered cannot be received');
select pg_temp.expect((public.receive_accessory_order(:'order1', pg_temp.order_version(:'order1'),
    jsonb_build_array(jsonb_build_object('line_id', (select id from public.accessory_purchase_order_lines where purchase_order_id = :'order1'),
      'quantity', 3)), 'Invoice QA-1') ->> 'jobs_reserved')::int = 1,
  'goods in: the waiting job gets its part');
select pg_temp.expect(pg_temp.stock(:'acc_b', :'demo') = 3
  and (select status from public.booking_accessories where job_id = :'job1' and accessory_id = :'acc_b') = 'ALLOCATED'
  and (select status from public.accessory_purchase_orders where id = :'order1') = 'RECEIVED',
  'stock is up, the item reserved, the order received');

-- ------------------------------------------------------------------ the car is allocated: ready
reset role;
insert into public.stock_allocations (organization_id, branch_id, stock_unit_id, booking_id, allocation_method, status, allocated_at)
select b.organization_id, b.branch_id, u.id, b.id, 'MANUAL', 'ALLOCATED', now()
from public.bookings b
join lateral (select u.id from public.stock_units u
              where u.branch_id = b.branch_id and u.status = 'AVAILABLE' and u.deleted_at is null
                and u.chassis_number is not null and u.vin not like 'DEMTD%'
                and not exists (select 1 from public.stock_allocations a where a.stock_unit_id = u.id
                  and a.status in ('ACTIVE', 'PENDING', 'SUGGESTED', 'RESERVED', 'ALLOCATED', 'ON_HOLD'))
                and not exists (select 1 from public.test_drive_appointments t where t.stock_unit_id = u.id
                  and t.status in ('SCHEDULED', 'ACTIVE'))
              order by u.created_at limit 1) u on true
where b.id = :'booking1';
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000a002');
select pg_temp.expect(public.get_accessory_job_detail(:'job1') ->> 'stage' = 'READY', 'with the car and the parts the job is Ready');

-- ------------------------------------------------------------------ an add-on above the limit
select (app_private.booking_payment_summary(b) ->> 'payable')::numeric as due_before from public.bookings b where b.id = :'booking1' \gset
select (public.add_accessory_job_item(:'booking1', :'acc_c', 1, round(:'price_c'::numeric * 0.7), 'Customer asked',
  '00000000-0000-4000-8000-0000000aa201') ->> 'item_id') as item_c \gset
select pg_temp.expect((select approval_status = 'PENDING' and source = 'DESK' and status = 'ORDERED' from pg_temp.item(:'item_c')),
  '30% off is above the Executive''s limit: it waits for the Manager');
select pg_temp.expect((public.add_accessory_job_item(:'booking1', :'acc_c', 1, round(:'price_c'::numeric * 0.7), 'Customer asked',
    '00000000-0000-4000-8000-0000000aa201') ->> 'replayed')::boolean, 'the same add again is not added twice');
select pg_temp.expect_error(format('select public.add_accessory_job_item(%L, %L, 1, %s)', :'booking1', :'acc_c', :'price_c'::numeric + 1),
  'ACCESSORY_PRICE_ABOVE_MRP', 'no price above MRP');
select pg_temp.expect_error(format('select public.start_accessory_fitting(%L, %s, %L)', :'job1', pg_temp.v(:'job1'), 'Ravi'),
  'ACCESSORY_WAITING_APPROVAL', 'fitting waits for the Manager''s answer');
select pg_temp.expect_error(format('select public.decide_accessory_item(%L, %s, true)', :'item_c', (select version from pg_temp.item(:'item_c'))),
  'ACCESSORIES_LEAD_REQUIRED', 'the Executive cannot approve their own discount');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000a001');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'mgr' and resource_id = :'job1'
                              and event_type = 'accessories.approval'), 'the Manager is asked');
select public.decide_accessory_item(:'item_c', (select version from pg_temp.item(:'item_c')), true, 'Loyal customer');
select pg_temp.expect((select approval_status = 'APPROVED' and approved_by = :'mgr' from pg_temp.item(:'item_c')), 'the Manager approves');
select pg_temp.expect((select (app_private.booking_payment_summary(b) ->> 'payable')::numeric from public.bookings b where b.id = :'booking1')
                      = :'due_before'::numeric + round(:'price_c'::numeric * 0.7),
  'the approved add-on raises what the customer owes');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000a002');
select public.reserve_accessory_parts(:'job1', pg_temp.v(:'job1'));

-- ------------------------------------------------------------------ fitting and QC
select pg_temp.job_file(:'job1', :'exe') as photo1 \gset
select pg_temp.expect_error(format('select public.start_accessory_fitting(%L, %s, %L, array[%L]::uuid[])', :'job1', pg_temp.v(:'job1'),
    'Ravi', gen_random_uuid()), 'ACCESSORY_FILE_INVALID', 'a photo must belong to the job');
select public.start_accessory_fitting(:'job1', pg_temp.v(:'job1'), 'Ravi', array[:'photo1']::uuid[]);
select pg_temp.expect((select stage = 'FITTING' and fitter_name = 'Ravi' and cardinality(before_photo_ids) = 1 from pg_temp.job(:'job1')),
  'fitting starts with the fitter and a before photo');
select pg_temp.stock(:'acc_a', :'demo') as a_before \gset
select pg_temp.expect((public.mark_accessories_fitted(:'job1', pg_temp.v(:'job1')) ->> 'remaining')::int = 0,
  'every item fitted');
select pg_temp.expect(pg_temp.stock(:'acc_a', :'demo') = :'a_before'::int - 1
  and (select stage from pg_temp.job(:'job1')) = 'QC'
  and exists (select 1 from public.accessory_stock_movements where booking_accessory_id = :'item_c' and movement_type = 'FITTED'),
  'fitting uses the stock and the job moves to the quality check');
select pg_temp.expect(not (app_private.accessory_delivery_gate(:'booking1') ->> 'ok')::boolean,
  'Delivery still waits while the check is open');
select pg_temp.expect_error(format('select public.record_accessory_qc(%L, %s, %L)', :'job1', pg_temp.v(:'job1'),
    '{"No scratches or marks": true}'), 'ACCESSORY_QC_INCOMPLETE', 'every check must be answered');
select pg_temp.expect_error(format('select public.record_accessory_qc(%L, %s, %L)', :'job1', pg_temp.v(:'job1'),
    '{"No scratches or marks": true, "Wiring safe and hidden": false, "Works as it should": true}'),
  'ACCESSORY_QC_NOTE_REQUIRED', 'a failed check needs a note');
select public.record_accessory_qc(:'job1', pg_temp.v(:'job1'),
  '{"No scratches or marks": true, "Wiring safe and hidden": false, "Works as it should": true}', 'Dash cam wire loose');
select pg_temp.expect((select stage = 'FITTING' and qc_fail_count = 1 from pg_temp.job(:'job1')), 'a failed check sends it back to fitting');
select public.mark_accessories_fitted(:'job1', pg_temp.v(:'job1'));
select pg_temp.expect((select stage from pg_temp.job(:'job1')) = 'QC', 'after rework it goes back to the check');
select pg_temp.job_file(:'job1', :'exe') as photo2 \gset
select pg_temp.expect((public.record_accessory_qc(:'job1', pg_temp.v(:'job1'),
    '{"No scratches or marks": true, "Wiring safe and hidden": true, "Works as it should": true}', null,
    array[:'photo2']::uuid[]) ->> 'passed')::boolean, 'the check passes');
select pg_temp.expect((select stage = 'DONE' and completed_at is not null and qc_by = :'exe' from pg_temp.job(:'job1')), 'the job is done');
select pg_temp.expect((app_private.accessory_delivery_gate(:'booking1') ->> 'ok')::boolean, 'Delivery''s accessories line is now ok');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'sc' and resource_id = :'job1'
                              and event_type = 'accessories.fitted'), 'the Sales Consultant is told');
select pg_temp.expect(exists (select 1 from public.activities where metadata ->> 'accessory_job_id' = :'job1'
                              and activity_type = 'ACCESSORIES_FITTED'), 'the customer''s history shows it');

-- ------------------------------------------------------------------ a fitted item comes back
select pg_temp.expect_error(format('select public.remove_accessory_job_item(%L, %s, %L)', :'item_c',
    (select version from pg_temp.item(:'item_c')), 'no'), 'ACCESSORY_REASON_REQUIRED', 'a return needs a reason');
select public.remove_accessory_job_item(:'item_c', (select version from pg_temp.item(:'item_c')), 'Customer does not want it');
select pg_temp.expect((select status = 'FITTED' and return_requested_by = :'exe' from pg_temp.item(:'item_c')),
  'a fitted item is not removed: the Manager is asked');
select pg_temp.stock(:'acc_c', :'demo') as c_before \gset
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000a001');
select public.decide_accessory_return(:'item_c', (select version from pg_temp.item(:'item_c')), true);
select pg_temp.expect((select status = 'CANCELLED' and returned_by = :'mgr' from pg_temp.item(:'item_c'))
  and pg_temp.stock(:'acc_c', :'demo') = :'c_before'::int + 1,
  'the Manager approves the return; the part goes back to stock');
select pg_temp.expect((select (app_private.booking_payment_summary(b) ->> 'payable')::numeric from public.bookings b where b.id = :'booking1')
                      = :'due_before'::numeric, 'and the customer no longer owes for it');

-- ------------------------------------------------------------------ Sales asks; a cancelled booking closes its job
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000a003');
select public.save_quotation(null, null, :'lead2', jsonb_build_array(
  jsonb_build_object('item_type', 'VEHICLE', 'description', 'Ex-showroom', 'quantity', 1, 'unit_price', 900000)),
  gen_random_uuid()) is not null as saved2 \gset
reset role;
update public.quotations set status = 'ACCEPTED' where lead_id = :'lead2';
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000a003');
select (public.create_booking_from_quotation(q.id, q.version, 1000, false, false, current_date + 9, gen_random_uuid(), :'variant', 'Red')
  ->> 'id') as booking2 from public.quotations q where q.lead_id = :'lead2' order by q.created_at desc limit 1 \gset
select pg_temp.expect(not exists (select 1 from public.accessory_fitment_jobs where booking_id = :'booking2'),
  'a booking without accessories opens no job');
select public.request_accessory_change(:'booking2', 'Customer wants floor mats too');
select id as job2 from public.accessory_fitment_jobs where booking_id = :'booking2' \gset
select pg_temp.expect((select sales_note = 'Customer wants floor mats too' from pg_temp.job(:'job2')),
  'Sales asks the desk; a job opens with the request');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000a002');
select public.add_accessory_job_item(:'booking2', :'acc_a', 1, :'price_a'::numeric);
select pg_temp.expect((select approval_status from public.booking_accessories where booking_id = :'booking2') = 'NOT_NEEDED',
  'at MRP no approval is needed');
reset role;
update public.bookings set status = 'CANCELLED' where id = :'booking2';
select pg_temp.expect((select stage = 'CANCELLED' from pg_temp.job(:'job2'))
  and (select bool_and(status = 'CANCELLED') from public.booking_accessories where booking_id = :'booking2'),
  'cancelling the booking closes its job and its items');

-- ------------------------------------------------------------------ counter sales
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000a002');
select pg_temp.stock(:'acc_a', :'demo') as a_now \gset
select pg_temp.expect_error(format('select public.create_accessory_counter_sale(%L, gen_random_uuid())', jsonb_build_object(
    'branch_id', :'demo', 'walk_in_name', 'QA Walk-in', 'walk_in_phone', '12345', 'payment_mode', 'CASH',
    'lines', jsonb_build_array(jsonb_build_object('accessory_id', :'acc_a', 'quantity', 1, 'unit_price', :'price_a'::numeric)))),
  'ACCESSORY_SALE_CUSTOMER_REQUIRED', 'a walk-in needs a name and a mobile number');
select (public.create_accessory_counter_sale(jsonb_build_object(
    'branch_id', :'demo', 'walk_in_name', 'QA Walk-in', 'walk_in_phone', '9876500001', 'payment_mode', 'UPI',
    'payment_reference', 'UPI-QA-1', 'dms_bill_number', 'DMS-QA-1', 'needs_fitting', true, 'fitting_on', current_date,
    'lines', jsonb_build_array(jsonb_build_object('accessory_id', :'acc_a', 'quantity', 1,
      'unit_price', round(:'price_a'::numeric * 0.95)))),
  '00000000-0000-4000-8000-0000000aa301') ->> 'id') as sale1 \gset
select pg_temp.expect((select status = 'COMPLETED' and sale_number like 'CS-%' from public.accessory_counter_sales where id = :'sale1')
  and pg_temp.stock(:'acc_a', :'demo') = :'a_now'::int - 1
  and exists (select 1 from public.accessory_stock_movements m join public.accessory_counter_sale_lines l
              on l.id = m.counter_sale_line_id where l.counter_sale_id = :'sale1' and m.movement_type = 'SOLD'),
  'a counter sale within the limit is done at once; the stock goes out as Sold');
select pg_temp.expect((select assigned_user_id = :'exe' and stage = 'OPEN' from public.accessory_fitment_jobs
                       where counter_sale_id = :'sale1'), 'fitting asked for: a job opens for the seller');
select pg_temp.expect(((public.create_accessory_counter_sale('{}', '00000000-0000-4000-8000-0000000aa301')) ->> 'replayed')::boolean,
  'the same sale again is not sold twice');
select (public.create_accessory_counter_sale(jsonb_build_object(
    'branch_id', :'demo', 'customer_id', (select customer_id from public.bookings where id = :'booking1'), 'payment_mode', 'CASH',
    'lines', jsonb_build_array(jsonb_build_object('accessory_id', :'acc_c', 'quantity', 1,
      'unit_price', round(:'price_c'::numeric * 0.5)))),
  gen_random_uuid()) ->> 'id') as sale2 \gset
select pg_temp.expect((select status from public.accessory_counter_sales where id = :'sale2') = 'PENDING_APPROVAL',
  'half price waits for the Manager');
select pg_temp.expect_error(format('select public.cancel_accessory_counter_sale(%L, %s, %L)', :'sale1', pg_temp.sale_version(:'sale1'),
    'Customer returned it'), 'ACCESSORIES_LEAD_REQUIRED', 'the Executive cannot cancel a sale');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000a001');
select pg_temp.stock(:'acc_c', :'demo') as c_now \gset
select public.decide_accessory_counter_sale(:'sale2', pg_temp.sale_version(:'sale2'), true, 'Regular customer');
select pg_temp.expect((select status from public.accessory_counter_sales where id = :'sale2') = 'COMPLETED'
  and pg_temp.stock(:'acc_c', :'demo') = :'c_now'::int - 1, 'approved: the sale is done and the stock goes out');
select pg_temp.expect(exists (select 1 from public.activities where metadata ->> 'counter_sale_id' = :'sale2'),
  'the customer''s history shows the counter sale');
select public.cancel_accessory_counter_sale(:'sale1', pg_temp.sale_version(:'sale1'), 'Customer returned it');
select pg_temp.expect(pg_temp.stock(:'acc_a', :'demo') = :'a_now'::int
  and (select stage from public.accessory_fitment_jobs where counter_sale_id = :'sale1') = 'CANCELLED',
  'the Manager cancels a sale: the stock comes back and its fitting job closes');

-- ------------------------------------------------------------------ reads, performance, reports, alerts
select pg_temp.expect((public.get_accessories_dashboard() -> 'kpis') is not null
  and jsonb_typeof(public.get_accessories_dashboard() -> 'team') = 'array', 'the Manager''s dashboard loads with the team');
select pg_temp.expect((public.get_accessories_performance(current_date, current_date, :'exe') -> 'kpis' ->> 'jobs_done')::int >= 1,
  'the Manager sees the Executive''s jobs done');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000a002');
select pg_temp.expect((public.get_accessories_performance(current_date, current_date) -> 'kpis' ->> 'jobs_done')::int >= 1
  and public.get_accessories_performance(current_date, current_date) -> 'people' = 'null'::jsonb,
  'the Executive sees their own numbers only');
select pg_temp.expect_error(format('select public.get_accessories_performance(null, null, %L)', :'mgr'),
  'ACCESSORIES_LEAD_REQUIRED', 'the Executive cannot read another person''s numbers');
select pg_temp.expect_error(format('select public.request_report_export(%L, null, gen_random_uuid(), %L, current_date, current_date)',
    'ACCESSORY_TEAM', 'CSV'), 'REPORT_EXPORT_PERMISSION_REQUIRED', 'the team report is the Manager''s');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000a001');
select pg_temp.expect(bool_and(jsonb_typeof(app_private.accessories_report_rows(jsonb_populate_record(null::public.report_exports,
    jsonb_build_object('id', gen_random_uuid(), 'organization_id', :'org', 'report_key', k, 'requested_by', :'mgr',
      'period_from', current_date - 30, 'period_to', current_date)))) = 'array'),
  'every accessories report builds')
from unnest(array['ACCESSORY_SALES', 'ACCESSORY_PER_CAR', 'ACCESSORY_FITTING', 'ACCESSORY_STOCK', 'ACCESSORY_ORDERS',
                  'ACCESSORY_RETURNS', 'ACCESSORY_TEAM']) k;
select pg_temp.expect(public.request_report_export('ACCESSORY_TEAM', null, gen_random_uuid(), 'CSV', current_date - 7, current_date)
  is not null, 'the Manager can ask for the team report');
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000a003');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_customer_accessories_cards(
    (select customer_id from public.bookings where id = :'booking1'))) card
    where card ->> 'booking_id' = :'booking1' and (card ->> 'can_request')::boolean),
  'Customer 360 shows the booking''s accessories card to its Sales Consultant');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000a002');
select pg_temp.expect(not coalesce((public.get_master_data_request_page('PENDING', 1, 25) ->> 'can_decide_any')::boolean, false),
  'an Accessories Executive is not offered Approve on catalogue requests');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000a001');
select pg_temp.expect((public.get_master_data_request_page('PENDING', 1, 25) ->> 'can_decide_any')::boolean,
  'the Accessories Manager is offered Approve');
reset role;
select pg_temp.expect((app_private.accessories_reorder_alerts(:'org') ->> 'branches')::int >= 0, 'the reorder alert runs');
select pg_temp.expect(app_private.report_email_kind('accessories_manager') = 'ACCESSORIES'
  and app_private.report_email_payload(:'org', :'mgr', 'accessories_manager', 'WEEKLY', current_date - 7, current_date - 1)
      ->> 'headline' is not null, 'the Accessories Manager gets the weekly report email');

rollback;
