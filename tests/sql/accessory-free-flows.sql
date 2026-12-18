-- Free accessories per showroom (owner decision 2026-12-18) against the local database, as the real
-- demo users, inside one transaction that is rolled back (nothing is kept). Needs the demo
-- organization "Go Digital Demo Motors (Test Only)" and its Accessories Manager.
--
--   npm run test:accessories-free:sql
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

create temp table ctx as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Whitefield Showroom') as wf,
  (select id from public.profiles where email = 'accessories-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'accessories-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc,
  (select id from public.profiles where email = 'accessories-executive@sapphire.demo.go-digital.invalid') as other
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where org is not null and demo is not null and wf is not null
  and mgr is not null and exe is not null and sc is not null and other is not null) = 1,
  'demo organization, two showrooms and the people exist');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000f001'::uuid, mgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f002'::uuid, exe, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f003'::uuid, sc, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f004'::uuid, other, now(), now(), 'aal2'::auth.aal_level from ctx;
select mgr as mgr, exe as exe, sc as sc, other as other, org as org, demo as demo, wf as wf from ctx \gset

select l.id as lead1 from public.leads l
where l.organization_id = :'org' and l.assigned_user_id = :'sc' and l.branch_id = :'demo'
  and l.customer_id is not null and l.lifecycle_status <> 'Lost' and l.deleted_at is null
  and not exists (select 1 from public.bookings b where b.lead_id = l.id)
order by l.created_at desc limit 1 \gset
select v.id as variant from public.vehicle_variants v where v.organization_id = :'org' and v.active
order by v.created_at limit 1 \gset
select (array_agg(a.id order by a.part_number))[1] as acc_a, (array_agg(a.id order by a.part_number))[2] as acc_b
from public.accessories a where a.organization_id = :'org' and a.active and a.price between 500 and 50000 \gset
select price as price_a from public.accessories where id = :'acc_a' \gset
select price as price_b from public.accessories where id = :'acc_b' \gset
-- Start from nothing set for these two items.
delete from public.accessory_free_settings where accessory_id in (:'acc_a', :'acc_b');

-- ------------------------------------------------------------------ who can set it
select pg_temp.expect(has_function_privilege('authenticated', 'public.set_accessory_free(uuid, boolean, text, uuid[], date, text)', 'execute')
  and not has_function_privilege('anon', 'public.set_accessory_free(uuid, boolean, text, uuid[], date, text)', 'execute')
  and has_function_privilege('authenticated', 'public.get_accessory_free_settings(uuid)', 'execute'),
  'the app can set and read free items; signed-out callers cannot');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000f002');
select pg_temp.expect_error(format('select public.set_accessory_free(%L, true, %L)', :'acc_a', 'ALL'),
  'ACCESSORIES_LEAD_REQUIRED', 'an Accessories Executive cannot mark an item free');
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000f003');
select pg_temp.expect_error(format('select public.set_accessory_free(%L, true, %L)', :'acc_a', 'ALL'),
  'ACCESSORIES_PERMISSION_REQUIRED', 'a Sales Consultant cannot mark an item free');
select pg_temp.act_as(:'other', '00000000-0000-4000-8000-00000000f004');
select pg_temp.expect_error(format('select public.get_accessory_free_settings(%L)', :'acc_a'),
  'ACCESSORY_NOT_FOUND', 'another dealership cannot read the item''s free setting');

-- ------------------------------------------------------------------ bad input
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000f001');
select pg_temp.expect_error(format('select public.set_accessory_free(%L, true, %L, array[%L]::uuid[])', :'acc_a', 'ALL', :'demo'),
  'INVALID_ACCESSORY_FREE', 'all showrooms takes no showroom list');
select pg_temp.expect_error(format('select public.set_accessory_free(%L, true, %L, array[%L, %L]::uuid[])', :'acc_a', 'ONE', :'demo', :'wf'),
  'INVALID_ACCESSORY_FREE', 'one showroom takes exactly one');
select pg_temp.expect_error(format('select public.set_accessory_free(%L, true, %L, %L::uuid[])', :'acc_a', 'SELECTED', '{}'),
  'INVALID_ACCESSORY_FREE', 'selected showrooms needs at least one');
