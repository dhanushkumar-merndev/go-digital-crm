-- Accessories desk, part 3 (owner plan 2026-12-17): what the desk, Sales and Delivery read.
--   get_accessory_jobs_page           Fitting Jobs (tabs, KPIs, search)
--   get_accessory_job_detail          one job (Overview, Items, Photos & QC, Timeline)
--   get_accessory_assignees           people a job can be given to
--   get_booking_accessories_card      Sales, Delivery and Customer 360: a booking's accessories
--   get_accessory_picker              the quotation picker: packs for the model and items that fit
--   get_accessory_counter_sales_page  Counter Sales
--   get_accessory_counter_sale_detail one sale
--   get_accessory_orders_page         Supplier orders
--   get_accessory_order_detail        one order
--   get_accessory_suppliers           Suppliers
--   get_accessory_reorder_suggestions items to order for a branch
--   get_accessory_catalogue_page      Catalogue items (MRP, cost, HSN, fits)
--   get_accessory_packs               Packs per model
--   get_accessories_settings          the Manager's settings
--   get_accessories_dashboard         Dashboard
-- The desk sees its branches. Anyone else with accessories.view sees a booking's card when they
-- can see the booking.

create or replace function app_private.accessory_branch_ids(target_organization_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(branch_row.id), '{}')
  from public.branches branch_row
  where branch_row.organization_id = target_organization_id and branch_row.deleted_at is null
    and app_private.can_access_branch(target_organization_id, branch_row.id);
$$;
revoke all on function app_private.accessory_branch_ids(uuid) from public, anon, authenticated;

create or replace function app_private.accessory_scope(target_organization_id uuid, target_branch_id uuid)
returns uuid[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  scope_ids uuid[] := app_private.accessory_branch_ids(target_organization_id);
begin
  if target_branch_id is null then
    return scope_ids;
  end if;
  if not target_branch_id = any(scope_ids) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  return array[target_branch_id];
end;
$$;
revoke all on function app_private.accessory_scope(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.accessory_branches_json(target_organization_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name), '[]'::jsonb)
  from public.branches branch_row
  where branch_row.id = any(app_private.accessory_branch_ids(target_organization_id));
$$;
revoke all on function app_private.accessory_branches_json(uuid) from public, anon, authenticated;

-- The model a booking's car is: the variant's model.
create or replace function app_private.accessory_booking_model(target_booking_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select variant_row.model_id from public.bookings booking_row
  join public.vehicle_variants variant_row on variant_row.id = booking_row.variant_id
  where booking_row.id = target_booking_id;
$$;
revoke all on function app_private.accessory_booking_model(uuid) from public, anon, authenticated;

-- Does an item fit a model? No fits listed means it fits every model.
create or replace function app_private.accessory_fits(target_accessory_id uuid, target_model_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select target_model_id is null
    or not exists (select 1 from public.accessory_models fit_row where fit_row.accessory_id = target_accessory_id)
    or exists (select 1 from public.accessory_models fit_row
               where fit_row.accessory_id = target_accessory_id and fit_row.model_id = target_model_id);
$$;
revoke all on function app_private.accessory_fits(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.accessory_files_json(target_ids uuid[])
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', file_row.id, 'name', file_row.original_file_name,
    'mime_type', file_row.mime_type) order by array_position(target_ids, file_row.id)), '[]'::jsonb)
  from public.object_files file_row
  where file_row.id = any(coalesce(target_ids, '{}')) and file_row.deleted_at is null;
$$;
revoke all on function app_private.accessory_files_json(uuid[]) from public, anon, authenticated;

-- ------------------------------------------------------------------ fitting jobs list
create or replace function public.get_accessory_jobs_page(
  target_view text default 'OPEN',
  target_branch_id uuid default null,
  target_assignee uuid default null,
  target_search text default null,
  target_sort text default 'due:asc',
  page_number integer default 1,
  page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  scope_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  search_digits text;
  today date := (now() at time zone 'Asia/Kolkata')::date;
  result jsonb;
begin
  if target_view not in ('MINE', 'UNTAKEN', 'WAITING', 'READY', 'FITTING', 'QC', 'DONE', 'CANCELLED', 'OPEN', 'ALL')
     or target_sort not in ('due:asc', 'updated:desc', 'created:desc')
     or page_number < 1 or page_size not in (25, 50, 100)
     or char_length(coalesce(search_value, '')) > 120 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_QUERY';
  end if;
  scope_ids := app_private.accessory_scope(organization, target_branch_id);
  search_digits := regexp_replace(coalesce(search_value, ''), '\D', '', 'g');

  with scoped as materialized (
    select job_row.*, app_private.accessory_job_view_stage(job_row) as view_stage,
      app_private.accessory_job_blockers(job_row) as blockers,
      app_private.accessory_job_item_counts(job_row.id) as counts,
      booking_row.booking_number, booking_row.expected_delivery_date, booking_row.variant_id,
      booking_row.assigned_user_id as consultant_id,
      sale_row.sale_number,
      coalesce(customer_row.full_name, sale_row.walk_in_name) as customer_name,
      coalesce(customer_row.primary_phone, sale_row.walk_in_phone) as customer_phone
    from public.accessory_fitment_jobs job_row
    left join public.bookings booking_row on booking_row.id = job_row.booking_id
    left join public.accessory_counter_sales sale_row on sale_row.id = job_row.counter_sale_id
    left join public.customers customer_row on customer_row.id = job_row.customer_id
    where job_row.organization_id = organization and job_row.branch_id = any(scope_ids)
  ), filtered as materialized (
    select scoped.* from scoped
    where (target_assignee is null or scoped.assigned_user_id = target_assignee)
      and (search_value is null
           or scoped.job_number ilike '%' || search_value || '%'
           or coalesce(scoped.booking_number, '') ilike '%' || search_value || '%'
           or coalesce(scoped.sale_number, '') ilike '%' || search_value || '%'
           or coalesce(scoped.customer_name, '') ilike '%' || search_value || '%'
           or (char_length(search_digits) >= 4 and coalesce(scoped.customer_phone, '') like '%' || search_digits || '%'))
  ), viewed as materialized (
    select filtered.* from filtered
    where case target_view
      when 'MINE' then filtered.assigned_user_id = auth.uid() and filtered.stage in ('OPEN', 'FITTING', 'QC')
      when 'UNTAKEN' then filtered.assigned_user_id is null and filtered.stage in ('OPEN', 'FITTING', 'QC')
      when 'OPEN' then filtered.stage in ('OPEN', 'FITTING', 'QC')
      when 'ALL' then true
      else filtered.view_stage = target_view end
  ), paged as (
    select viewed.* from viewed
    order by
      case when target_sort = 'due:asc' then (viewed.stage in ('DONE', 'CANCELLED'))::int end,
      case when target_sort = 'due:asc' then viewed.due_on end asc nulls last,
      case when target_sort = 'updated:desc' then viewed.last_activity_at end desc,
      case when target_sort = 'created:desc' then viewed.created_at end desc,
      viewed.created_at desc, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'MINE', (select count(*) from filtered where assigned_user_id = auth.uid() and stage in ('OPEN', 'FITTING', 'QC')),
      'UNTAKEN', (select count(*) from filtered where assigned_user_id is null and stage in ('OPEN', 'FITTING', 'QC')),
      'WAITING', (select count(*) from filtered where view_stage = 'WAITING'),
      'READY', (select count(*) from filtered where view_stage = 'READY'),
      'FITTING', (select count(*) from filtered where view_stage = 'FITTING'),
      'QC', (select count(*) from filtered where view_stage = 'QC'),
      'DONE', (select count(*) from filtered where view_stage = 'DONE'),
      'CANCELLED', (select count(*) from filtered where view_stage = 'CANCELLED'),
      'OPEN', (select count(*) from filtered where stage in ('OPEN', 'FITTING', 'QC')),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'open', (select count(*) from scoped where stage in ('OPEN', 'FITTING', 'QC')),
      'waiting_car', (select count(*) from scoped where view_stage = 'WAITING' and 'CAR' = any(blockers)),
      'waiting_parts', (select count(*) from scoped where view_stage = 'WAITING' and 'PARTS' = any(blockers)),
      'waiting_approval', (select count(*) from scoped where view_stage = 'WAITING' and 'APPROVAL' = any(blockers)),
      'ready', (select count(*) from scoped where view_stage = 'READY'),
      'in_qc', (select count(*) from scoped where stage = 'QC'),
      'due_soon', (select count(*) from scoped where stage in ('OPEN', 'FITTING', 'QC') and due_on between today and today + 3),
      'overdue', (select count(*) from scoped where stage in ('OPEN', 'FITTING', 'QC') and due_on < today)),
    'is_lead', app_private.is_accessories_lead(organization),
    'viewer_id', auth.uid(),
    'branches', app_private.accessory_branches_json(organization),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'version', paged.version, 'job_number', paged.job_number,
        'stage', paged.view_stage, 'blockers', to_jsonb(paged.blockers),
        'branch_id', paged.branch_id, 'branch_name', (select name from public.branches where id = paged.branch_id),
        'booking_id', paged.booking_id, 'booking_number', paged.booking_number,
        'counter_sale_id', paged.counter_sale_id, 'sale_number', paged.sale_number,
        'customer_id', paged.customer_id, 'customer_name', paged.customer_name, 'customer_phone', paged.customer_phone,
        'vehicle', case when paged.variant_id is not null then app_private.delivery_vehicle_label(paged.variant_id) end,
        'consultant_name', (select full_name from public.profiles where id = paged.consultant_id),
        'expected_delivery_date', paged.expected_delivery_date, 'due_on', paged.due_on,
        'overdue', paged.stage in ('OPEN', 'FITTING', 'QC') and paged.due_on < today,
        'items_total', (paged.counts->>'total')::int, 'items_fitted', (paged.counts->>'fitted')::int,
        'value', (paged.counts->>'value')::numeric,
        'assigned_user_id', paged.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = paged.assigned_user_id),
        'fitter_name', paged.fitter_name, 'qc_fail_count', paged.qc_fail_count,
        'completed_at', paged.completed_at, 'close_reason', paged.close_reason,
        'created_at', paged.created_at, 'last_activity_at', paged.last_activity_at
      ) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_accessory_jobs_page(text, uuid, uuid, text, text, integer, integer) from public, anon;
