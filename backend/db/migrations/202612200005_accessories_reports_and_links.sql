-- Accessories desk, part 5 (owner plan 2026-12-17): My Performance, reports, the reorder alert and
-- the places outside the desk that worked accessories the old way. Shared functions are patched from
-- their live definition; each anchor must match exactly once, and a patch already applied is skipped.
--   * booking accessories are added and fitted only on the desk (USE_ACCESSORIES_DESK),
--   * the catalogue, categories and reorder levels are the Accessories Manager's,
--   * a stock correction (ADJUST) is the Manager's; receiving stays with the desk,
--   * reports: sales, per car, fitting register, stock, supplier orders, returns, team (Manager),
--   * the Owner's operations overview counts fitting jobs; the Manager gets the report email.

-- ------------------------------------------------------------------ old paths: moved to the desk
do $patch$
declare
  target regprocedure;
  definition text;
  new_text text := $n$begin
  -- Booking accessories are added and fitted on the Accessories desk (owner plan 2026-12-17).
  raise exception using errcode = '42501', message = 'USE_ACCESSORIES_DESK';
$n$;
begin
  foreach target in array array[
    'public.add_booking_accessory(uuid,uuid,integer,numeric)'::regprocedure,
    'public.update_booking_accessory_fitment(uuid,integer,text,text)'::regprocedure,
    'public.set_booking_accessory_status(uuid,text)'::regprocedure]
  loop
    definition := pg_get_functiondef(target);
    continue when position('USE_ACCESSORIES_DESK' in definition) > 0;
    if array_length(string_to_array(definition, E'\nbegin\n'), 1) <> 2 then
      raise exception '% begin anchor not found once', target;
    end if;
    execute replace(definition, E'\nbegin\n', E'\n' || new_text);
  end loop;
end;
$patch$;

-- Categories and reorder levels: the Manager.
do $patch$
declare
  target regprocedure;
  definition text;
  new_text text := $n$begin
  if not app_private.is_accessories_lead(app_private.current_tenant_organization()) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
$n$;
begin
  foreach target in array array[
    'public.add_accessory_category(text)'::regprocedure,
    'public.set_accessory_reorder_level(uuid,uuid,integer)'::regprocedure]
  loop
    definition := pg_get_functiondef(target);
    continue when position('ACCESSORIES_LEAD_REQUIRED' in definition) > 0;
    if array_length(string_to_array(definition, E'\nbegin\n'), 1) <> 2 then
      raise exception '% begin anchor not found once', target;
    end if;
    execute replace(definition, E'\nbegin\n', E'\n' || new_text);
  end loop;
end;
$patch$;

-- The catalogue: the Manager (Inventory, integrations and the Executive no longer edit it).
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.upsert_accessory(uuid,text,text,text,numeric,integer,boolean,boolean,uuid,boolean)'::regprocedure);
  old_text text := $o$    or not (
      app_private.has_permission(current_organization_id, 'accessories.manage')
      or app_private.has_permission(current_organization_id, 'inventory.manage')
      or app_private.has_permission(current_organization_id, 'integration.manage')
    ) then
    raise exception using errcode = '42501', message = 'INVENTORY_MANAGE_PERMISSION_REQUIRED';$o$;
  new_text text := $n$    or not app_private.has_permission(current_organization_id, 'accessories.manage')
    or not app_private.is_accessories_lead(current_organization_id) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';$n$;
