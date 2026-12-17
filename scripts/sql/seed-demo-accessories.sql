-- Demo data for the Accessories desk, "Go Digital Demo Motors (Test Only)" only.
-- Undo with scripts/sql/unseed-demo-accessories.sql. Needs the Accessories Manager demo user
-- (scripts/sql/demo-accessories-manager-users.sql).
--
-- The work is done through the desk's own functions, as the demo Accessories Manager and Executive,
-- so stock, movements, timelines and numbers are what the screens would make. Before changing
-- anything it writes one accessory_events row (event 'demo_seed') holding the catalogue, branch
-- stock, booking accessories, fitting jobs and settings as they were, and the ids of everything it
-- adds; the unseed restores from it. Run it once; a second run stops with "already seeded".
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-demo-accessories.sql
--
-- What it gives the desk:
--   * our cost and HSN on every item, model-specific items that fit only their model;
--   * Essential and Premium packs for Nexon, Harrier and Punch;
--   * three suppliers and supplier orders at every step (draft, with the Manager, placed, part
--     received, received, cancelled);
--   * the fitting jobs spread over the stages: not taken, waiting for parts, ready, fitting, in the
--     quality check (one failed once), done; the Executive owns about half;
--   * items the desk added after booking, one above the Executive's limit waiting for the Manager;
--   * counter sales over the last six weeks, one waiting for the Manager and one cancelled;
--   * low stock in each branch, so the reorder list is not empty.

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.profiles where email = 'accessories-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'accessories-executive@demo.go-digital.invalid') as exe,
  -- The demo Accessories people work the Demo Showroom only, so every desk record is there.
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if (select count(*) from ctx where org is not null and mgr is not null and exe is not null
        and demo is not null) <> 1 then
    raise exception 'Demo organization, branches or Accessories demo users not found';
  end if;
  if exists (select 1 from public.accessory_events event_row, ctx
             where event_row.organization_id = ctx.org and event_row.event = 'demo_seed') then
    raise exception 'Accessories demo data is already seeded; run unseed-demo-accessories.sql first';
  end if;
end;
$check$;

-- The snapshot: what the seed changes in place, as it was.
insert into public.accessory_events (organization_id, event, metadata)
select ctx.org, 'demo_seed', jsonb_build_object(
  'started_at', now(),
  'accessories', coalesce((select jsonb_agg(to_jsonb(row_value)) from public.accessories row_value
                           where row_value.organization_id = ctx.org), '[]'::jsonb),
  'stock', coalesce((select jsonb_agg(to_jsonb(row_value)) from public.accessory_branch_stock row_value
                     where row_value.organization_id = ctx.org), '[]'::jsonb),
  'booking_accessories', coalesce((select jsonb_agg(to_jsonb(row_value)) from public.booking_accessories row_value
                                   where row_value.organization_id = ctx.org), '[]'::jsonb),
  'jobs', coalesce((select jsonb_agg(to_jsonb(row_value)) from public.accessory_fitment_jobs row_value
                    where row_value.organization_id = ctx.org), '[]'::jsonb),
  'settings', (select to_jsonb(row_value) from public.accessories_settings row_value
               where row_value.organization_id = ctx.org))
from ctx;

-- A session for each demo user while the seed runs; removed again before it commits.
create temp table seed_sessions on commit drop as
select gen_random_uuid() as id, mgr as user_id from ctx union all
select gen_random_uuid(), exe from ctx;
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select id, user_id, now(), now(), 'aal2'::auth.aal_level from seed_sessions;
create function pg_temp.act_as(target_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', target_user, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', (select id from seed_sessions where user_id = target_user))::text, true);
$$;
create function pg_temp.acc(item_name text) returns uuid language sql as $$
  select accessory_row.id from public.accessories accessory_row, ctx
  where accessory_row.organization_id = ctx.org and accessory_row.name = item_name;
$$;
create function pg_temp.model(model_name text) returns uuid language sql as $$
  select model_row.id from public.vehicle_models model_row, ctx
  where model_row.organization_id = ctx.org and model_row.name = model_name
  order by model_row.created_at limit 1;