grant execute on function public.get_accessory_jobs_page(text, uuid, uuid, text, text, integer, integer) to authenticated;

-- ------------------------------------------------------------------ one job
create or replace function app_private.accessory_job_items_json(target_job_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', item_row.id, 'version', item_row.version, 'accessory_id', item_row.accessory_id,
    'name', accessory_row.name, 'part_number', accessory_row.part_number, 'category', accessory_row.category,
    'image_object_file_id', accessory_row.image_object_file_id,
    'quantity', item_row.quantity, 'mrp', coalesce(item_row.mrp, accessory_row.price),
    'unit_price', item_row.unit_price, 'discount', item_row.discount,
    'line_total', item_row.unit_price * item_row.quantity,
    'status', item_row.status, 'source', item_row.source,
    'pack_id', item_row.pack_id, 'pack_name', (select name from public.accessory_packs where id = item_row.pack_id),
    'approval_status', item_row.approval_status,
    'approved_by_name', (select full_name from public.profiles where id = item_row.approved_by),
    'added_by_name', (select full_name from public.profiles where id = item_row.added_by),
    'note', item_row.note,
    'available', app_private.accessory_available(item_row.accessory_id, booking_row.branch_id),
    'fitted_at', item_row.fitted_at,
    'return_requested_at', item_row.return_requested_at, 'return_reason', item_row.return_reason,
    'returned_at', item_row.returned_at, 'cancelled_at', item_row.cancelled_at
  ) order by (item_row.status = 'CANCELLED'), item_row.created_at, accessory_row.name), '[]'::jsonb)
  from public.booking_accessories item_row
  join public.accessories accessory_row on accessory_row.id = item_row.accessory_id
  join public.bookings booking_row on booking_row.id = item_row.booking_id
  where item_row.job_id = target_job_id;
$$;
revoke all on function app_private.accessory_job_items_json(uuid) from public, anon, authenticated;

create or replace function app_private.accessory_sale_lines_json(target_sale_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', line_row.id, 'accessory_id', line_row.accessory_id, 'name', accessory_row.name,
    'part_number', accessory_row.part_number, 'category', accessory_row.category,
    'quantity', line_row.quantity, 'mrp', line_row.mrp, 'unit_price', line_row.unit_price,
    'line_total', line_row.unit_price * line_row.quantity) order by accessory_row.name), '[]'::jsonb)
  from public.accessory_counter_sale_lines line_row
  join public.accessories accessory_row on accessory_row.id = line_row.accessory_id
  where line_row.counter_sale_id = target_sale_id;
$$;
revoke all on function app_private.accessory_sale_lines_json(uuid) from public, anon, authenticated;

create or replace function app_private.accessory_events_json(target_job_id uuid, target_order_id uuid, target_sale_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', event_row.id, 'event', event_row.event, 'note', event_row.note,
    'metadata', event_row.metadata, 'actor_name', profile_row.full_name, 'created_at', event_row.created_at)
    order by event_row.created_at desc, event_row.id), '[]'::jsonb)
  from public.accessory_events event_row
  left join public.profiles profile_row on profile_row.id = event_row.actor_id
  where (target_job_id is not null and event_row.job_id = target_job_id)
     or (target_order_id is not null and event_row.purchase_order_id = target_order_id)
     or (target_sale_id is not null and event_row.counter_sale_id = target_sale_id);
$$;
revoke all on function app_private.accessory_events_json(uuid, uuid, uuid) from public, anon, authenticated;

-- Can the caller read a job? The desk of its branch, or anyone with accessories.view who can see
-- the booking (the consultant their own, managers by scope).
create or replace function app_private.can_read_accessory_job(job_row public.accessory_fitment_jobs)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.has_permission(job_row.organization_id, 'accessories.view')
    and ((app_private.is_accessories_desk(job_row.organization_id)
          and app_private.can_access_branch(job_row.organization_id, job_row.branch_id))
         or exists (select 1 from public.bookings booking_row
                    where booking_row.id = job_row.booking_id
                      and app_private.can_access_record(booking_row.organization_id, booking_row.branch_id,
                            booking_row.team_id, booking_row.assigned_user_id)));
$$;
revoke all on function app_private.can_read_accessory_job(public.accessory_fitment_jobs) from public, anon, authenticated;