begin
  if position('ACCESSORIES_LEAD_REQUIRED' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'upsert_accessory anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- A stock correction is the Manager's; receiving stays with the desk.
do $patch$
declare
  definition text := pg_get_functiondef('public.adjust_accessory_stock(uuid,uuid,text,integer,text)'::regprocedure);
  old_text text := $o$  if kind = 'ADJUST' and char_length(btrim(coalesce(target_reason, ''))) < 5 then$o$;
  new_text text := $n$  if kind = 'ADJUST' and not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  if kind = 'ADJUST' and char_length(btrim(coalesce(target_reason, ''))) < 5 then$n$;
begin
  if position('ACCESSORIES_LEAD_REQUIRED' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'adjust_accessory_stock anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ My Performance
create or replace function public.get_accessories_performance(
  target_from_date date default null,
  target_to_date date default null,
  target_user_id uuid default null,
  target_timezone text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.view');
  lead boolean := app_private.is_accessories_lead(organization);
  person uuid := coalesce(target_user_id, auth.uid());
  scope_branch_ids uuid[] := app_private.accessory_branch_ids(organization);
  from_date date;
  to_date date;
  period_start timestamptz;
  period_end timestamptz;
  result jsonb;
begin
  if person <> auth.uid() and not lead then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  from_date := coalesce(target_from_date, date_trunc('month', now() at time zone target_timezone)::date);
  to_date := coalesce(target_to_date, (now() at time zone target_timezone)::date);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORIES_PERIOD';
  end if;
  period_start := from_date::timestamp at time zone target_timezone;
  period_end := (to_date + 1)::timestamp at time zone target_timezone;

  with done_jobs as materialized (
    select job_row.*, (job_row.completed_at at time zone target_timezone)::date as day
    from public.accessory_fitment_jobs job_row
    where job_row.organization_id = organization and job_row.branch_id = any(scope_branch_ids)
      and job_row.stage = 'DONE' and job_row.completed_at >= period_start and job_row.completed_at < period_end
  ), sales as materialized (
    select sale_row.*, (sale_row.sold_at at time zone target_timezone)::date as day
    from public.accessory_counter_sales sale_row
    where sale_row.organization_id = organization and sale_row.branch_id = any(scope_branch_ids)
      and sale_row.status = 'COMPLETED' and sale_row.sold_at >= period_start and sale_row.sold_at < period_end
  ), added as materialized (
    select item_row.*, (item_row.created_at at time zone target_timezone)::date as day
    from public.booking_accessories item_row
    join public.bookings booking_row on booking_row.id = item_row.booking_id
    where item_row.organization_id = organization and booking_row.branch_id = any(scope_branch_ids)
      and item_row.source = 'DESK' and item_row.status <> 'CANCELLED'
      and item_row.approval_status in ('NOT_NEEDED', 'APPROVED')
      and item_row.created_at >= period_start and item_row.created_at < period_end
  ), my_jobs as materialized (
    select * from done_jobs where assigned_user_id = person
  ), my_sales as materialized (
    select * from sales where sold_by = person
  ), my_added as materialized (
    select * from added where added_by = person
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'person', jsonb_build_object('id', person, 'name', (select full_name from public.profiles where id = person)),
    'is_lead', lead,
    'kpis', jsonb_build_object(
      'jobs_done', (select count(*) from my_jobs),
      'on_time', (select case when count(*) = 0 then null else round(100.0 * count(*) filter (
                    where due_on is null or day <= due_on) / count(*), 1) end from my_jobs),
      'qc_first_time', (select case when count(*) = 0 then null
                                    else round(100.0 * count(*) filter (where qc_fail_count = 0) / count(*), 1) end from my_jobs),
      'items_fitted', (select count(*) from public.booking_accessories item_row
                       where item_row.organization_id = organization and item_row.fitted_by = person
                         and item_row.status = 'FITTED' and item_row.fitted_at >= period_start and item_row.fitted_at < period_end),
      'average_hours_to_fit', (select round(avg(extract(epoch from fitted_at - started_at) / 3600)::numeric, 1)
                               from my_jobs where started_at is not null and fitted_at is not null),
      'counter_sales', (select count(*) from my_sales),
      'counter_sales_value', (select coalesce(sum(total), 0) from my_sales),
      'added_value', (select coalesce(sum(unit_price * quantity), 0) from my_added),
      'jobs_open_now', (select count(*) from public.accessory_fitment_jobs job_row
                        where job_row.organization_id = organization and job_row.branch_id = any(scope_branch_ids)
                          and job_row.assigned_user_id = person and job_row.stage in ('OPEN', 'FITTING', 'QC'))),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', days.day::date,
        'jobs', (select count(*) from my_jobs where day = days.day::date),
        'sales', (select coalesce(sum(total), 0) from my_sales where day = days.day::date)
                 + (select coalesce(sum(unit_price * quantity), 0) from my_added where day = days.day::date))
        order by days.day)
      from generate_series(from_date, to_date, interval '1 day') as days(day)), '[]'::jsonb),
    'people', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', people.id, 'name', people.full_name,
        'jobs_done', (select count(*) from done_jobs where assigned_user_id = people.id),
        'on_time', (select case when count(*) = 0 then null else round(100.0 * count(*) filter (
                      where due_on is null or day <= due_on) / count(*), 1) end
                    from done_jobs where assigned_user_id = people.id),
        'qc_fails', (select coalesce(sum(qc_fail_count), 0) from done_jobs where assigned_user_id = people.id),
        'counter_sales_value', (select coalesce(sum(total), 0) from sales where sold_by = people.id),
        'added_value', (select coalesce(sum(unit_price * quantity), 0) from added where added_by = people.id),
        'open_now', (select count(*) from public.accessory_fitment_jobs job_row
                     where job_row.organization_id = organization and job_row.branch_id = any(scope_branch_ids)
                       and job_row.assigned_user_id = people.id and job_row.stage in ('OPEN', 'FITTING', 'QC')))
        order by people.full_name)
      from public.profiles people
      where people.id in (select p from unnest(scope_branch_ids) b, lateral app_private.accessories_desk_users(organization, b) p)
    ), '[]'::jsonb) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_accessories_performance(date, date, uuid, text) from public, anon;
grant execute on function public.get_accessories_performance(date, date, uuid, text) to authenticated;

-- ------------------------------------------------------------------ reports
--   ACCESSORY_SALES     every item sold in the period: on a booking (quotation or desk) or at the counter
--   ACCESSORY_PER_CAR   cars delivered in the period and their accessories, by showroom, consultant and model
--   ACCESSORY_FITTING   fitting jobs done or open in the period: time to fit, QC fails, on time
--   ACCESSORY_STOCK     stock now per showroom: reserved, free, reorder level, value at cost
--   ACCESSORY_ORDERS    supplier orders raised in the period
--   ACCESSORY_RETURNS   fitted items returned and counter sales cancelled
--   ACCESSORY_TEAM      each person's jobs and sales (Accessories Manager only)
do $patch$
declare
  definition text;