select pg_temp.expect_error(format('select public.set_accessory_free(%L, false, %L, %L::uuid[], current_date + 5)', :'acc_a', 'ALL', '{}'),
  'INVALID_ACCESSORY_FREE', 'a free-until date only goes with free');
select pg_temp.expect_error(format('select public.set_accessory_free(%L, true, %L, %L::uuid[], current_date - 1)', :'acc_a', 'ALL', '{}'),
  'INVALID_ACCESSORY_FREE', 'a free-until date cannot be in the past');
select pg_temp.expect_error(format('select public.set_accessory_free(%L, true, %L, array[%L]::uuid[])', :'acc_a', 'ONE', :'wf'),
  'BRANCH_SCOPE_DENIED', 'a one-showroom manager cannot set another showroom');

-- ------------------------------------------------------------------ head office and showrooms
-- The demo manager covers one showroom, so "all" is saved for that showroom only.
select public.set_accessory_free(:'acc_a', true, 'ALL', '{}', null, 'Diwali offer') is not null as saved \gset
select pg_temp.expect((select count(*) = 1 and bool_and(branch_id = :'demo' and is_free)
                       from public.accessory_free_settings where accessory_id = :'acc_a' and deleted_at is null),
  'a one-showroom manager''s "all showrooms" is saved for their showroom only');
reset role;
-- Head office: the same manager with every showroom (set as the platform, not as themselves).
select set_config('request.jwt.claims', '{"role":"service_role"}', true) is not null as reset_claims \gset
update public.user_role_assignments set data_scope = 'ALL_BRANCHES', scope_branch_id = null
where user_id = :'mgr' and organization_id = :'org' and active;
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000f001');
select public.set_accessory_free(:'acc_b', true, 'ALL', '{}', null, 'Head office') is not null as saved \gset
select pg_temp.expect((select count(*) = 1 and bool_and(branch_id is null and is_free)
                       from public.accessory_free_settings where accessory_id = :'acc_b' and deleted_at is null),
  'head office''s "all showrooms" is one default that covers showrooms opened later');
select pg_temp.expect((app_private.accessory_free_state(:'org', :'acc_b', :'wf') ->> 'source') = 'ALL'
  and (app_private.accessory_free_state(:'org', :'acc_b', :'demo') ->> 'free')::boolean,
  'every showroom gets head office''s free item');
select public.set_accessory_free(:'acc_b', false, 'ONE', array[:'demo']::uuid[], null, 'Not here') is not null as saved \gset
select pg_temp.expect(not (app_private.accessory_free_state(:'org', :'acc_b', :'demo') ->> 'free')::boolean
  and (app_private.accessory_free_state(:'org', :'acc_b', :'demo') ->> 'source') = 'BRANCH'
  and (app_private.accessory_free_state(:'org', :'acc_b', :'wf') ->> 'free')::boolean,
  'a showroom''s own "paid" wins over head office; the other showrooms stay free');
select public.set_accessory_free(:'acc_b', null, 'ONE', array[:'demo']::uuid[]) is not null as saved \gset
select pg_temp.expect((app_private.accessory_free_state(:'org', :'acc_b', :'demo') ->> 'source') = 'ALL'
  and exists (select 1 from public.accessory_free_settings where accessory_id = :'acc_b' and branch_id = :'demo'
              and deleted_at is not null),
  'clearing a showroom''s own setting puts it back on head office (the row is kept, marked removed)');
select public.set_accessory_free(:'acc_b', true, 'SELECTED', array[:'demo', :'wf']::uuid[], current_date + 3, 'Weekend')
  is not null as saved \gset
select pg_temp.expect((select count(*) from public.accessory_free_settings
                       where accessory_id = :'acc_b' and branch_id is not null and deleted_at is null) = 2,
  'selected showrooms are saved one per showroom');
reset role;
update public.accessory_free_settings set free_until = current_date - 1, updated_at = now()
where accessory_id = :'acc_b' and branch_id = :'wf' and deleted_at is null;
select pg_temp.expect((app_private.accessory_free_state(:'org', :'acc_b', :'wf') ->> 'source') = 'ALL',
  'once a showroom''s free-until date passes, head office''s setting counts again');
select pg_temp.expect(exists (select 1 from public.audit_logs where resource_id = :'acc_b' and action = 'accessory.free_set')
  and exists (select 1 from public.audit_logs where resource_id = :'acc_b' and action = 'accessory.paid_set')
  and exists (select 1 from public.audit_logs where resource_id = :'acc_b' and action = 'accessory.free_cleared'),
  'every change is audited');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000f001');