$$;
create function pg_temp.job_v(job_id uuid) returns bigint language sql as $$
  select version from public.accessory_fitment_jobs where id = job_id;
$$;
create function pg_temp.order_v(order_id uuid) returns bigint language sql as $$
  select version from public.accessory_purchase_orders where id = order_id;
$$;

do $seed$
declare
  c record;
  manager_items constant text[] := array['Premium seat covers', '3D floor mats (set of 5)', 'Rear spoiler',
    'Body side moulding', 'Chrome door visors', 'Roof rails'];
  model_names constant text[] := array['Nexon', 'Harrier', 'Punch'];
  model_name text;
  item_name text;
  supplier_a uuid; supplier_b uuid; supplier_c uuid;
  order_id uuid;
  line_id uuid;
  job record;
  job_ids uuid[];
  index_value integer := 0;
  target_booking uuid;
  item_result jsonb;
  added_jobs uuid[] := '{}';
  sale_id uuid;
  sale_ids uuid[] := '{}';
  order_ids uuid[] := '{}';
  supplier_ids uuid[] := '{}';
  pack_ids uuid[] := '{}';
  customer uuid;
begin
  select * into c from ctx;

  -- ---------------------------------------------------------------- catalogue: cost, HSN, fits
  perform pg_temp.act_as(c.mgr);
  update public.accessories accessory_row
  set cost_price = round(accessory_row.price * case accessory_row.category
                     when 'CAR_CARE' then 0.55 when 'ELECTRICAL' then 0.68 else 0.62 end),
      hsn_code = case accessory_row.category when 'ELECTRICAL' then '85258900' when 'CAR_CARE' then '34059000'
                   when 'SAFETY_UTILITY' then '84241000' else '87089900' end
  where accessory_row.organization_id = c.org;
  -- Seat covers, mats, spoilers and visors are cut for a model.
  foreach item_name in array manager_items loop
    foreach model_name in array model_names loop
      insert into public.accessory_models (organization_id, accessory_id, model_id)
      values (c.org, pg_temp.acc(item_name), pg_temp.model(model_name))
      on conflict do nothing;
    end loop;
  end loop;

  -- ---------------------------------------------------------------- packs per model
  foreach model_name in array model_names loop
    pack_ids := pack_ids || (public.save_accessory_pack(null, null, jsonb_build_object(
      'model_id', pg_temp.model(model_name), 'name', model_name || ' Essential', 'price', 13990, 'active', true,
      'items', jsonb_build_array(
        jsonb_build_object('accessory_id', pg_temp.acc('3D floor mats (set of 5)'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('Mud flaps (set of 4)'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('Body side moulding'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('Chrome door visors'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('Car care kit'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('First aid kit'), 'quantity', 1)))) ->> 'id')::uuid;
    pack_ids := pack_ids || (public.save_accessory_pack(null, null, jsonb_build_object(
      'model_id', pg_temp.model(model_name), 'name', model_name || ' Premium', 'price', 42990, 'active', true,
      'items', jsonb_build_array(
        jsonb_build_object('accessory_id', pg_temp.acc('Premium seat covers'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('3D floor mats (set of 5)'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('Dash camera (front + rear)'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('Ambient lighting kit'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('Rear spoiler'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('Wireless phone charger'), 'quantity', 1),
        jsonb_build_object('accessory_id', pg_temp.acc('Tyre inflator'), 'quantity', 1)))) ->> 'id')::uuid;
  end loop;

  -- ---------------------------------------------------------------- suppliers
  supplier_a := (public.save_accessory_supplier(null, null, jsonb_build_object('name', 'Tata Genuine Accessories (OEM)',
    'gstin', '29AAACT2727Q1ZW', 'contact_name', 'Parts desk', 'phone', '9800000101', 'lead_days', 7)) ->> 'id')::uuid;
  supplier_b := (public.save_accessory_supplier(null, null, jsonb_build_object('name', 'Autofurnish Bengaluru',
    'gstin', '29AAHCA1234B1Z2', 'contact_name', 'Order desk', 'phone', '9800000102', 'lead_days', 3)) ->> 'id')::uuid;
  supplier_c := (public.save_accessory_supplier(null, null, jsonb_build_object('name', 'Carcare Distributors',
    'gstin', '29AABCC5678D1Z9', 'contact_name', 'Sales', 'phone', '9800000103', 'lead_days', 5)) ->> 'id')::uuid;
  supplier_ids := array[supplier_a, supplier_b, supplier_c];

  -- ---------------------------------------------------------------- supplier orders at every step
  perform pg_temp.act_as(c.exe);
  -- Draft, not sent yet.
  order_id := (public.save_accessory_order(null, null, c.demo, supplier_b, current_date + 4, 'Low on mats and visors',
    jsonb_build_array(
      jsonb_build_object('accessory_id', pg_temp.acc('3D floor mats (set of 5)'), 'quantity', 6, 'unit_cost', 2160),
      jsonb_build_object('accessory_id', pg_temp.acc('Chrome door visors'), 'quantity', 6, 'unit_cost', 1730)),
    gen_random_uuid()) ->> 'id')::uuid;
  order_ids := order_ids || order_id;
  -- Sent to the Manager to place.
  order_id := (public.save_accessory_order(null, null, c.demo, supplier_a, current_date + 7, 'Dash cams for bookings',
    jsonb_build_array(
      jsonb_build_object('accessory_id', pg_temp.acc('Dash camera (front + rear)'), 'quantity', 5, 'unit_cost', 8150),
      jsonb_build_object('accessory_id', pg_temp.acc('Sunshades (set of 4)'), 'quantity', 8, 'unit_cost', 920)),
    gen_random_uuid()) ->> 'id')::uuid;
  perform public.update_accessory_order_status(order_id, pg_temp.order_v(order_id), 'SUBMIT');
  order_ids := order_ids || order_id;
  -- Placed, waiting for goods.
  order_id := (public.save_accessory_order(null, null, c.demo, supplier_a, current_date + 2, 'Roof rails and TPMS',
    jsonb_build_array(
      jsonb_build_object('accessory_id', pg_temp.acc('Roof rails'), 'quantity', 4, 'unit_cost', 6190),
      jsonb_build_object('accessory_id', pg_temp.acc('Tyre pressure monitor'), 'quantity', 4, 'unit_cost', 3730)),
    gen_random_uuid()) ->> 'id')::uuid;
  perform public.update_accessory_order_status(order_id, pg_temp.order_v(order_id), 'SUBMIT');
  perform pg_temp.act_as(c.mgr);
  perform public.update_accessory_order_status(order_id, pg_temp.order_v(order_id), 'PLACE', 'Ordered on the phone');
  order_ids := order_ids || order_id;
  -- Placed and part received.
  order_id := (public.save_accessory_order(null, null, c.demo, supplier_c, current_date - 1, 'Car care restock',
    jsonb_build_array(
      jsonb_build_object('accessory_id', pg_temp.acc('Car care kit'), 'quantity', 10, 'unit_cost', 1040),
      jsonb_build_object('accessory_id', pg_temp.acc('Ceramic coating'), 'quantity', 4, 'unit_cost', 8240)),
    gen_random_uuid()) ->> 'id')::uuid;
  perform public.update_accessory_order_status(order_id, pg_temp.order_v(order_id), 'PLACE');
  select id into line_id from public.accessory_purchase_order_lines
  where purchase_order_id = order_id and accessory_id = pg_temp.acc('Car care kit');
  perform pg_temp.act_as(c.exe);
  perform public.receive_accessory_order(order_id, pg_temp.order_v(order_id),
    jsonb_build_array(jsonb_build_object('line_id', line_id, 'quantity', 10)), 'Invoice CC-2231, coating to follow');
  order_ids := order_ids || order_id;
  -- Received in full.
  perform pg_temp.act_as(c.mgr);
  order_id := (public.save_accessory_order(null, null, c.demo, supplier_b, current_date, 'Seat covers',
    jsonb_build_array(jsonb_build_object('accessory_id', pg_temp.acc('Premium seat covers'), 'quantity', 6, 'unit_cost', 5570)),
    gen_random_uuid()) ->> 'id')::uuid;
  perform public.update_accessory_order_status(order_id, pg_temp.order_v(order_id), 'PLACE');
  perform public.receive_accessory_order(order_id, pg_temp.order_v(order_id),
    (select jsonb_agg(jsonb_build_object('line_id', id, 'quantity', quantity))
     from public.accessory_purchase_order_lines where purchase_order_id = order_id), 'Invoice AF-9182');
  order_ids := order_ids || order_id;
  -- Cancelled.
  order_id := (public.save_accessory_order(null, null, c.demo, supplier_c, current_date + 3, 'Fire extinguishers',
    jsonb_build_array(jsonb_build_object('accessory_id', pg_temp.acc('Fire extinguisher'), 'quantity', 10, 'unit_cost', 840)),
    gen_random_uuid()) ->> 'id')::uuid;
  perform public.update_accessory_order_status(order_id, pg_temp.order_v(order_id), 'CANCEL', 'Enough stock after the transfer');
  order_ids := order_ids || order_id;

  -- ---------------------------------------------------------------- more cars with accessories
  -- Four active bookings with an allocated car and no accessories get items the desk added.
  perform pg_temp.act_as(c.exe);
  for target_booking in
    select booking_row.id from public.bookings booking_row
    where booking_row.organization_id = c.org and booking_row.deleted_at is null
      and booking_row.status not in ('CANCELLED', 'DELIVERED')
      and not exists (select 1 from public.accessory_fitment_jobs job_row where job_row.booking_id = booking_row.id)
    order by booking_row.created_at desc, booking_row.id
    limit 4
  loop
    index_value := index_value + 1;
    perform public.add_accessory_job_item(target_booking, pg_temp.acc('Premium seat covers'), 1, 8990, null, gen_random_uuid());
    perform public.add_accessory_job_item(target_booking, pg_temp.acc('Reverse parking camera'), 1, 7490, null, gen_random_uuid());
    if index_value = 1 then
      -- Above the Executive's limit: waits for the Manager.
      perform public.add_accessory_job_item(target_booking, pg_temp.acc('Ceramic coating'), 1, 11990,
        'Customer asked for a festive price', gen_random_uuid());
    elsif index_value = 2 then
      item_result := public.add_accessory_job_item(target_booking, pg_temp.acc('Paint protection film (front)'), 1, 15990,
        'Matching the competitor quote', gen_random_uuid());
      perform pg_temp.act_as(c.mgr);
      perform public.decide_accessory_item((item_result ->> 'item_id')::uuid,
        (select version from public.booking_accessories where id = (item_result ->> 'item_id')::uuid), true, 'Approved for this customer');
      perform pg_temp.act_as(c.exe);
    end if;
    added_jobs := added_jobs || (select id from public.accessory_fitment_jobs where booking_id = target_booking);
  end loop;

  -- ---------------------------------------------------------------- jobs over the stages
  select array_agg(id order by job_number) into job_ids
  from public.accessory_fitment_jobs
  where organization_id = c.org and stage not in ('DONE', 'CANCELLED') and counter_sale_id is null;
  index_value := 0;
  for job in select * from public.accessory_fitment_jobs where id = any(job_ids) order by job_number loop
    index_value := index_value + 1;
    continue when index_value % 4 = 0;          -- left in the queue, not taken
    perform pg_temp.act_as(c.mgr);
    perform public.assign_accessory_jobs(array[job.id], case when index_value % 2 = 1 then c.exe else c.mgr end,
      'Please fit before delivery');
    perform pg_temp.act_as(case when index_value % 2 = 1 then c.exe else c.mgr end);
    begin
      perform public.reserve_accessory_parts(job.id, pg_temp.job_v(job.id));
    exception when others then
      null;   -- short on stock: the job stays waiting for parts
    end;
    if index_value in (2, 3, 5) then
      begin
        perform public.start_accessory_fitting(job.id, pg_temp.job_v(job.id),
          case index_value when 2 then 'Ravi (fitter)' when 3 then 'Imran (fitter)' else 'Ravi (fitter)' end, null);
        if index_value in (3, 5) then
          perform public.mark_accessories_fitted(job.id, pg_temp.job_v(job.id), null);
        end if;
        if index_value = 5 then
          perform public.record_accessory_qc(job.id, pg_temp.job_v(job.id),
            -- Every check answered; the second one fails.
            (select jsonb_object_agg(check_name, position_value <> 2)
             from unnest(coalesce((select qc_items from public.accessories_settings where organization_id = c.org),
                                  array['No scratches or marks', 'Wiring safe and hidden', 'Works as it should']))
                  with ordinality as check_row(check_name, position_value)),
            'Camera wire visible under the dash', null);
          perform public.mark_accessories_fitted(job.id, pg_temp.job_v(job.id), null);
        end if;
      exception when others then
        null;   -- waiting for the car or parts: stays where it is
      end;
    end if;
  end loop;

  -- ---------------------------------------------------------------- counter sales
  perform pg_temp.act_as(c.exe);
  select booking_row.customer_id into customer from public.bookings booking_row
  where booking_row.organization_id = c.org and booking_row.status = 'DELIVERED' and booking_row.deleted_at is null
  order by booking_row.created_at desc limit 1;
  sale_ids := sale_ids || (public.create_accessory_counter_sale(jsonb_build_object(
    'branch_id', c.demo, 'walk_in_name', 'Suresh Kumar', 'walk_in_phone', '9876500011', 'payment_mode', 'UPI',
    'payment_reference', 'UPI-48211', 'dms_bill_number', 'DMS-CS-1101',
    'lines', jsonb_build_array(
      jsonb_build_object('accessory_id', pg_temp.acc('Car care kit'), 'quantity', 1, 'unit_price', 1890),
      jsonb_build_object('accessory_id', pg_temp.acc('Steering wheel cover'), 'quantity', 1, 'unit_price', 990))),
    gen_random_uuid()) ->> 'id')::uuid;
  sale_ids := sale_ids || (public.create_accessory_counter_sale(jsonb_build_object(
    'branch_id', c.demo, 'walk_in_name', 'Lakshmi Rao', 'walk_in_phone', '9876500012', 'payment_mode', 'CARD',
    'dms_bill_number', 'DMS-CS-1102', 'needs_fitting', true, 'fitting_on', current_date + 1,
    'lines', jsonb_build_array(
      jsonb_build_object('accessory_id', pg_temp.acc('Reverse parking camera'), 'quantity', 1, 'unit_price', 7190))),
    gen_random_uuid()) ->> 'id')::uuid;
  sale_ids := sale_ids || (public.create_accessory_counter_sale(jsonb_build_object(
    'branch_id', c.demo, 'walk_in_name', 'Arjun Shetty', 'walk_in_phone', '9876500013', 'payment_mode', 'CASH',
    'dms_bill_number', 'DMS-CS-2201',
    'lines', jsonb_build_array(
      jsonb_build_object('accessory_id', pg_temp.acc('Tyre inflator'), 'quantity', 1, 'unit_price', 2990),
      jsonb_build_object('accessory_id', pg_temp.acc('First aid kit'), 'quantity', 2, 'unit_price', 790))),
    gen_random_uuid()) ->> 'id')::uuid;
  if customer is not null then
    -- Half price: waits for the Manager.
    sale_ids := sale_ids || (public.create_accessory_counter_sale(jsonb_build_object(
      'branch_id', c.demo, 'customer_id', customer, 'payment_mode', 'BANK_TRANSFER', 'note', 'Delivered last month, wants a deal',
      'lines', jsonb_build_array(
        jsonb_build_object('accessory_id', pg_temp.acc('Ambient lighting kit'), 'quantity', 1, 'unit_price', 2990))),
      gen_random_uuid()) ->> 'id')::uuid;
  end if;
  sale_ids := sale_ids || (public.create_accessory_counter_sale(jsonb_build_object(
    'branch_id', c.demo, 'walk_in_name', 'Meena Iyer', 'walk_in_phone', '9876500014', 'payment_mode', 'UPI',
    'payment_reference', 'UPI-48977',
    'lines', jsonb_build_array(jsonb_build_object('accessory_id', pg_temp.acc('Sunshades (set of 4)'), 'quantity', 1, 'unit_price', 1490))),
    gen_random_uuid()) ->> 'id')::uuid;
  perform pg_temp.act_as(c.mgr);
  perform public.cancel_accessory_counter_sale(sale_ids[array_length(sale_ids, 1)],
    (select version from public.accessory_counter_sales where id = sale_ids[array_length(sale_ids, 1)]),
    'Wrong size, customer returned it');
  -- More sales spread over the past six weeks, so the weekly chart has a shape.
  perform pg_temp.act_as(c.exe);
  for index_value in 1..10 loop
    sale_id := (public.create_accessory_counter_sale(jsonb_build_object(
      'branch_id', c.demo,
      'walk_in_name', 'Walk-in customer ' || index_value, 'walk_in_phone', '98765000' || lpad((20 + index_value)::text, 2, '0'),
      'payment_mode', case when index_value % 2 = 0 then 'CASH' else 'UPI' end,
      'dms_bill_number', 'DMS-CS-3' || lpad(index_value::text, 3, '0'),
      'lines', jsonb_build_array(jsonb_build_object(
        'accessory_id', pg_temp.acc((array['Fire extinguisher', 'Bumper corner protectors', 'Boot organiser',
          'Anti-theft steering lock', 'Wireless phone charger'])[1 + index_value % 5]),
        'quantity', 1,
        'unit_price', (select price from public.accessories where id = pg_temp.acc((array['Fire extinguisher',
          'Bumper corner protectors', 'Boot organiser', 'Anti-theft steering lock', 'Wireless phone charger'])[1 + index_value % 5]))))),
      gen_random_uuid()) ->> 'id')::uuid;
    update public.accessory_counter_sales
    set sold_at = now() - make_interval(days => index_value * 4), created_at = now() - make_interval(days => index_value * 4)
    where id = sale_id;
    sale_ids := sale_ids || sale_id;
  end loop;

  -- Low stock so the reorder list has work: a few items under their reorder level.
  update public.accessory_branch_stock stock_row
  set quantity = 1
  where stock_row.organization_id = c.org and stock_row.branch_id = c.demo
    and stock_row.accessory_id in (pg_temp.acc('Boot organiser'), pg_temp.acc('Steering wheel cover'));

  update public.accessory_events
  set metadata = metadata || jsonb_build_object('added', jsonb_build_object(
    'packs', to_jsonb(pack_ids), 'suppliers', to_jsonb(supplier_ids), 'orders', to_jsonb(order_ids),
    'sales', to_jsonb(sale_ids), 'jobs', to_jsonb(added_jobs)))
  where organization_id = c.org and event = 'demo_seed';
end;
$seed$;

select set_config('request.jwt.claims', '', true);
delete from auth.sessions where id in (select id from seed_sessions);

select format('Accessories demo: %s packs, %s suppliers, %s orders, %s jobs, %s counter sales',
  (select count(*) from public.accessory_packs, ctx where organization_id = ctx.org),
  (select count(*) from public.accessory_suppliers, ctx where organization_id = ctx.org),
  (select count(*) from public.accessory_purchase_orders, ctx where organization_id = ctx.org),
  (select count(*) from public.accessory_fitment_jobs, ctx where organization_id = ctx.org),
  (select count(*) from public.accessory_counter_sales, ctx where organization_id = ctx.org));

commit;