begin
  select pg_get_constraintdef(oid) into definition from pg_constraint
  where conrelid = 'public.report_exports'::regclass and conname = 'report_exports_report_key_check';
  if position('ACCESSORY_SALES' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, $o$'CARE_TEAM'::text$o$), 1) <> 2 then
    raise exception 'report_exports_report_key_check anchor not found once';
  end if;
  definition := replace(definition, $o$'CARE_TEAM'::text$o$,
    $n$'CARE_TEAM'::text, 'ACCESSORY_SALES'::text, 'ACCESSORY_PER_CAR'::text, 'ACCESSORY_FITTING'::text, 'ACCESSORY_STOCK'::text, 'ACCESSORY_ORDERS'::text, 'ACCESSORY_RETURNS'::text, 'ACCESSORY_TEAM'::text$n$);
  alter table public.report_exports drop constraint report_exports_report_key_check;
  execute 'alter table public.report_exports add constraint report_exports_report_key_check ' || definition;
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.admin_report_permission(text)'::regprocedure);
  old_text text := $o$    when 'CARE_TEAM' then array['customer_care.manage']$o$;
  new_text text := $n$    when 'CARE_TEAM' then array['customer_care.manage']
    when 'ACCESSORY_SALES' then array['accessories.view']
    when 'ACCESSORY_PER_CAR' then array['accessories.view']
    when 'ACCESSORY_FITTING' then array['accessories.view']
    when 'ACCESSORY_STOCK' then array['accessories.view']
    when 'ACCESSORY_ORDERS' then array['accessories.view']
    when 'ACCESSORY_RETURNS' then array['accessories.view']
    when 'ACCESSORY_TEAM' then array['accessories.manage']$n$;
begin
  if position('ACCESSORY_SALES' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'admin_report_permission anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.request_report_export(text,uuid,uuid,text,date,date)'::regprocedure);
  edits text[][] := array[
    array[$o$      'CARE_CSI', 'CARE_CALLS', 'CARE_COMPLAINTS', 'CARE_FEEDBACK', 'CARE_LIFE_CALLS', 'CARE_TEAM') then$o$,
          $n$      'CARE_CSI', 'CARE_CALLS', 'CARE_COMPLAINTS', 'CARE_FEEDBACK', 'CARE_LIFE_CALLS', 'CARE_TEAM',
      'ACCESSORY_SALES', 'ACCESSORY_PER_CAR', 'ACCESSORY_FITTING', 'ACCESSORY_STOCK', 'ACCESSORY_ORDERS',
      'ACCESSORY_RETURNS', 'ACCESSORY_TEAM') then$n$],
    array[$o$ and normalized_key not like 'CARE\_%' then$o$,
          $n$ and normalized_key not like 'CARE\_%' and normalized_key not like 'ACCESSORY\_%' then$n$],
    array[$o$  if normalized_key = 'CARE_TEAM' and not app_private.is_care_lead(current_organization_id) then$o$,
          $n$  if normalized_key = 'ACCESSORY_TEAM' and not app_private.is_accessories_lead(current_organization_id) then
    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;
  if normalized_key = 'CARE_TEAM' and not app_private.is_care_lead(current_organization_id) then$n$]];
  edit text[];