select pg_temp.expect((public.get_accessory_free_settings(:'acc_b') -> 'head_office' ->> 'is_free')::boolean
  and jsonb_array_length(public.get_accessory_free_settings(:'acc_b') -> 'showrooms') >= 2,
  'the catalogue dialog reads head office and each showroom');
select pg_temp.expect(exists (
    select 1 from jsonb_array_elements(public.get_accessory_catalogue_page(null, null, null, true, 1, 100) -> 'rows') row_value
    where row_value ->> 'id' = :'acc_b' and (row_value -> 'free' -> 'head_office' ->> 'is_free')::boolean),
  'the catalogue list shows the item as free');

-- ------------------------------------------------------------------ Sales
-- acc_a: head office free; acc_b: the demo showroom free until a few days from now.
select public.set_accessory_free(:'acc_a', true, 'ALL', '{}') is not null as saved \gset
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000f003');
select pg_temp.expect(exists (
    select 1 from jsonb_array_elements(public.get_accessory_picker(null, null, :'demo', null) -> 'items') item
    where item ->> 'id' = :'acc_a' and (item -> 'free' ->> 'free')::boolean),
  'the quotation picker marks the item free for the showroom');
select (public.save_quotation(null, null, :'lead1', jsonb_build_array(
    jsonb_build_object('item_type', 'VEHICLE', 'description', 'Ex-showroom', 'quantity', 1, 'unit_price', 1000000),
    jsonb_build_object('item_type', 'ACCESSORY', 'description', 'Free item', 'quantity', 2,
      'unit_price', :'price_a'::numeric, 'adjustment', 0, 'accessory_id', :'acc_a')),
  gen_random_uuid()) ->> 'id') as quote1 \gset
select pg_temp.expect((select free_offer and adjustment = -(quantity * unit_price) and unit_price = :'price_a'::numeric
                       from public.quotation_items where quotation_id = :'quote1' and accessory_id = :'acc_a'),
  'the server prices a free item at nothing, keeping its list price');
select pg_temp.expect((select total_amount = 1000000 and approval_status = 'NOT_REQUIRED'
                       from public.quotations where id = :'quote1'),
  'the customer pays nothing for it, and it is not a discount to approve');
select pg_temp.expect(exists (
    select 1 from jsonb_array_elements(app_private.get_sales_consultant_quotation_workspace_page(:'org', :'sc',
      array[:'demo']::uuid[], true, null, 'ALL', 1, 25, 'updated:desc') -> 'records') record_row,
      jsonb_array_elements(record_row -> 'items') item_row
    where record_row ->> 'id' = :'quote1' and (item_row ->> 'free_offer')::boolean),
  'the quotation list carries the free mark');
reset role;
update public.quotations set status = 'ACCEPTED' where id = :'quote1';
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000f003');
select (public.create_booking_from_quotation(:'quote1', (select version from public.quotations where id = :'quote1'),
  25000, false, false, current_date + 6, gen_random_uuid(), :'variant', 'White') ->> 'id') as booking1 \gset
select pg_temp.expect((select free_offer and unit_price = 0 and quantity = 2 and mrp = :'price_a'::numeric
                              and discount = 2 * :'price_a'::numeric
                       from public.booking_accessories where booking_id = :'booking1' and accessory_id = :'acc_a'),
  'the booking copies the free item at nothing, with its list price kept');
select pg_temp.expect(exists (
    select 1 from jsonb_array_elements(public.get_booking_accessories_card(:'booking1') -> 'items') item
    where item ->> 'accessory_id' = :'acc_a' and (item ->> 'free_offer')::boolean),
  'the booking''s Accessories card shows it as free');

-- ------------------------------------------------------------------ desk adds after booking
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000f002');
select (public.add_accessory_job_item(:'booking1', :'acc_b', 1, round(:'price_b'::numeric * 0.5)) ->> 'item_id') as item_b \gset
select pg_temp.expect((select free_offer and unit_price = 0 and approval_status = 'NOT_NEEDED'
                       from public.booking_accessories where id = :'item_b'),
  'an item the desk adds is free at a showroom where it is free, with no discount to approve');

rollback;