create or replace function public.get_accessory_job_detail(target_job_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.view', false);
  job_row public.accessory_fitment_jobs%rowtype;
  settings_row public.accessories_settings%rowtype;
  can_work boolean;
begin
  select * into job_row from public.accessory_fitment_jobs where id = target_job_id and organization_id = organization;
  if not found or not app_private.can_read_accessory_job(job_row) then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_JOB_NOT_FOUND';
  end if;
  perform app_private.ensure_accessories_defaults(organization);
  select * into settings_row from public.accessories_settings where organization_id = organization;
  can_work := app_private.has_permission(organization, 'accessories.manage')
    and app_private.is_accessories_desk(organization) and app_private.can_access_branch(organization, job_row.branch_id);
  return jsonb_build_object(
    'id', job_row.id, 'version', job_row.version, 'job_number', job_row.job_number,
    'stage', app_private.accessory_job_view_stage(job_row), 'raw_stage', job_row.stage,
    'blockers', to_jsonb(app_private.accessory_job_blockers(job_row)),
    'counts', app_private.accessory_job_item_counts(job_row.id),
    'branch_id', job_row.branch_id, 'branch_name', (select name from public.branches where id = job_row.branch_id),
    'due_on', job_row.due_on,
    'assigned_user_id', job_row.assigned_user_id,
    'assigned_user_name', (select full_name from public.profiles where id = job_row.assigned_user_id),
    'claimed_at', job_row.claimed_at, 'fitter_name', job_row.fitter_name,
    'started_at', job_row.started_at, 'fitted_at', job_row.fitted_at,
    'qc_results', job_row.qc_results, 'qc_note', job_row.qc_note, 'qc_fail_count', job_row.qc_fail_count,
    'qc_by_name', (select full_name from public.profiles where id = job_row.qc_by), 'qc_passed_at', job_row.qc_passed_at,
    'qc_items', to_jsonb(settings_row.qc_items),
    'before_photos', app_private.accessory_files_json(job_row.before_photo_ids),
    'after_photos', app_private.accessory_files_json(job_row.after_photo_ids),
    'sales_note', job_row.sales_note, 'completed_at', job_row.completed_at,
    'cancelled_at', job_row.cancelled_at, 'close_reason', job_row.close_reason,
    'created_at', job_row.created_at, 'last_activity_at', job_row.last_activity_at,
    'customer', (select jsonb_build_object('id', customer_row.id, 'name', customer_row.full_name,
                   'phone', customer_row.primary_phone)
                 from public.customers customer_row where customer_row.id = job_row.customer_id),
    'booking', (select jsonb_build_object('id', booking_row.id, 'booking_number', booking_row.booking_number,
                  'status', booking_row.status, 'expected_delivery_date', booking_row.expected_delivery_date,
                  'consultant_name', (select full_name from public.profiles where id = booking_row.assigned_user_id),
                  'vehicle', app_private.delivery_vehicle_label(booking_row.variant_id),
                  'model_id', app_private.accessory_booking_model(booking_row.id),
                  'car', app_private.insurance_booking_car(booking_row.id),
                  'addons', app_private.booking_accessory_addons(booking_row.id),
                  'payment', app_private.booking_payment_summary(booking_row))
                from public.bookings booking_row where booking_row.id = job_row.booking_id),
    'sale', (select jsonb_build_object('id', sale_row.id, 'sale_number', sale_row.sale_number,
               'status', sale_row.status, 'total', sale_row.total, 'fitting_on', sale_row.fitting_on,
               'walk_in_name', sale_row.walk_in_name, 'walk_in_phone', sale_row.walk_in_phone,
               'lines', app_private.accessory_sale_lines_json(sale_row.id))
             from public.accessory_counter_sales sale_row where sale_row.id = job_row.counter_sale_id),
    'items', app_private.accessory_job_items_json(job_row.id),
    'events', app_private.accessory_events_json(job_row.id, null, null),
    'discount_limit_pct', settings_row.executive_discount_limit_pct,
    'can_work', can_work,
    'is_lead', can_work and app_private.is_accessories_lead(organization),
    'viewer_id', auth.uid());
end;
$$;
revoke all on function public.get_accessory_job_detail(uuid) from public, anon;
grant execute on function public.get_accessory_job_detail(uuid) to authenticated;

-- People a job can be given to: active Accessories Managers and Executives covering its branch.
create or replace function public.get_accessory_assignees(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  scope_ids uuid[] := app_private.accessory_scope(organization, target_branch_id);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', profile_row.id, 'name', profile_row.full_name,
      'role', (select role_row.name from public.user_role_assignments assignment_row
               join public.roles role_row on role_row.id = assignment_row.role_id
               where assignment_row.user_id = profile_row.id and assignment_row.active
                 and role_row.role_key in ('accessories_manager', 'accessories_executive') limit 1),
      'open_jobs', (select count(*) from public.accessory_fitment_jobs job_row
                    where job_row.organization_id = organization and job_row.assigned_user_id = profile_row.id
                      and job_row.stage in ('OPEN', 'FITTING', 'QC')))
      order by profile_row.full_name)
    from public.profiles profile_row
    where profile_row.id in (
      select person from unnest(scope_ids) branch_id,
        lateral app_private.accessories_desk_users(organization, branch_id) person)
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_accessory_assignees(uuid) from public, anon;
grant execute on function public.get_accessory_assignees(uuid) to authenticated;