begin
  if position('ACCESSORY_TEAM' in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if array_length(string_to_array(definition, edit[1]), 1) <> 2 then
      raise exception 'request_report_export anchor not found once: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$patch$;

create or replace function app_private.accessories_report_rows(export_row public.report_exports)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := export_row.organization_id;
  scope_branch_ids uuid[] := app_private.report_branch_ids(export_row.organization_id, export_row.requested_by, export_row.branch_id);
  from_date date := coalesce(export_row.period_from, date_trunc('month', now() at time zone 'Asia/Kolkata')::date);
  to_date date := coalesce(export_row.period_to, (now() at time zone 'Asia/Kolkata')::date);
  period_start timestamptz := from_date::timestamp at time zone 'Asia/Kolkata';
  period_end timestamptz := (to_date + 1)::timestamp at time zone 'Asia/Kolkata';
  result jsonb;
begin
  case export_row.report_key
  when 'ACCESSORY_SALES' then
    select coalesce(jsonb_agg(item order by item ->> 'date' desc, item ->> 'number'), '[]'::jsonb) into result from (
      select jsonb_build_object('date', (item_row.created_at at time zone 'Asia/Kolkata')::date,
        'sold_on', case item_row.source when 'QUOTATION' then 'Booking (quotation)' else 'Booking (desk)' end,
        'number', booking_row.booking_number, 'branch', branch_row.name, 'customer', customer_row.full_name,
        'item', accessory_row.name, 'part_number', accessory_row.part_number, 'category', accessory_row.category,
        'quantity', item_row.quantity, 'mrp', coalesce(item_row.mrp, accessory_row.price),
        'price', item_row.unit_price, 'discount', coalesce(item_row.discount, 0),
        'amount', item_row.unit_price * item_row.quantity,
        'status', initcap(lower(item_row.status)),
        'sold_by', coalesce((select full_name from public.profiles where id = item_row.added_by),
                            (select full_name from public.profiles where id = booking_row.assigned_user_id))) as item
      from public.booking_accessories item_row
      join public.bookings booking_row on booking_row.id = item_row.booking_id
      join public.accessories accessory_row on accessory_row.id = item_row.accessory_id
      join public.branches branch_row on branch_row.id = booking_row.branch_id
      left join public.customers customer_row on customer_row.id = booking_row.customer_id
      where item_row.organization_id = organization and booking_row.branch_id = any(scope_branch_ids)
        and item_row.status <> 'CANCELLED' and item_row.approval_status in ('NOT_NEEDED', 'APPROVED')
        and item_row.created_at >= period_start and item_row.created_at < period_end
      union all
      select jsonb_build_object('date', (sale_row.sold_at at time zone 'Asia/Kolkata')::date,
        'sold_on', 'Counter', 'number', sale_row.sale_number, 'branch', branch_row.name,
        'customer', coalesce(customer_row.full_name, sale_row.walk_in_name),
        'item', accessory_row.name, 'part_number', accessory_row.part_number, 'category', accessory_row.category,
        'quantity', line_row.quantity, 'mrp', line_row.mrp, 'price', line_row.unit_price,
        'discount', (line_row.mrp - line_row.unit_price) * line_row.quantity,
        'amount', line_row.unit_price * line_row.quantity, 'status', 'Sold',
        'sold_by', (select full_name from public.profiles where id = sale_row.sold_by)) as item
      from public.accessory_counter_sale_lines line_row
      join public.accessory_counter_sales sale_row on sale_row.id = line_row.counter_sale_id
      join public.accessories accessory_row on accessory_row.id = line_row.accessory_id
      join public.branches branch_row on branch_row.id = sale_row.branch_id
      left join public.customers customer_row on customer_row.id = sale_row.customer_id
      where sale_row.organization_id = organization and sale_row.branch_id = any(scope_branch_ids)
        and sale_row.status = 'COMPLETED' and sale_row.sold_at >= period_start and sale_row.sold_at < period_end
      limit 10000) rows;
  when 'ACCESSORY_PER_CAR' then
    select coalesce(jsonb_agg(item order by item ->> 'branch', item ->> 'sales_consultant', item ->> 'model'), '[]'::jsonb)
    into result from (
      select jsonb_build_object('branch', branch_row.name,
        'sales_consultant', coalesce(consultant.full_name, 'Not set'),
        'model', coalesce(model_row.name, ''),
        'cars_delivered', count(*),
        'cars_with_accessories', count(*) filter (where coalesce(per_car.value, 0) > 0),
        'accessory_value', coalesce(sum(per_car.value), 0),
        'per_car', round(coalesce(sum(per_car.value), 0) / count(*))) as item
      from public.delivery_cases delivery_row
      join public.bookings booking_row on booking_row.id = delivery_row.booking_id
      join public.branches branch_row on branch_row.id = delivery_row.branch_id
      left join public.profiles consultant on consultant.id = booking_row.assigned_user_id
      left join public.vehicle_variants variant_row on variant_row.id = booking_row.variant_id
      left join public.vehicle_models model_row on model_row.id = variant_row.model_id
      left join lateral (
        select sum(item_row.unit_price * item_row.quantity) as value
        from public.booking_accessories item_row
        where item_row.booking_id = booking_row.id and item_row.status <> 'CANCELLED'
          and item_row.approval_status in ('NOT_NEEDED', 'APPROVED')) per_car on true
      where delivery_row.organization_id = organization and delivery_row.branch_id = any(scope_branch_ids)
        and delivery_row.deleted_at is null and delivery_row.status = 'DELIVERED'
        and delivery_row.delivered_at >= period_start and delivery_row.delivered_at < period_end
      group by branch_row.name, consultant.full_name, model_row.name
      limit 10000) rows;
  when 'ACCESSORY_FITTING' then
    select coalesce(jsonb_agg(item order by item ->> 'job'), '[]'::jsonb) into result from (
      select jsonb_build_object('job', job_row.job_number, 'branch', branch_row.name,
        'for', coalesce(booking_row.booking_number, sale_row.sale_number),
        'customer', coalesce(customer_row.full_name, sale_row.walk_in_name),
        'car', case when job_row.booking_id is not null then app_private.delivery_vehicle_label(booking_row.variant_id) end,
        'stage', case app_private.accessory_job_view_stage(job_row)
                   when 'WAITING' then 'Waiting' when 'READY' then 'Ready' when 'FITTING' then 'Fitting'
                   when 'QC' then 'Quality check' when 'DONE' then 'Done' else 'Cancelled' end,
        'items', ((app_private.accessory_job_item_counts(job_row.id)) ->> 'total')::int,
        'due_on', job_row.due_on, 'fitter', job_row.fitter_name,
        'handled_by', (select full_name from public.profiles where id = job_row.assigned_user_id),
        'started', (job_row.started_at at time zone 'Asia/Kolkata')::date,
        'hours_to_fit', round((extract(epoch from job_row.fitted_at - job_row.started_at) / 3600)::numeric, 1),
        'qc_fails', job_row.qc_fail_count,
        'done_on', (job_row.completed_at at time zone 'Asia/Kolkata')::date,
        'on_time', case when job_row.completed_at is null or job_row.due_on is null then ''
                        when (job_row.completed_at at time zone 'Asia/Kolkata')::date <= job_row.due_on then 'Yes'
                        else 'No' end,
        'closed_reason', job_row.close_reason) as item
      from public.accessory_fitment_jobs job_row
      join public.branches branch_row on branch_row.id = job_row.branch_id
      left join public.bookings booking_row on booking_row.id = job_row.booking_id
      left join public.accessory_counter_sales sale_row on sale_row.id = job_row.counter_sale_id
      left join public.customers customer_row on customer_row.id = job_row.customer_id
      where job_row.organization_id = organization and job_row.branch_id = any(scope_branch_ids)
        and (job_row.stage in ('OPEN', 'FITTING', 'QC')
             or (job_row.completed_at >= period_start and job_row.completed_at < period_end)
             or (job_row.cancelled_at >= period_start and job_row.cancelled_at < period_end))
        and exists (select 1 from public.booking_accessories item_row where item_row.job_id = job_row.id)
           = (job_row.booking_id is not null)
      limit 10000) rows;
  when 'ACCESSORY_STOCK' then
    select coalesce(jsonb_agg(item order by item ->> 'branch', item ->> 'item'), '[]'::jsonb) into result from (
      select jsonb_build_object('branch', branch_row.name, 'item', accessory_row.name,
        'part_number', accessory_row.part_number, 'category', accessory_row.category,
        'in_stock', stock_row.quantity,
        'reserved', stock_row.quantity - app_private.accessory_available(accessory_row.id, branch_row.id),
        'free', app_private.accessory_available(accessory_row.id, branch_row.id),
        'reorder_level', stock_row.reorder_level,
        'low', case when stock_row.quantity <= stock_row.reorder_level then 'Yes' else '' end,
        'on_order', (select coalesce(sum(line_row.quantity - line_row.received_quantity), 0)
                     from public.accessory_purchase_order_lines line_row
                     join public.accessory_purchase_orders order_row on order_row.id = line_row.purchase_order_id
                     where order_row.branch_id = branch_row.id and line_row.accessory_id = accessory_row.id
                       and order_row.status in ('SUBMITTED', 'PLACED', 'PARTLY_RECEIVED')),
        'mrp', accessory_row.price, 'cost', accessory_row.cost_price,
        'value_at_cost', stock_row.quantity * coalesce(accessory_row.cost_price, accessory_row.price),
        'last_received', (select (max(movement_row.created_at) at time zone 'Asia/Kolkata')::date
                          from public.accessory_stock_movements movement_row
                          where movement_row.accessory_id = accessory_row.id and movement_row.branch_id = branch_row.id
                            and movement_row.movement_type = 'RECEIVED')) as item
      from public.accessory_branch_stock stock_row
      join public.accessories accessory_row on accessory_row.id = stock_row.accessory_id
      join public.branches branch_row on branch_row.id = stock_row.branch_id
      where stock_row.organization_id = organization and stock_row.branch_id = any(scope_branch_ids)
        and accessory_row.active
      limit 10000) rows;
  when 'ACCESSORY_ORDERS' then
    select coalesce(jsonb_agg(item order by item ->> 'order' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('order', order_row.po_number, 'branch', branch_row.name, 'supplier', supplier_row.name,
        'status', case order_row.status when 'PARTLY_RECEIVED' then 'Partly received' else initcap(lower(order_row.status)) end,
        'items', (select count(*) from public.accessory_purchase_order_lines where purchase_order_id = order_row.id),
        'units_ordered', (select coalesce(sum(quantity), 0) from public.accessory_purchase_order_lines where purchase_order_id = order_row.id),
        'units_received', (select coalesce(sum(received_quantity), 0) from public.accessory_purchase_order_lines where purchase_order_id = order_row.id),
        'total', order_row.total_amount,
        'raised_on', (order_row.created_at at time zone 'Asia/Kolkata')::date,
        'raised_by', (select full_name from public.profiles where id = order_row.created_by),
        'placed_on', (order_row.placed_at at time zone 'Asia/Kolkata')::date,
        'expected_on', order_row.expected_on,
        'received_on', (order_row.received_at at time zone 'Asia/Kolkata')::date,
        'late', case when order_row.status in ('PLACED', 'PARTLY_RECEIVED') and order_row.expected_on < (now() at time zone 'Asia/Kolkata')::date
                     then 'Yes' else '' end,
        'cancel_reason', order_row.cancel_reason) as item
      from public.accessory_purchase_orders order_row
      join public.branches branch_row on branch_row.id = order_row.branch_id
      join public.accessory_suppliers supplier_row on supplier_row.id = order_row.supplier_id
      where order_row.organization_id = organization and order_row.branch_id = any(scope_branch_ids)
        and order_row.created_at >= period_start and order_row.created_at < period_end
      limit 10000) rows;
  when 'ACCESSORY_RETURNS' then
    select coalesce(jsonb_agg(item order by item ->> 'date' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('date', (item_row.return_requested_at at time zone 'Asia/Kolkata')::date,
        'kind', 'Fitted item returned', 'number', booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'item', accessory_row.name, 'quantity', item_row.quantity,
        'amount', item_row.unit_price * item_row.quantity, 'reason', item_row.return_reason,
        'status', case when item_row.returned_at is not null then 'Returned' else 'Waiting for the Manager' end,
        'asked_by', (select full_name from public.profiles where id = item_row.return_requested_by),
        'approved_by', (select full_name from public.profiles where id = item_row.returned_by)) as item
      from public.booking_accessories item_row
      join public.bookings booking_row on booking_row.id = item_row.booking_id
      join public.accessories accessory_row on accessory_row.id = item_row.accessory_id
      join public.branches branch_row on branch_row.id = booking_row.branch_id
      left join public.customers customer_row on customer_row.id = booking_row.customer_id
      where item_row.organization_id = organization and booking_row.branch_id = any(scope_branch_ids)
        and item_row.return_requested_at >= period_start and item_row.return_requested_at < period_end
      union all
      select jsonb_build_object('date', (sale_row.cancelled_at at time zone 'Asia/Kolkata')::date,
        'kind', 'Counter sale cancelled', 'number', sale_row.sale_number, 'branch', branch_row.name,
        'customer', coalesce(customer_row.full_name, sale_row.walk_in_name), 'item',
        (select string_agg(accessory_row.name || ' ×' || line_row.quantity, ', ')
         from public.accessory_counter_sale_lines line_row
         join public.accessories accessory_row on accessory_row.id = line_row.accessory_id
         where line_row.counter_sale_id = sale_row.id),
        'quantity', (select coalesce(sum(quantity), 0) from public.accessory_counter_sale_lines where counter_sale_id = sale_row.id),
        'amount', sale_row.total, 'reason', sale_row.cancel_reason, 'status', 'Cancelled',
        'asked_by', (select full_name from public.profiles where id = sale_row.sold_by),
        'approved_by', (select full_name from public.profiles where id = sale_row.cancelled_by)) as item
      from public.accessory_counter_sales sale_row
      join public.branches branch_row on branch_row.id = sale_row.branch_id
      left join public.customers customer_row on customer_row.id = sale_row.customer_id
      where sale_row.organization_id = organization and sale_row.branch_id = any(scope_branch_ids)
        and sale_row.status = 'CANCELLED' and sale_row.cancelled_at >= period_start and sale_row.cancelled_at < period_end
      limit 10000) rows;
  when 'ACCESSORY_TEAM' then
    select coalesce(jsonb_agg(item order by item ->> 'person'), '[]'::jsonb) into result from (
      select jsonb_build_object('person', people.full_name,
        'jobs_done', (select count(*) from public.accessory_fitment_jobs j where j.organization_id = organization
                      and j.assigned_user_id = people.id and j.stage = 'DONE'
                      and j.completed_at >= period_start and j.completed_at < period_end),
        'done_on_time', (select count(*) from public.accessory_fitment_jobs j where j.organization_id = organization
                         and j.assigned_user_id = people.id and j.stage = 'DONE'
                         and j.completed_at >= period_start and j.completed_at < period_end
                         and (j.due_on is null or (j.completed_at at time zone 'Asia/Kolkata')::date <= j.due_on)),
        'qc_fails', (select coalesce(sum(j.qc_fail_count), 0) from public.accessory_fitment_jobs j
                     where j.organization_id = organization and j.assigned_user_id = people.id
                       and j.completed_at >= period_start and j.completed_at < period_end),
        'open_now', (select count(*) from public.accessory_fitment_jobs j where j.organization_id = organization
                     and j.assigned_user_id = people.id and j.stage in ('OPEN', 'FITTING', 'QC')),
        'counter_sales', (select count(*) from public.accessory_counter_sales s where s.organization_id = organization
                          and s.sold_by = people.id and s.status = 'COMPLETED'
                          and s.sold_at >= period_start and s.sold_at < period_end),
        'counter_sales_value', (select coalesce(sum(s.total), 0) from public.accessory_counter_sales s
                                where s.organization_id = organization and s.sold_by = people.id and s.status = 'COMPLETED'
                                  and s.sold_at >= period_start and s.sold_at < period_end),
        'added_to_bookings', (select coalesce(sum(b.unit_price * b.quantity), 0) from public.booking_accessories b
                              where b.organization_id = organization and b.added_by = people.id
                                and b.status <> 'CANCELLED' and b.approval_status in ('NOT_NEEDED', 'APPROVED')
                                and b.created_at >= period_start and b.created_at < period_end)) as item
      from public.profiles people
      where people.id in (select p from unnest(scope_branch_ids) b, lateral app_private.accessories_desk_users(organization, b) p)
      limit 1000) rows;
  else
    result := '[]'::jsonb;
  end case;
  return result;
end;
$$;
revoke all on function app_private.accessories_report_rows(public.report_exports) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  old_text text := $o$  elsif export_row.report_key like 'CARE\_%' then$o$;
  new_text text := $n$  elsif export_row.report_key like 'ACCESSORY\_%' then
    result := app_private.accessories_report_rows(export_row);
  elsif export_row.report_key like 'CARE\_%' then$n$;
begin
  if position('accessories_report_rows' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_report_export_payload anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ Owner's operations overview
do $patch$
declare
  definition text := pg_get_functiondef('public.get_business_operations_overview()'::regprocedure);
  edits text[][] := array[
    array[$o$          select 'Delivery', row_data.status, row_data.branch_id
            from public.delivery_cases row_data
            where row_data.organization_id = current_organization_id$o$,
          $n$          select 'Delivery', row_data.status, row_data.branch_id
            from public.delivery_cases row_data
            where row_data.organization_id = current_organization_id
          union all
          select 'Accessories', case when row_data.stage = 'DONE' then 'COMPLETED' else row_data.stage end,
            row_data.branch_id
            from public.accessory_fitment_jobs row_data
            where row_data.organization_id = current_organization_id$n$]];
  edit text[];
begin
  if position('accessory_fitment_jobs' in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if array_length(string_to_array(definition, edit[1]), 1) <> 2 then
      raise exception 'get_business_operations_overview anchor not found once: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$patch$;

-- ------------------------------------------------------------------ report email: Accessories Manager
do $patch$
declare
  definition text := pg_get_functiondef('app_private.report_email_kind(text)'::regprocedure);
  old_text text := $o$    when 'customer_relationship_manager' then 'OPS:care'$o$;
  new_text text := $n$    when 'customer_relationship_manager' then 'OPS:care'
    when 'accessories_manager' then 'ACCESSORIES'$n$;
begin
  if position('accessories_manager' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'report_email_kind anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.report_email_payload(uuid,uuid,text,text,date,date)'::regprocedure);
  old_text text := $o$
  else
    department := split_part(kind, ':', 2);$o$;
  new_text text := $n$
  elsif kind = 'ACCESSORIES' then
    path := '/accessories-manager';
    select jsonb_build_array(
      jsonb_build_object('label', 'Accessory sales', 'format', 'money',
        'value', (select coalesce(sum(b.unit_price * b.quantity), 0) from public.booking_accessories b
                  join public.bookings k on k.id = b.booking_id
                  where b.organization_id = target_organization_id and k.branch_id = any(branch_ids)
                    and b.status <> 'CANCELLED' and b.approval_status in ('NOT_NEEDED', 'APPROVED')
                    and b.created_at >= period_from and b.created_at < period_to)
                 + (select coalesce(sum(s.total), 0) from public.accessory_counter_sales s
                    where s.organization_id = target_organization_id and s.branch_id = any(branch_ids)
                      and s.status = 'COMPLETED' and s.sold_at >= period_from and s.sold_at < period_to),
        'previous', (select coalesce(sum(b.unit_price * b.quantity), 0) from public.booking_accessories b
                  join public.bookings k on k.id = b.booking_id
                  where b.organization_id = target_organization_id and k.branch_id = any(branch_ids)
                    and b.status <> 'CANCELLED' and b.approval_status in ('NOT_NEEDED', 'APPROVED')
                    and b.created_at >= prev_from and b.created_at < period_from)
                 + (select coalesce(sum(s.total), 0) from public.accessory_counter_sales s
                    where s.organization_id = target_organization_id and s.branch_id = any(branch_ids)
                      and s.status = 'COMPLETED' and s.sold_at >= prev_from and s.sold_at < period_from)),
      jsonb_build_object('label', 'Jobs fitted',
        'value', (select count(*) from public.accessory_fitment_jobs j where j.organization_id = target_organization_id
                    and j.branch_id = any(branch_ids) and j.stage = 'DONE' and j.completed_at >= period_from and j.completed_at < period_to),
        'previous', (select count(*) from public.accessory_fitment_jobs j where j.organization_id = target_organization_id
                    and j.branch_id = any(branch_ids) and j.stage = 'DONE' and j.completed_at >= prev_from and j.completed_at < period_from)),
      jsonb_build_object('label', 'Open jobs now',
        'value', (select count(*) from public.accessory_fitment_jobs j where j.organization_id = target_organization_id
                    and j.branch_id = any(branch_ids) and j.stage in ('OPEN', 'FITTING', 'QC')
                    and exists (select 1 from public.booking_accessories b where b.job_id = j.id and b.status <> 'CANCELLED')
                        = (j.booking_id is not null))),
      jsonb_build_object('label', 'Items low on stock',
        'value', (select count(*) from public.accessory_branch_stock st join public.accessories a on a.id = st.accessory_id
                    where st.organization_id = target_organization_id and st.branch_id = any(branch_ids)
                      and a.active and st.quantity <= st.reorder_level))),
      jsonb_build_array(
        jsonb_build_object('label', 'Jobs past their due date', 'count',
          (select count(*) from public.accessory_fitment_jobs j where j.organization_id = target_organization_id
             and j.branch_id = any(branch_ids) and j.stage in ('OPEN', 'FITTING', 'QC')
             and j.due_on < (now() at time zone 'Asia/Kolkata')::date
             and exists (select 1 from public.booking_accessories b where b.job_id = j.id and b.status <> 'CANCELLED')
                 = (j.booking_id is not null))),
        jsonb_build_object('label', 'Discounts and returns waiting for you', 'count',
          (select count(*) from public.booking_accessories b join public.bookings k on k.id = b.booking_id
             where b.organization_id = target_organization_id and k.branch_id = any(branch_ids)
               and ((b.approval_status = 'PENDING' and b.status <> 'CANCELLED')
                    or (b.return_requested_at is not null and b.returned_at is null and b.status = 'FITTED')))
          + (select count(*) from public.accessory_counter_sales s where s.organization_id = target_organization_id
               and s.branch_id = any(branch_ids) and s.status = 'PENDING_APPROVAL')),
        jsonb_build_object('label', 'Supplier orders to place', 'count',
          (select count(*) from public.accessory_purchase_orders o where o.organization_id = target_organization_id
             and o.branch_id = any(branch_ids) and o.status = 'SUBMITTED')))
    into tiles, attention;
    select jsonb_build_array(jsonb_build_object(
      'title', 'Your team',
      'columns', jsonb_build_array('Person', 'Jobs fitted', 'Counter sales', 'Open now'),
      'rows', coalesce(jsonb_agg(jsonb_build_array(work.full_name, work.fitted, work.sales, work.open_now)
         order by work.fitted desc, work.full_name), '[]'::jsonb)))
    into tables
    from (
      select profile_row.full_name,
        (select count(*) from public.accessory_fitment_jobs j where j.organization_id = target_organization_id
           and j.assigned_user_id = profile_row.id and j.stage = 'DONE'
           and j.completed_at >= period_from and j.completed_at < period_to) as fitted,
        (select count(*) from public.accessory_counter_sales s where s.organization_id = target_organization_id
           and s.sold_by = profile_row.id and s.status = 'COMPLETED'
           and s.sold_at >= period_from and s.sold_at < period_to) as sales,
        (select count(*) from public.accessory_fitment_jobs j where j.organization_id = target_organization_id
           and j.assigned_user_id = profile_row.id and j.stage in ('OPEN', 'FITTING', 'QC')) as open_now
      from public.profiles profile_row
      where profile_row.id in (select p from unnest(branch_ids) b,
                               lateral app_private.accessories_desk_users(target_organization_id, b) p)) work
    where work.fitted > 0 or work.sales > 0 or work.open_now > 0;
    headline := to_char((tiles -> 1 ->> 'value')::numeric, 'FM9,99,99,999') || ' jobs fitted and '
      || app_private.accessory_rupees((tiles -> 0 ->> 'value')::numeric) || ' of accessories sold '
      || case when target_period_kind = 'MONTHLY' then 'last month' else 'last week' end || '.';

  else
    department := split_part(kind, ':', 2);$n$;
begin
  if position('ACCESSORIES' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'report_email_payload anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ reorder alert
-- Once a day the desk hears about items at or below their reorder level with nothing on order.
create or replace function app_private.accessories_reorder_alerts(target_organization_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  branch_row record;
  told integer := 0;
  today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  for branch_row in
    select st.organization_id, st.branch_id, count(*) as items,
      string_agg(a.name, ', ' order by st.quantity, a.name) filter (where true) as names
    from public.accessory_branch_stock st
    join public.accessories a on a.id = st.accessory_id and a.active
    join public.accessories_settings settings_row on settings_row.organization_id = st.organization_id
      and settings_row.reorder_alerts
    join public.organizations organization_row on organization_row.id = st.organization_id
      and organization_row.status = 'ACTIVE'
    where (target_organization_id is null or st.organization_id = target_organization_id)
      and st.quantity <= st.reorder_level
      and not exists (
        select 1 from public.accessory_purchase_order_lines line_row
        join public.accessory_purchase_orders order_row on order_row.id = line_row.purchase_order_id
        where order_row.branch_id = st.branch_id and line_row.accessory_id = st.accessory_id
          and order_row.status in ('DRAFT', 'SUBMITTED', 'PLACED', 'PARTLY_RECEIVED'))
    group by st.organization_id, st.branch_id
  loop
    perform app_private.notify_accessories(branch_row.organization_id,
      array(select app_private.accessories_desk_users(branch_row.organization_id, branch_row.branch_id)),
      'reorder', branch_row.items || ' accessor' || case when branch_row.items = 1 then 'y' else 'ies' end || ' low on stock',
      left(branch_row.names, 180) || '. Nothing is on order yet.', 'accessory_branch', branch_row.branch_id,
      'reorder:' || today);
    told := told + 1;
  end loop;
  return jsonb_build_object('branches', told);
end;
$$;
revoke all on function app_private.accessories_reorder_alerts(uuid) from public, anon, authenticated;

-- The worker calls this every half hour; the alert goes out once a day, in the morning (IST),
-- so the desk sees it at the start of the day rather than at midnight.
create or replace function public.run_accessories_reorder_alerts()
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select case
    when extract(hour from now() at time zone 'Asia/Kolkata') between 9 and 11
      then app_private.accessories_reorder_alerts(null)
    else jsonb_build_object('skipped', 'outside 09:00-12:00 IST')
  end;
$$;
revoke all on function public.run_accessories_reorder_alerts() from public, anon, authenticated;
grant execute on function public.run_accessories_reorder_alerts() to service_role;

-- ------------------------------------------------------------------ old functions signed-out callers could call
-- They checked the login inside; the grant now matches.
revoke all on function public.add_booking_accessory(uuid, uuid, integer, numeric) from public, anon;
revoke all on function public.set_booking_accessory_status(uuid, text) from public, anon;
revoke all on function public.get_booking_accessories(uuid) from public, anon;
grant execute on function public.add_booking_accessory(uuid, uuid, integer, numeric) to authenticated;
grant execute on function public.set_booking_accessory_status(uuid, text) to authenticated;
grant execute on function public.get_booking_accessories(uuid) to authenticated;

-- ------------------------------------------------------------------ categories and catalogue requests
-- Adding a category, and deciding a request for a new item or category, is the Accessories Manager's
-- (or an organization admin's). Only they are told about a request.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_accessory_categories()'::regprocedure);
  old_text text := $o$    'can_add', app_private.has_permission(organization, 'accessories.manage'),$o$;
  new_text text := $n$    'can_add', app_private.has_permission(organization, 'accessories.manage')
      and app_private.is_accessories_lead(organization),$n$;
begin
  if position('is_accessories_lead' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_accessory_categories anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.can_decide_master_data(uuid,text)'::regprocedure);
  old_text text := $o$    then app_private.has_permission(target_organization, 'accessories.manage')
      or app_private.has_permission(target_organization, 'integration.manage')$o$;
  new_text text := $n$    then (app_private.has_permission(target_organization, 'accessories.manage')
          and app_private.accessories_user_is_lead(target_organization, auth.uid()))
      or app_private.has_permission(target_organization, 'integration.manage')$n$;
begin
  if position('accessories_user_is_lead' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'can_decide_master_data anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.request_master_data(text,jsonb,text,text,uuid)'::regprocedure);
  old_text text := $o$                    then 'accessories.manage' when kind_key = 'CATEGORY' then 'accessories.manage' else 'integration.manage' end);$o$;
  new_text text := $n$                    then 'accessories.manage' when kind_key = 'CATEGORY' then 'accessories.manage' else 'integration.manage' end)
    and (kind_key not in ('ACCESSORY', 'CATEGORY') or app_private.accessories_user_is_lead(organization, profile_row.id));$n$;
begin
  if position('accessories_user_is_lead' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'request_master_data anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- The Requests list shows accessory and category requests to the whole Accessories desk, but only
-- the Accessories Manager (or an organization admin) is offered Approve, matching
-- can_decide_master_data above.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_master_data_request_page(text, integer, integer)'::regprocedure);
  old_decide text := $o$        (can_manage or (request_row.kind in ('ACCESSORY', 'CATEGORY') and can_accessories)) as can_decide$o$;
  new_decide text := $n$        (can_manage or (request_row.kind in ('ACCESSORY', 'CATEGORY') and can_accessories
          and app_private.accessories_user_is_lead(organization, auth.uid()))) as can_decide$n$;
  old_any text := $o$      'can_decide_any', can_accessories,$o$;
  new_any text := $n$      'can_decide_any', can_manage or (can_accessories and app_private.accessories_user_is_lead(organization, auth.uid())),$n$;
begin
  if position('accessories_user_is_lead' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_decide), 1) <> 2
     or array_length(string_to_array(definition, old_any), 1) <> 2 then
    raise exception 'get_master_data_request_page anchors not found once';
  end if;
  execute replace(replace(definition, old_decide, new_decide), old_any, new_any);
end;
$patch$;