-- ------------------------------------------------------------------ a booking's card
create or replace function public.get_booking_accessories_card(target_booking_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.view', false);
  booking_row public.bookings%rowtype;
  job_row public.accessory_fitment_jobs%rowtype;
begin
  select * into booking_row from public.bookings
  where id = target_booking_id and organization_id = organization and deleted_at is null;
  if not found or not (
       app_private.can_access_record(booking_row.organization_id, booking_row.branch_id, booking_row.team_id,
         booking_row.assigned_user_id)
       or (app_private.is_accessories_desk(organization) and app_private.can_access_branch(organization, booking_row.branch_id))) then
    raise exception using errcode = 'P0002', message = 'BOOKING_NOT_FOUND';
  end if;
  select * into job_row from public.accessory_fitment_jobs where booking_id = booking_row.id;
  return jsonb_build_object(
    'booking_id', booking_row.id, 'booking_number', booking_row.booking_number,
    'gate', app_private.accessory_delivery_gate(booking_row.id),
    'addons', app_private.booking_accessory_addons(booking_row.id),
    'job', case when job_row.id is null then null else jsonb_build_object(
      'id', job_row.id, 'job_number', job_row.job_number,
      'stage', app_private.accessory_job_view_stage(job_row),
      'blockers', to_jsonb(app_private.accessory_job_blockers(job_row)),
      'due_on', job_row.due_on, 'completed_at', job_row.completed_at, 'sales_note', job_row.sales_note,
      'assigned_user_name', (select full_name from public.profiles where id = job_row.assigned_user_id),
      'counts', app_private.accessory_job_item_counts(job_row.id)) end,
    'items', case when job_row.id is null then '[]'::jsonb else app_private.accessory_job_items_json(job_row.id) end,
    'can_request', app_private.can_access_record(booking_row.organization_id, booking_row.branch_id,
                     booking_row.team_id, booking_row.assigned_user_id)
                   and booking_row.status not in ('CANCELLED', 'DELIVERED'),
    'can_work', app_private.has_permission(organization, 'accessories.manage')
                and app_private.is_accessories_desk(organization)
                and app_private.can_access_branch(organization, booking_row.branch_id));
end;
$$;
revoke all on function public.get_booking_accessories_card(uuid) from public, anon;
grant execute on function public.get_booking_accessories_card(uuid) to authenticated;

-- ------------------------------------------------------------------ quotation picker
-- Packs for the model and items that fit it, with what is free in the branch. The model comes by
-- id, or by name as the quotation has it ("Nexon").
create or replace function public.get_accessory_picker(
  target_model text default null,
  target_model_id uuid default null,
  target_branch_id uuid default null,
  target_search text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.view', false);
  model_value text := nullif(btrim(coalesce(target_model, '')), '');
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  model uuid := target_model_id;
  branch uuid := target_branch_id;
begin
  if char_length(coalesce(model_value, '')) > 120 or char_length(coalesce(search_value, '')) > 120 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_QUERY';
  end if;
  if model is not null and not exists (select 1 from public.vehicle_models where id = model and organization_id = organization) then
    model := null;
  end if;
  if model is null and model_value is not null then
    select model_row.id into model from public.vehicle_models model_row
    where model_row.organization_id = organization
      and (lower(model_row.name) = lower(model_value)
           or lower(model_value) like '%' || lower(model_row.name) || '%')
    order by model_row.active desc, (lower(model_row.name) = lower(model_value)) desc, char_length(model_row.name) desc
    limit 1;
  end if;
  if branch is not null and not app_private.can_access_branch(organization, branch) then
    branch := null;
  end if;
  return jsonb_build_object(
    'model_id', model,
    'model_name', (select name from public.vehicle_models where id = model),
    'packs', coalesce((
      select jsonb_agg(jsonb_build_object('id', pack_row.id, 'name', pack_row.name, 'price', pack_row.price,
        'mrp_total', (select coalesce(sum(accessory_row.price * pack_item.quantity), 0)
                      from public.accessory_pack_items pack_item
                      join public.accessories accessory_row on accessory_row.id = pack_item.accessory_id
                      where pack_item.pack_id = pack_row.id),
        'items', (select coalesce(jsonb_agg(jsonb_build_object('accessory_id', accessory_row.id,
                    'name', accessory_row.name, 'quantity', pack_item.quantity, 'price', accessory_row.price)
                    order by accessory_row.name), '[]'::jsonb)
                  from public.accessory_pack_items pack_item
                  join public.accessories accessory_row on accessory_row.id = pack_item.accessory_id
                  where pack_item.pack_id = pack_row.id)) order by pack_row.price)
      from public.accessory_packs pack_row
      where pack_row.organization_id = organization and pack_row.model_id = model
        and pack_row.active and pack_row.deleted_at is null), '[]'::jsonb),
    'items', coalesce((
      select jsonb_agg(item order by item->>'category', item->>'name')
      from (
        select jsonb_build_object('id', accessory_row.id, 'name', accessory_row.name,
          'part_number', accessory_row.part_number, 'category', accessory_row.category,
          'price', accessory_row.price, 'oem', accessory_row.oem,
          'image_object_file_id', accessory_row.image_object_file_id,
          'available', case when branch is null then accessory_row.stock_quantity
                            else app_private.accessory_available(accessory_row.id, branch) end) as item
        from public.accessories accessory_row
        where accessory_row.organization_id = organization and accessory_row.active
          and app_private.accessory_fits(accessory_row.id, model)
          and (search_value is null or accessory_row.name ilike '%' || search_value || '%'
               or accessory_row.part_number ilike '%' || search_value || '%')
        order by accessory_row.category, accessory_row.name
        limit 80) picked), '[]'::jsonb));
end;
$$;
revoke all on function public.get_accessory_picker(text, uuid, uuid, text) from public, anon;
grant execute on function public.get_accessory_picker(text, uuid, uuid, text) to authenticated;

-- ------------------------------------------------------------------ counter sales
create or replace function public.get_accessory_counter_sales_page(
  target_view text default 'MONTH',
  target_branch_id uuid default null,
  target_search text default null,
  page_number integer default 1,
  page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  scope_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  search_digits text;
  today date := (now() at time zone 'Asia/Kolkata')::date;
  month_start date := date_trunc('month', now() at time zone 'Asia/Kolkata')::date;
  result jsonb;
begin
  if target_view not in ('TODAY', 'MONTH', 'PENDING', 'CANCELLED', 'ALL')
     or page_number < 1 or page_size not in (25, 50, 100)
     or char_length(coalesce(search_value, '')) > 120 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_QUERY';
  end if;
  scope_ids := app_private.accessory_scope(organization, target_branch_id);
  search_digits := regexp_replace(coalesce(search_value, ''), '\D', '', 'g');
  with scoped as materialized (
    select sale_row.*, (sale_row.sold_at at time zone 'Asia/Kolkata')::date as sold_on,
      coalesce(customer_row.full_name, sale_row.walk_in_name) as customer_name,
      coalesce(customer_row.primary_phone, sale_row.walk_in_phone) as customer_phone
    from public.accessory_counter_sales sale_row
    left join public.customers customer_row on customer_row.id = sale_row.customer_id
    where sale_row.organization_id = organization and sale_row.branch_id = any(scope_ids)
  ), filtered as materialized (
    select scoped.* from scoped
    where search_value is null
       or scoped.sale_number ilike '%' || search_value || '%'
       or coalesce(scoped.dms_bill_number, '') ilike '%' || search_value || '%'
       or coalesce(scoped.customer_name, '') ilike '%' || search_value || '%'
       or (char_length(search_digits) >= 4 and coalesce(scoped.customer_phone, '') like '%' || search_digits || '%')
  ), viewed as materialized (
    select filtered.* from filtered
    where case target_view
      when 'TODAY' then filtered.sold_on = today and filtered.status <> 'CANCELLED'
      when 'MONTH' then filtered.sold_on >= month_start and filtered.status <> 'CANCELLED'
      when 'PENDING' then filtered.status = 'PENDING_APPROVAL'
      when 'CANCELLED' then filtered.status = 'CANCELLED'
      else true end
  ), paged as (
    select viewed.* from viewed order by viewed.sold_at desc, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'TODAY', (select count(*) from filtered where sold_on = today and status <> 'CANCELLED'),
      'MONTH', (select count(*) from filtered where sold_on >= month_start and status <> 'CANCELLED'),
      'PENDING', (select count(*) from filtered where status = 'PENDING_APPROVAL'),
      'CANCELLED', (select count(*) from filtered where status = 'CANCELLED'),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'today_value', (select coalesce(sum(total), 0) from scoped where sold_on = today and status = 'COMPLETED'),
      'month_value', (select coalesce(sum(total), 0) from scoped where sold_on >= month_start and status = 'COMPLETED'),
      'month_count', (select count(*) from scoped where sold_on >= month_start and status = 'COMPLETED'),
      'average_bill', (select coalesce(round(avg(total)), 0) from scoped where sold_on >= month_start and status = 'COMPLETED'),
      'pending', (select count(*) from scoped where status = 'PENDING_APPROVAL')),
    'is_lead', app_private.is_accessories_lead(organization),
    'branches', app_private.accessory_branches_json(organization),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'version', paged.version, 'sale_number', paged.sale_number, 'status', paged.status,
        'branch_id', paged.branch_id, 'branch_name', (select name from public.branches where id = paged.branch_id),
        'customer_id', paged.customer_id, 'customer_name', paged.customer_name, 'customer_phone', paged.customer_phone,
        'walk_in', paged.customer_id is null,
        'items', (select string_agg(accessory_row.name || case when line_row.quantity > 1 then ' ×' || line_row.quantity else '' end,
                    ', ' order by accessory_row.name)
                  from public.accessory_counter_sale_lines line_row
                  join public.accessories accessory_row on accessory_row.id = line_row.accessory_id
                  where line_row.counter_sale_id = paged.id),
        'mrp_total', paged.mrp_total, 'discount', paged.discount, 'total', paged.total,
        'payment_mode', paged.payment_mode, 'dms_bill_number', paged.dms_bill_number,
        'needs_fitting', paged.needs_fitting,
        'job', (select jsonb_build_object('id', job_row.id, 'job_number', job_row.job_number,
                  'stage', app_private.accessory_job_view_stage(job_row))
                from public.accessory_fitment_jobs job_row where job_row.counter_sale_id = paged.id),
        'sold_by_name', (select full_name from public.profiles where id = paged.sold_by),
        'sold_at', paged.sold_at, 'cancel_reason', paged.cancel_reason
      ) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_accessory_counter_sales_page(text, uuid, text, integer, integer) from public, anon;
grant execute on function public.get_accessory_counter_sales_page(text, uuid, text, integer, integer) to authenticated;

create or replace function public.get_accessory_counter_sale_detail(target_sale_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  sale_row public.accessory_counter_sales%rowtype;
begin
  select * into sale_row from public.accessory_counter_sales where id = target_sale_id and organization_id = organization;
  if not found or not app_private.can_access_branch(organization, sale_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_SALE_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'id', sale_row.id, 'version', sale_row.version, 'sale_number', sale_row.sale_number, 'status', sale_row.status,
    'branch_id', sale_row.branch_id, 'branch_name', (select name from public.branches where id = sale_row.branch_id),
    'customer', (select jsonb_build_object('id', customer_row.id, 'name', customer_row.full_name, 'phone', customer_row.primary_phone)
                 from public.customers customer_row where customer_row.id = sale_row.customer_id),
    'walk_in_name', sale_row.walk_in_name, 'walk_in_phone', sale_row.walk_in_phone,
    'mrp_total', sale_row.mrp_total, 'discount', sale_row.discount, 'total', sale_row.total,
    'discount_pct', case when sale_row.mrp_total > 0 then round(sale_row.discount * 100 / sale_row.mrp_total, 1) else 0 end,
    'payment_mode', sale_row.payment_mode, 'payment_reference', sale_row.payment_reference,
    'dms_bill_number', sale_row.dms_bill_number, 'needs_fitting', sale_row.needs_fitting,
    'fitting_on', sale_row.fitting_on, 'note', sale_row.note,
    'sold_by_name', (select full_name from public.profiles where id = sale_row.sold_by), 'sold_at', sale_row.sold_at,
    'approved_by_name', (select full_name from public.profiles where id = sale_row.approved_by), 'approved_at', sale_row.approved_at,
    'cancelled_by_name', (select full_name from public.profiles where id = sale_row.cancelled_by),
    'cancelled_at', sale_row.cancelled_at, 'cancel_reason', sale_row.cancel_reason,
    'lines', app_private.accessory_sale_lines_json(sale_row.id),
    'job', (select jsonb_build_object('id', job_row.id, 'job_number', job_row.job_number,
              'stage', app_private.accessory_job_view_stage(job_row))
            from public.accessory_fitment_jobs job_row where job_row.counter_sale_id = sale_row.id),
    'events', app_private.accessory_events_json(null, null, sale_row.id),
    'is_lead', app_private.is_accessories_lead(organization));
end;
$$;
revoke all on function public.get_accessory_counter_sale_detail(uuid) from public, anon;
grant execute on function public.get_accessory_counter_sale_detail(uuid) to authenticated;

-- ------------------------------------------------------------------ supplier orders
create or replace function public.get_accessory_orders_page(
  target_view text default 'OPEN',
  target_branch_id uuid default null,
  target_search text default null,
  page_number integer default 1,
  page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  scope_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  today date := (now() at time zone 'Asia/Kolkata')::date;
  month_start timestamptz := date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
  open_statuses text[] := array['DRAFT', 'SUBMITTED', 'PLACED', 'PARTLY_RECEIVED'];
  result jsonb;
begin
  if target_view not in ('OPEN', 'DRAFT', 'SUBMITTED', 'PLACED', 'RECEIVED', 'CANCELLED', 'ALL')
     or page_number < 1 or page_size not in (25, 50, 100)
     or char_length(coalesce(search_value, '')) > 120 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_QUERY';
  end if;
  scope_ids := app_private.accessory_scope(organization, target_branch_id);
  with scoped as materialized (
    select order_row.*, supplier_row.name as supplier_name,
      (select coalesce(sum(line_row.quantity), 0) from public.accessory_purchase_order_lines line_row
       where line_row.purchase_order_id = order_row.id) as units,
      (select coalesce(sum(line_row.received_quantity), 0) from public.accessory_purchase_order_lines line_row
       where line_row.purchase_order_id = order_row.id) as units_received
    from public.accessory_purchase_orders order_row
    join public.accessory_suppliers supplier_row on supplier_row.id = order_row.supplier_id
    where order_row.organization_id = organization and order_row.branch_id = any(scope_ids)
  ), filtered as materialized (
    select scoped.* from scoped
    where search_value is null or scoped.po_number ilike '%' || search_value || '%'
       or scoped.supplier_name ilike '%' || search_value || '%'
  ), viewed as materialized (
    select filtered.* from filtered
    where case target_view
      when 'OPEN' then filtered.status = any(open_statuses)
      when 'PLACED' then filtered.status in ('PLACED', 'PARTLY_RECEIVED')
      when 'ALL' then true
      else filtered.status = target_view end
  ), paged as (
    select viewed.* from viewed
    order by (viewed.status in ('RECEIVED', 'CANCELLED'))::int, viewed.created_at desc, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'OPEN', (select count(*) from filtered where status = any(open_statuses)),
      'DRAFT', (select count(*) from filtered where status = 'DRAFT'),
      'SUBMITTED', (select count(*) from filtered where status = 'SUBMITTED'),
      'PLACED', (select count(*) from filtered where status in ('PLACED', 'PARTLY_RECEIVED')),
      'RECEIVED', (select count(*) from filtered where status = 'RECEIVED'),
      'CANCELLED', (select count(*) from filtered where status = 'CANCELLED'),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'drafts', (select count(*) from scoped where status = 'DRAFT'),
      'to_approve', (select count(*) from scoped where status = 'SUBMITTED'),
      'on_order', (select count(*) from scoped where status in ('PLACED', 'PARTLY_RECEIVED')),
      'on_order_value', (select coalesce(sum(total_amount), 0) from scoped where status in ('PLACED', 'PARTLY_RECEIVED')),
      'overdue', (select count(*) from scoped where status in ('PLACED', 'PARTLY_RECEIVED') and expected_on < today),
      'received_month', (select count(*) from scoped where status = 'RECEIVED' and received_at >= month_start)),
    'is_lead', app_private.is_accessories_lead(organization),
    'branches', app_private.accessory_branches_json(organization),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'version', paged.version, 'po_number', paged.po_number, 'status', paged.status,
        'branch_id', paged.branch_id, 'branch_name', (select name from public.branches where id = paged.branch_id),
        'supplier_id', paged.supplier_id, 'supplier_name', paged.supplier_name,
        'lines', (select count(*) from public.accessory_purchase_order_lines where purchase_order_id = paged.id),
        'units', paged.units, 'units_received', paged.units_received,
        'total_amount', paged.total_amount, 'expected_on', paged.expected_on,
        'overdue', paged.status in ('PLACED', 'PARTLY_RECEIVED') and paged.expected_on < today,
        'created_by_name', (select full_name from public.profiles where id = paged.created_by),
        'created_at', paged.created_at, 'placed_at', paged.placed_at, 'received_at', paged.received_at
      ) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_accessory_orders_page(text, uuid, text, integer, integer) from public, anon;
grant execute on function public.get_accessory_orders_page(text, uuid, text, integer, integer) to authenticated;

create or replace function public.get_accessory_order_detail(target_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  order_row public.accessory_purchase_orders%rowtype;
begin
  select * into order_row from public.accessory_purchase_orders where id = target_order_id and organization_id = organization;
  if not found or not app_private.can_access_branch(organization, order_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_ORDER_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'id', order_row.id, 'version', order_row.version, 'po_number', order_row.po_number, 'status', order_row.status,
    'branch_id', order_row.branch_id, 'branch_name', (select name from public.branches where id = order_row.branch_id),
    'supplier', (select jsonb_build_object('id', supplier_row.id, 'name', supplier_row.name, 'gstin', supplier_row.gstin,
                   'contact_name', supplier_row.contact_name, 'phone', supplier_row.phone, 'email', supplier_row.email,
                   'lead_days', supplier_row.lead_days)
                 from public.accessory_suppliers supplier_row where supplier_row.id = order_row.supplier_id),
    'expected_on', order_row.expected_on, 'note', order_row.note, 'total_amount', order_row.total_amount,
    'created_by_name', (select full_name from public.profiles where id = order_row.created_by),
    'created_at', order_row.created_at,
    'submitted_by_name', (select full_name from public.profiles where id = order_row.submitted_by),
    'submitted_at', order_row.submitted_at,
    'placed_by_name', (select full_name from public.profiles where id = order_row.placed_by), 'placed_at', order_row.placed_at,
    'received_at', order_row.received_at,
    'cancelled_by_name', (select full_name from public.profiles where id = order_row.cancelled_by),
    'cancelled_at', order_row.cancelled_at, 'cancel_reason', order_row.cancel_reason,
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object('id', line_row.id, 'accessory_id', line_row.accessory_id,
        'name', accessory_row.name, 'part_number', accessory_row.part_number,
        'quantity', line_row.quantity, 'unit_cost', line_row.unit_cost,
        'line_total', line_row.quantity * line_row.unit_cost,
        'received_quantity', line_row.received_quantity,
        'in_stock', coalesce((select quantity from public.accessory_branch_stock stock_row
                              where stock_row.accessory_id = line_row.accessory_id
                                and stock_row.branch_id = order_row.branch_id), 0))
        order by accessory_row.name)
      from public.accessory_purchase_order_lines line_row
      join public.accessories accessory_row on accessory_row.id = line_row.accessory_id
      where line_row.purchase_order_id = order_row.id), '[]'::jsonb),
    'events', app_private.accessory_events_json(null, order_row.id, null),
    'is_lead', app_private.is_accessories_lead(organization));
end;
$$;
revoke all on function public.get_accessory_order_detail(uuid) from public, anon;
grant execute on function public.get_accessory_order_detail(uuid) to authenticated;

create or replace function public.get_accessory_suppliers(include_inactive boolean default false)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
begin
  return jsonb_build_object(
    'is_lead', app_private.is_accessories_lead(organization),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('id', supplier_row.id, 'version', supplier_row.version,
        'name', supplier_row.name, 'gstin', supplier_row.gstin, 'contact_name', supplier_row.contact_name,
        'phone', supplier_row.phone, 'email', supplier_row.email, 'lead_days', supplier_row.lead_days,
        'active', supplier_row.active,
        'open_orders', (select count(*) from public.accessory_purchase_orders order_row
                        where order_row.supplier_id = supplier_row.id
                          and order_row.status in ('DRAFT', 'SUBMITTED', 'PLACED', 'PARTLY_RECEIVED')),
        'last_order_at', (select max(order_row.created_at) from public.accessory_purchase_orders order_row
                          where order_row.supplier_id = supplier_row.id))
        order by supplier_row.active desc, supplier_row.name)
      from public.accessory_suppliers supplier_row
      where supplier_row.organization_id = organization and supplier_row.deleted_at is null
        and (include_inactive or supplier_row.active)), '[]'::jsonb));
end;
$$;
revoke all on function public.get_accessory_suppliers(boolean) from public, anon;
grant execute on function public.get_accessory_suppliers(boolean) to authenticated;

-- Items a branch should order: free stock at or under the reorder level, or short for jobs,
-- with no open order covering them. The cost is the last order's, else the catalogue cost.
create or replace function public.get_accessory_reorder_suggestions(target_branch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
begin
  if target_branch_id is null or not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  return coalesce((
    select jsonb_agg(suggestion order by (suggestion->>'short_for_jobs')::int desc, suggestion->>'name')
    from (
      select jsonb_build_object('accessory_id', accessory_row.id, 'name', accessory_row.name,
        'part_number', accessory_row.part_number, 'category', accessory_row.category,
        'in_stock', coalesce(stock_row.quantity, 0), 'reorder_level', coalesce(stock_row.reorder_level, 3),
        'available', free.available, 'short_for_jobs', greatest(-free.available, 0) + waiting.units,
        'suggested_quantity', greatest(coalesce(stock_row.reorder_level, 3) * 2 - free.available, 1) + waiting.units,
        'unit_cost', coalesce((select line_row.unit_cost from public.accessory_purchase_order_lines line_row
                               join public.accessory_purchase_orders order_row on order_row.id = line_row.purchase_order_id
                               where line_row.accessory_id = accessory_row.id and order_row.status <> 'CANCELLED'
                               order by order_row.created_at desc limit 1),
                              accessory_row.cost_price, round(accessory_row.price * 0.7, 2))) as suggestion
      from public.accessories accessory_row
      left join public.accessory_branch_stock stock_row
        on stock_row.accessory_id = accessory_row.id and stock_row.branch_id = target_branch_id
      cross join lateral (select app_private.accessory_available(accessory_row.id, target_branch_id) as available) free
      cross join lateral (
        select coalesce(sum(item_row.quantity), 0)::int as units
        from public.booking_accessories item_row
        join public.bookings booking_row on booking_row.id = item_row.booking_id
        where item_row.accessory_id = accessory_row.id and booking_row.branch_id = target_branch_id
          and item_row.status = 'ORDERED' and item_row.approval_status in ('NOT_NEEDED', 'APPROVED')) waiting
      where accessory_row.organization_id = organization and accessory_row.active
        and (free.available <= coalesce(stock_row.reorder_level, 3) or waiting.units > 0)
        and not exists (
          select 1 from public.accessory_purchase_order_lines line_row
          join public.accessory_purchase_orders order_row on order_row.id = line_row.purchase_order_id
          where line_row.accessory_id = accessory_row.id and order_row.branch_id = target_branch_id
            and order_row.status in ('DRAFT', 'SUBMITTED', 'PLACED', 'PARTLY_RECEIVED')
            and line_row.received_quantity < line_row.quantity)
    ) rows), '[]'::jsonb);
end;
$$;
revoke all on function public.get_accessory_reorder_suggestions(uuid) from public, anon;
grant execute on function public.get_accessory_reorder_suggestions(uuid) to authenticated;

-- ------------------------------------------------------------------ catalogue
create or replace function public.get_accessory_catalogue_page(
  target_category text default null,
  target_search text default null,
  target_model_id uuid default null,
  include_inactive boolean default true,
  page_number integer default 1,
  page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.view', false);
  category_value text := nullif(upper(btrim(coalesce(target_category, ''))), '');
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if page_number < 1 or page_size not in (25, 50, 100) or char_length(coalesce(search_value, '')) > 120 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_QUERY';
  end if;
  with filtered as materialized (
    select accessory_row.* from public.accessories accessory_row
    where accessory_row.organization_id = organization
      and (include_inactive or accessory_row.active)
      and (category_value is null or accessory_row.category = category_value)
      and (target_model_id is null or app_private.accessory_fits(accessory_row.id, target_model_id))
      and (search_value is null or accessory_row.name ilike '%' || search_value || '%'
           or accessory_row.part_number ilike '%' || search_value || '%')
  ), paged as (
    select filtered.* from filtered order by filtered.active desc, filtered.category, filtered.name, filtered.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'kpis', jsonb_build_object(
      'items', (select count(*) from public.accessories where organization_id = organization),
      'active', (select count(*) from public.accessories where organization_id = organization and active),
      'packs', (select count(*) from public.accessory_packs where organization_id = organization and deleted_at is null and active),
      'stock_value', (select coalesce(sum(stock_row.quantity * coalesce(accessory_row.cost_price, accessory_row.price)), 0)
                      from public.accessory_branch_stock stock_row
                      join public.accessories accessory_row on accessory_row.id = stock_row.accessory_id
                      where stock_row.organization_id = organization
                        and app_private.can_access_branch(organization, stock_row.branch_id))),
    'can_edit', app_private.has_permission(organization, 'accessories.manage') and app_private.is_accessories_lead(organization),
    'models', coalesce((select jsonb_agg(jsonb_build_object('id', model_row.id, 'name', model_row.name) order by model_row.name)
                        from public.vehicle_models model_row
                        where model_row.organization_id = organization and model_row.active), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'name', paged.name, 'part_number', paged.part_number, 'category', paged.category,
        'price', paged.price, 'cost_price', paged.cost_price, 'hsn_code', paged.hsn_code,
        'description', paged.description, 'oem', paged.oem, 'active', paged.active,
        'stock_quantity', paged.stock_quantity, 'image_object_file_id', paged.image_object_file_id,
        'margin_pct', case when paged.cost_price is not null and paged.price > 0
                           then round((paged.price - paged.cost_price) * 100 / paged.price, 1) end,
        'fits', coalesce((select jsonb_agg(jsonb_build_object('id', model_row.id, 'name', model_row.name) order by model_row.name)
                          from public.accessory_models fit_row
                          join public.vehicle_models model_row on model_row.id = fit_row.model_id
                          where fit_row.accessory_id = paged.id), '[]'::jsonb),
        'updated_at', paged.updated_at
      ) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_accessory_catalogue_page(text, text, uuid, boolean, integer, integer) from public, anon;
grant execute on function public.get_accessory_catalogue_page(text, text, uuid, boolean, integer, integer) to authenticated;

create or replace function public.get_accessory_packs(target_model_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.view', false);
begin
  return jsonb_build_object(
    'can_edit', app_private.has_permission(organization, 'accessories.manage') and app_private.is_accessories_lead(organization),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('id', pack_row.id, 'version', pack_row.version, 'name', pack_row.name,
        'model_id', pack_row.model_id, 'model_name', model_row.name, 'price', pack_row.price, 'active', pack_row.active,
        'mrp_total', (select coalesce(sum(accessory_row.price * pack_item.quantity), 0)
                      from public.accessory_pack_items pack_item
                      join public.accessories accessory_row on accessory_row.id = pack_item.accessory_id
                      where pack_item.pack_id = pack_row.id),
        'items', (select coalesce(jsonb_agg(jsonb_build_object('accessory_id', accessory_row.id, 'name', accessory_row.name,
                    'part_number', accessory_row.part_number, 'quantity', pack_item.quantity, 'price', accessory_row.price)
                    order by accessory_row.name), '[]'::jsonb)
                  from public.accessory_pack_items pack_item
                  join public.accessories accessory_row on accessory_row.id = pack_item.accessory_id
                  where pack_item.pack_id = pack_row.id),
        'sold_month', (select count(distinct item_row.booking_id) from public.booking_accessories item_row
                       where item_row.pack_id = pack_row.id and item_row.status <> 'CANCELLED'
                         and item_row.created_at >= date_trunc('month', now())))
        order by model_row.name, pack_row.price)
      from public.accessory_packs pack_row
      join public.vehicle_models model_row on model_row.id = pack_row.model_id
      where pack_row.organization_id = organization and pack_row.deleted_at is null
        and (target_model_id is null or pack_row.model_id = target_model_id)), '[]'::jsonb));
end;
$$;
revoke all on function public.get_accessory_packs(uuid) from public, anon;
grant execute on function public.get_accessory_packs(uuid) to authenticated;

create or replace function public.get_accessories_settings()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  settings_row public.accessories_settings%rowtype;
begin
  select * into settings_row from public.accessories_settings where organization_id = organization;
  if not found then
    settings_row.executive_discount_limit_pct := 10;
    settings_row.qc_items := array['No scratches or dents from fitting', 'Wiring is neat and hidden',
      'Every fitted item works', 'Car cleaned after fitting', 'Customer''s old items handed back (mats, boxes)'];
    settings_row.reorder_alerts := true;
    settings_row.due_days_before_delivery := 1;
    settings_row.version := 0;
  end if;
  return jsonb_build_object('executive_discount_limit_pct', settings_row.executive_discount_limit_pct,
    'qc_items', to_jsonb(settings_row.qc_items), 'reorder_alerts', settings_row.reorder_alerts,
    'due_days_before_delivery', settings_row.due_days_before_delivery, 'version', settings_row.version,
    'updated_at', settings_row.updated_at,
    'updated_by_name', (select full_name from public.profiles where id = settings_row.updated_by),
    'can_edit', app_private.is_accessories_lead(organization));
end;
$$;
revoke all on function public.get_accessories_settings() from public, anon;
grant execute on function public.get_accessories_settings() to authenticated;

-- ------------------------------------------------------------------ dashboard
create or replace function public.get_accessories_dashboard(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  scope_ids uuid[];
  today date := (now() at time zone 'Asia/Kolkata')::date;
  month_start timestamptz := date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
  week_start timestamptz := date_trunc('week', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
  is_lead boolean;
  result jsonb;
begin
  scope_ids := app_private.accessory_scope(organization, target_branch_id);
  is_lead := app_private.is_accessories_lead(organization);
  with jobs as materialized (
    select job_row.*, app_private.accessory_job_view_stage(job_row) as view_stage,
      app_private.accessory_job_blockers(job_row) as blockers
    from public.accessory_fitment_jobs job_row
    where job_row.organization_id = organization and job_row.branch_id = any(scope_ids)
  ), fitted as materialized (
    -- Booking accessories fitted (value earned when fitted) and counter sales completed.
    select item_row.fitted_at as at, item_row.unit_price * item_row.quantity as value, item_row.quantity as units,
      accessory_row.category, accessory_row.name, 'BOOKING' as channel, booking_row.assigned_user_id as consultant_id
    from public.booking_accessories item_row
    join public.bookings booking_row on booking_row.id = item_row.booking_id
    join public.accessories accessory_row on accessory_row.id = item_row.accessory_id
    where item_row.organization_id = organization and booking_row.branch_id = any(scope_ids)
      and item_row.status = 'FITTED' and item_row.fitted_at >= now() - interval '70 days'
    union all
    select sale_row.sold_at, line_row.unit_price * line_row.quantity, line_row.quantity,
      accessory_row.category, accessory_row.name, 'COUNTER', null::uuid
    from public.accessory_counter_sale_lines line_row
    join public.accessory_counter_sales sale_row on sale_row.id = line_row.counter_sale_id
    join public.accessories accessory_row on accessory_row.id = line_row.accessory_id
    where sale_row.organization_id = organization and sale_row.branch_id = any(scope_ids)
      and sale_row.status = 'COMPLETED' and sale_row.sold_at >= now() - interval '70 days'
  ), delivered as materialized (
    select booking_row.id, booking_row.assigned_user_id,
      coalesce((select sum(item_row.unit_price * item_row.quantity) from public.booking_accessories item_row
                where item_row.booking_id = booking_row.id and item_row.status = 'FITTED'), 0) as accessory_value
    from public.delivery_cases delivery_row
    join public.bookings booking_row on booking_row.id = delivery_row.booking_id
    where delivery_row.organization_id = organization and delivery_row.branch_id = any(scope_ids)
      and delivery_row.status = 'DELIVERED' and delivery_row.delivered_at >= month_start
      and delivery_row.deleted_at is null
  ), low as materialized (
    select stock_row.accessory_id, stock_row.branch_id
    from public.accessory_branch_stock stock_row
    join public.accessories accessory_row on accessory_row.id = stock_row.accessory_id and accessory_row.active
    where stock_row.organization_id = organization and stock_row.branch_id = any(scope_ids)
      and app_private.accessory_available(stock_row.accessory_id, stock_row.branch_id) <= stock_row.reorder_level
  )
  select jsonb_build_object(
    'kpis', jsonb_build_object(
      'jobs_open', (select count(*) from jobs where stage in ('OPEN', 'FITTING', 'QC')),
      'waiting_car', (select count(*) from jobs where view_stage = 'WAITING' and 'CAR' = any(blockers)),
      'waiting_parts', (select count(*) from jobs where view_stage = 'WAITING' and 'PARTS' = any(blockers)),
      'waiting_approval', (select count(*) from jobs where view_stage = 'WAITING' and 'APPROVAL' = any(blockers)),
      'ready', (select count(*) from jobs where view_stage = 'READY'),
      'in_qc', (select count(*) from jobs where stage = 'QC'),
      'fitted_week', (select count(*) from jobs where stage = 'DONE' and completed_at >= week_start),
      'due_soon', (select count(*) from jobs where stage in ('OPEN', 'FITTING', 'QC') and due_on between today and today + 3),
      'overdue', (select count(*) from jobs where stage in ('OPEN', 'FITTING', 'QC') and due_on < today),
      'sales_month', (select coalesce(sum(value), 0) from fitted where at >= month_start),
      'booking_sales_month', (select coalesce(sum(value), 0) from fitted where at >= month_start and channel = 'BOOKING'),
      'counter_sales_month', (select coalesce(sum(value), 0) from fitted where at >= month_start and channel = 'COUNTER'),
      'counter_count_month', (select count(*) from public.accessory_counter_sales sale_row
                              where sale_row.organization_id = organization and sale_row.branch_id = any(scope_ids)
                                and sale_row.status = 'COMPLETED' and sale_row.sold_at >= month_start),
      'delivered_month', (select count(*) from delivered),
      'per_car', (select case when count(*) > 0 then round(sum(accessory_value) / count(*)) else 0 end from delivered),
      'low_stock', (select count(*) from low),
      'orders_to_approve', (select count(*) from public.accessory_purchase_orders order_row
                            where order_row.organization_id = organization and order_row.branch_id = any(scope_ids)
                              and order_row.status = 'SUBMITTED'),
      'sales_to_approve', (select count(*) from public.accessory_counter_sales sale_row
                           where sale_row.organization_id = organization and sale_row.branch_id = any(scope_ids)
                             and sale_row.status = 'PENDING_APPROVAL'),
      'returns_to_approve', (select count(*) from public.booking_accessories item_row
                             join public.bookings booking_row on booking_row.id = item_row.booking_id
                             where item_row.organization_id = organization and booking_row.branch_id = any(scope_ids)
                               and item_row.return_requested_at is not null and item_row.returned_at is null
                               and item_row.status = 'FITTED')),
    'attention', coalesce((
      select jsonb_agg(entry order by (entry->>'rank')::int, entry->>'due_on' nulls last) from (
        select jsonb_build_object('rank', 1, 'kind', 'APPROVAL', 'job_id', jobs.id, 'job_number', jobs.job_number,
          'label', 'Item waiting for approval', 'due_on', jobs.due_on) as entry
        from jobs where is_lead and view_stage = 'WAITING' and 'APPROVAL' = any(blockers)
        union all
        select jsonb_build_object('rank', 2, 'kind', 'OVERDUE', 'job_id', jobs.id, 'job_number', jobs.job_number,
          'label', 'Fitting overdue', 'due_on', jobs.due_on)
        from jobs where stage in ('OPEN', 'FITTING', 'QC') and due_on < today
        union all
        select jsonb_build_object('rank', 3, 'kind', 'QC', 'job_id', jobs.id, 'job_number', jobs.job_number,
          'label', 'Waiting for quality check', 'due_on', jobs.due_on)
        from jobs where stage = 'QC'
        union all
        select jsonb_build_object('rank', 4, 'kind', 'READY', 'job_id', jobs.id, 'job_number', jobs.job_number,
          'label', case when assigned_user_id is null then 'Ready to fit, not taken' else 'Ready to fit' end, 'due_on', jobs.due_on)
        from jobs where view_stage = 'READY' and due_on <= today + 3
        union all
        select jsonb_build_object('rank', 5, 'kind', 'ORDER', 'order_id', order_row.id, 'po_number', order_row.po_number,
          'label', 'Supplier order to approve', 'due_on', order_row.expected_on)
        from public.accessory_purchase_orders order_row
        where is_lead and order_row.organization_id = organization and order_row.branch_id = any(scope_ids)
          and order_row.status = 'SUBMITTED'
        union all
        select jsonb_build_object('rank', 6, 'kind', 'SALE', 'sale_id', sale_row.id, 'sale_number', sale_row.sale_number,
          'label', 'Counter sale discount to approve', 'due_on', null)
        from public.accessory_counter_sales sale_row
        where is_lead and sale_row.organization_id = organization and sale_row.branch_id = any(scope_ids)
          and sale_row.status = 'PENDING_APPROVAL'
        limit 12) entries), '[]'::jsonb),
    'sales_by_week', coalesce((
      select jsonb_agg(jsonb_build_object('week', to_char(weeks.week_start, 'YYYY-MM-DD'),
        'booking', coalesce((select sum(value) from fitted where channel = 'BOOKING'
                             and at >= weeks.week_start and at < weeks.week_start + interval '7 days'), 0),
        'counter', coalesce((select sum(value) from fitted where channel = 'COUNTER'
                             and at >= weeks.week_start and at < weeks.week_start + interval '7 days'), 0))
        order by weeks.week_start)
      from (select (week_start - (n * interval '7 days')) as week_start from generate_series(0, 7) n) weeks), '[]'::jsonb),
    'by_category', coalesce((
      select jsonb_agg(jsonb_build_object('category', category, 'value', value) order by value desc)
      from (select category, sum(value) as value from fitted where at >= month_start group by category) grouped), '[]'::jsonb),
    'top_items', coalesce((
      select jsonb_agg(jsonb_build_object('name', name, 'units', units, 'value', value) order by value desc)
      from (select name, sum(units) as units, sum(value) as value from fitted where at >= month_start
            group by name order by sum(value) desc limit 8) grouped), '[]'::jsonb),
    'team', case when is_lead then coalesce((
      select jsonb_agg(jsonb_build_object('id', profile_row.id, 'name', profile_row.full_name,
        'open_jobs', (select count(*) from jobs where assigned_user_id = profile_row.id and stage in ('OPEN', 'FITTING', 'QC')),
        'fitted_month', (select count(*) from jobs where assigned_user_id = profile_row.id and stage = 'DONE'
                           and completed_at >= month_start)) order by profile_row.full_name)
      from public.profiles profile_row
      where profile_row.id in (select person from unnest(scope_ids) branch_id,
                               lateral app_private.accessories_desk_users(organization, branch_id) person)), '[]'::jsonb) end,
    'per_car_by_consultant', case when is_lead then coalesce((
      select jsonb_agg(jsonb_build_object('name', coalesce(profile_row.full_name, 'Unassigned'),
        'delivered', grouped.delivered, 'value', grouped.value,
        'per_car', round(grouped.value / grouped.delivered)) order by grouped.value desc)
      from (select assigned_user_id, count(*) as delivered, sum(accessory_value) as value
            from delivered group by assigned_user_id) grouped
      left join public.profiles profile_row on profile_row.id = grouped.assigned_user_id), '[]'::jsonb) end,
    'is_lead', is_lead,
    'branches', app_private.accessory_branches_json(organization)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_accessories_dashboard(uuid) from public, anon;
grant execute on function public.get_accessories_dashboard(uuid) to authenticated;
