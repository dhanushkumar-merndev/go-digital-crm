-- Accessories desk: how accessories reach a booking, and what they hold back (owner plan 2026-12-17).
--
-- 1. save_quotation accepts accessory_id / accessory_pack_id on ACCESSORY lines, checked against
--    the catalogue (active item, active pack of this dealership).
-- 2. A booking made from a quotation copies the picked items to booking_accessories (a pack is
--    expanded to its items, its price shared by MRP) and opens one fitting job for the booking.
--    A cancelled booking cancels the job; a new delivery date moves its due date.
-- 3. Old booking_accessories rows get their MRP and a job.
-- 4. Delivery's "Accessories fitted" line reads the fitting job (app_private.accessory_delivery_gate).
-- 5. What the customer owes includes items the desk added after booking (booking_payment_summary).
-- 6. Photos can be uploaded to a fitting job (authorize_object_action: accessory_job).

select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ------------------------------------------------------------------ 1. quotation lines
create or replace function app_private.validate_quotation_accessory(target_organization_id uuid,
  target_type text, target_item jsonb)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  accessory_text text := nullif(btrim(coalesce(target_item->>'accessory_id', '')), '');
  pack_text text := nullif(btrim(coalesce(target_item->>'accessory_pack_id', '')), '');
begin
  if accessory_text is null and pack_text is null then
    return;
  end if;
  if target_type <> 'ACCESSORY' or (accessory_text is not null and pack_text is not null)
     or coalesce(accessory_text, pack_text) !~ '^[0-9a-fA-F-]{36}$'
     or coalesce(target_item->>'quantity', '') !~ '^[0-9]{1,2}([.]0{1,2})?$' then
    raise exception using errcode = '22023', message = 'INVALID_QUOTATION_ITEM';
  end if;
  if accessory_text is not null and not exists (
      select 1 from public.accessories accessory_row
      where accessory_row.id = accessory_text::uuid and accessory_row.organization_id = target_organization_id
        and accessory_row.active) then
    raise exception using errcode = '22023', message = 'QUOTATION_ACCESSORY_NOT_FOUND';
  end if;
  if pack_text is not null and not exists (
      select 1 from public.accessory_packs pack_row
      where pack_row.id = pack_text::uuid and pack_row.organization_id = target_organization_id
        and pack_row.active and pack_row.deleted_at is null) then
    raise exception using errcode = '22023', message = 'QUOTATION_ACCESSORY_NOT_FOUND';
  end if;
end;
$$;
revoke all on function app_private.validate_quotation_accessory(uuid, text, jsonb) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.save_quotation(uuid, bigint, uuid, jsonb, uuid)'::regprocedure);
  keys_old constant text := $o$item - array['item_type', 'description', 'quantity', 'unit_price', 'adjustment']::text[] <> '{}'::jsonb$o$;
  keys_new constant text := $n$item - array['item_type', 'description', 'quantity', 'unit_price', 'adjustment', 'accessory_id', 'accessory_pack_id']::text[] <> '{}'::jsonb$n$;
  check_old constant text := $o$    gross_amount := gross_amount + item_quantity * item_unit_price;$o$;
  check_new constant text := $n$    perform app_private.validate_quotation_accessory(current_organization_id, normalized_type, item);
    gross_amount := gross_amount + item_quantity * item_unit_price;$n$;
  build_old constant text := $o$    normalized_items := normalized_items || jsonb_build_array(jsonb_build_object(
      'item_type', normalized_type,
      'description', normalized_description,
      'quantity', item_quantity,
      'unit_price', item_unit_price,
      'adjustment', item_adjustment
    ));$o$;
  build_new constant text := $n$    normalized_items := normalized_items || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'item_type', normalized_type,
      'description', normalized_description,
      'quantity', item_quantity,
      'unit_price', item_unit_price,
      'adjustment', item_adjustment,
      'accessory_id', lower(nullif(btrim(coalesce(item->>'accessory_id', '')), '')),
      'accessory_pack_id', lower(nullif(btrim(coalesce(item->>'accessory_pack_id', '')), ''))
    )));$n$;
  insert_old constant text := $o$  insert into public.quotation_items (
    organization_id, quotation_id, item_type, description,
    quantity, unit_price, adjustment
  )
  select
    current_organization_id,
    quotation_row.id,
    item_row->>'item_type',
    item_row->>'description',
    (item_row->>'quantity')::numeric,
    (item_row->>'unit_price')::numeric,
    (item_row->>'adjustment')::numeric
  from jsonb_array_elements(normalized_items) item_row;$o$;
  insert_new constant text := $n$  insert into public.quotation_items (
    organization_id, quotation_id, item_type, description,
    quantity, unit_price, adjustment, accessory_id, accessory_pack_id
  )
  select
    current_organization_id,
    quotation_row.id,
    item_row->>'item_type',
    item_row->>'description',
    (item_row->>'quantity')::numeric,
    (item_row->>'unit_price')::numeric,
    (item_row->>'adjustment')::numeric,
    (item_row->>'accessory_id')::uuid,
    (item_row->>'accessory_pack_id')::uuid
  from jsonb_array_elements(normalized_items) item_row;$n$;
begin
  if position('validate_quotation_accessory' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, keys_old), 1) <> 2
     or array_length(string_to_array(definition, check_old), 1) <> 2
     or array_length(string_to_array(definition, build_old), 1) <> 2
     or array_length(string_to_array(definition, insert_old), 1) <> 2 then
    raise exception 'save_quotation anchors not found once';
  end if;
  definition := replace(definition, keys_old, keys_new);
  definition := replace(definition, check_old, check_new);
  definition := replace(definition, build_old, build_new);
  definition := replace(definition, insert_old, insert_new);
  execute definition;
end;
$patch$;

-- ------------------------------------------------------------------ 2. booking job
-- The due date: the day before the promised delivery (setting), else a week from today.
create or replace function app_private.accessory_job_due_on(target_booking public.bookings)
returns date
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(target_booking.expected_delivery_date
                    - coalesce((select settings.due_days_before_delivery from public.accessories_settings settings
                                where settings.organization_id = target_booking.organization_id), 1),
                  (now() at time zone 'Asia/Kolkata')::date + 7);
$$;
revoke all on function app_private.accessory_job_due_on(public.bookings) from public, anon, authenticated;

-- The booking's fitting job, opened when it has none. A cancelled job reopens.
create or replace function app_private.ensure_booking_accessory_job(target_booking_id uuid)
returns public.accessory_fitment_jobs
language plpgsql
security definer
set search_path = ''
as $$
declare
  booking_row public.bookings%rowtype;
  job_row public.accessory_fitment_jobs%rowtype;
begin
  select * into booking_row from public.bookings where id = target_booking_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'BOOKING_NOT_FOUND';
  end if;
  perform app_private.ensure_accessories_defaults(booking_row.organization_id);
  select * into job_row from public.accessory_fitment_jobs where booking_id = target_booking_id for update;
  if not found then
    insert into public.accessory_fitment_jobs (organization_id, branch_id, job_number, booking_id, customer_id, due_on)
    values (booking_row.organization_id, booking_row.branch_id,
      app_private.next_accessory_number(booking_row.organization_id, 'JOB'), booking_row.id,
      booking_row.customer_id, app_private.accessory_job_due_on(booking_row))
    returning * into job_row;
    perform app_private.log_accessory_event(job_row.organization_id, job_row.id, null, null, 'job_opened',
      null, jsonb_build_object('booking_number', booking_row.booking_number));
    perform app_private.notify_accessories(job_row.organization_id,
      array(select app_private.accessories_desk_users(job_row.organization_id, job_row.branch_id)),
      'job_opened', 'New fitting job ' || job_row.job_number,
      'Booking ' || booking_row.booking_number || ' has accessories to fit.',
      'accessory_job', job_row.id, 'opened');
  elsif job_row.stage in ('CANCELLED', 'DONE') then
    update public.accessory_fitment_jobs
    set stage = 'OPEN', cancelled_at = null, close_reason = null, completed_at = null,
        due_on = app_private.accessory_job_due_on(booking_row), version = version + 1, updated_at = now()
    where id = job_row.id returning * into job_row;
    perform app_private.log_accessory_event(job_row.organization_id, job_row.id, null, null, 'job_reopened',
      'New items to fit', '{}'::jsonb);
  end if;
  return job_row;
end;
$$;
revoke all on function app_private.ensure_booking_accessory_job(uuid) from public, anon, authenticated;

-- Copies a quotation's picked accessories to its booking. A pack becomes its items, the pack
-- price shared by each item's MRP; a line's own discount comes along.
create or replace function app_private.copy_quotation_accessories(target_booking public.bookings)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  item_row public.quotation_items%rowtype;
  job_row public.accessory_fitment_jobs%rowtype;
  copied integer := 0;
  units integer;
  line_value numeric;
  pack_mrp numeric;
  accessory_row public.accessories%rowtype;
  pack_line record;
  share numeric;
  unit numeric;
begin
  if target_booking.quotation_id is null then
    return 0;
  end if;
  if exists (select 1 from public.booking_accessories where booking_id = target_booking.id and source = 'QUOTATION') then
    return 0;
  end if;
  if not exists (select 1 from public.quotation_items
                 where quotation_id = target_booking.quotation_id and deleted_at is null
                   and item_type = 'ACCESSORY' and (accessory_id is not null or accessory_pack_id is not null)) then
    return 0;
  end if;
  job_row := app_private.ensure_booking_accessory_job(target_booking.id);
  for item_row in
    select * from public.quotation_items
    where quotation_id = target_booking.quotation_id and deleted_at is null
      and item_type = 'ACCESSORY' and (accessory_id is not null or accessory_pack_id is not null)
    order by created_at, id
  loop
    units := greatest(round(item_row.quantity)::integer, 1);
    line_value := greatest(item_row.quantity * item_row.unit_price + item_row.adjustment, 0);
    if item_row.accessory_id is not null then
      select * into accessory_row from public.accessories where id = item_row.accessory_id;
      unit := round(line_value / units, 2);
      insert into public.booking_accessories (organization_id, booking_id, accessory_id, quantity, unit_price,
        status, source, mrp, discount, job_id, quotation_item_id, added_by)
      values (target_booking.organization_id, target_booking.id, item_row.accessory_id, units, unit,
        'ORDERED', 'QUOTATION', accessory_row.price, greatest(accessory_row.price * units - unit * units, 0),
        job_row.id, item_row.id, target_booking.assigned_user_id);
      copied := copied + 1;
    else
      select coalesce(sum(accessory_row2.price * pack_item.quantity), 0) into pack_mrp
      from public.accessory_pack_items pack_item
      join public.accessories accessory_row2 on accessory_row2.id = pack_item.accessory_id
      where pack_item.pack_id = item_row.accessory_pack_id;
      for pack_line in
        select pack_item.accessory_id, pack_item.quantity * units as quantity, accessory_row3.price
        from public.accessory_pack_items pack_item
        join public.accessories accessory_row3 on accessory_row3.id = pack_item.accessory_id
        where pack_item.pack_id = item_row.accessory_pack_id
        order by accessory_row3.name
      loop
        share := case when pack_mrp > 0 then line_value * pack_line.price * pack_line.quantity / (pack_mrp * units)
                      else 0 end;
        unit := round(share / pack_line.quantity, 2);
        insert into public.booking_accessories (organization_id, booking_id, accessory_id, quantity, unit_price,
          status, source, pack_id, mrp, discount, job_id, quotation_item_id, added_by)
        values (target_booking.organization_id, target_booking.id, pack_line.accessory_id, pack_line.quantity, unit,
          'ORDERED', 'QUOTATION', item_row.accessory_pack_id, pack_line.price,
          greatest(pack_line.price * pack_line.quantity - unit * pack_line.quantity, 0),
          job_row.id, item_row.id, target_booking.assigned_user_id);
        copied := copied + 1;
      end loop;
    end if;
  end loop;
  return copied;
end;
$$;
revoke all on function app_private.copy_quotation_accessories(public.bookings) from public, anon, authenticated;

create or replace function app_private.sync_booking_accessory_job()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  job_row public.accessory_fitment_jobs%rowtype;
begin
  if tg_op = 'INSERT' then
    if new.deleted_at is null and new.status <> 'CANCELLED' then
      perform app_private.copy_quotation_accessories(new);
    end if;
    return null;
  end if;
  select * into job_row from public.accessory_fitment_jobs where booking_id = new.id for update;
  if not found then
    return null;
  end if;
  if new.status = 'CANCELLED' and old.status is distinct from 'CANCELLED' and job_row.stage not in ('DONE', 'CANCELLED') then
    update public.accessory_fitment_jobs
    set stage = 'CANCELLED', cancelled_at = now(), close_reason = 'Booking cancelled',
        version = version + 1, updated_at = now()
    where id = job_row.id;
    perform app_private.log_accessory_event(job_row.organization_id, job_row.id, null, null, 'job_cancelled',
      'Booking cancelled', '{}'::jsonb);
  elsif new.expected_delivery_date is distinct from old.expected_delivery_date
        and job_row.stage in ('OPEN', 'FITTING', 'QC') then
    update public.accessory_fitment_jobs
    set due_on = app_private.accessory_job_due_on(new), updated_at = now()
    where id = job_row.id;
  end if;
  return null;
end;
$$;
drop trigger if exists bookings_sync_accessory_job on public.bookings;
create trigger bookings_sync_accessory_job
after insert or update of status, expected_delivery_date on public.bookings
for each row execute function app_private.sync_booking_accessory_job();

-- ------------------------------------------------------------------ 3. old rows
update public.booking_accessories item_row
set mrp = coalesce(item_row.mrp, accessory_row.price),
    discount = greatest(coalesce(item_row.mrp, accessory_row.price) * item_row.quantity - item_row.unit_price * item_row.quantity, 0)
from public.accessories accessory_row
where accessory_row.id = item_row.accessory_id and item_row.mrp is null;

do $$
declare
  booking_row public.bookings%rowtype;
  new_job_id uuid;
  open_items integer;
begin
  for booking_row in
    select distinct on (b.id) b.* from public.bookings b
    join public.booking_accessories item_row on item_row.booking_id = b.id
    where not exists (select 1 from public.accessory_fitment_jobs job_row where job_row.booking_id = b.id)
    order by b.id
  loop
    perform app_private.ensure_accessories_defaults(booking_row.organization_id);
    select count(*) into open_items from public.booking_accessories
    where booking_id = booking_row.id and status in ('ORDERED', 'ALLOCATED');
    insert into public.accessory_fitment_jobs (organization_id, branch_id, job_number, booking_id, customer_id, due_on,
      stage, completed_at, cancelled_at, close_reason, created_at, last_activity_at)
    values (booking_row.organization_id, booking_row.branch_id,
      app_private.next_accessory_number(booking_row.organization_id, 'JOB'), booking_row.id, booking_row.customer_id,
      app_private.accessory_job_due_on(booking_row),
      case when booking_row.status = 'CANCELLED' then 'CANCELLED'
           when booking_row.status = 'DELIVERED' or open_items = 0 then 'DONE' else 'OPEN' end,
      case when booking_row.status <> 'CANCELLED' and (booking_row.status = 'DELIVERED' or open_items = 0) then booking_row.updated_at end,
      case when booking_row.status = 'CANCELLED' then booking_row.updated_at end,
      case when booking_row.status = 'CANCELLED' then 'Booking cancelled'
           when booking_row.status = 'DELIVERED' and open_items > 0 then 'Delivered before the Accessories desk' end,
      booking_row.created_at, booking_row.updated_at)
    returning id into new_job_id;
    update public.booking_accessories set job_id = new_job_id where booking_id = booking_row.id;
  end loop;
end;
$$;

-- ------------------------------------------------------------------ 4. Delivery gate
do $patch$
declare
  definition text := pg_get_functiondef('app_private.delivery_readiness(public.delivery_cases)'::regprocedure);
  start_text constant text := $o$'ok', accessories_open = 0,$o$;
  end_text constant text := $o$' fitted' end);$o$;
  start_at integer;
  end_at integer;
begin
  if position('accessory_delivery_gate' in definition) > 0 then
    return;
  end if;
  start_at := position(start_text in definition);
  if start_at = 0 or array_length(string_to_array(definition, start_text), 1) <> 2 then
    raise exception 'delivery_readiness accessories anchor not found once';
  end if;
  end_at := position(end_text in substr(definition, start_at)) + start_at - 1;
  if end_at < start_at then
    raise exception 'delivery_readiness accessories end not found';
  end if;
  definition := overlay(definition placing
    $n$'ok', (app_private.accessory_delivery_gate(case_row.booking_id)->>'ok')::boolean,
    'detail', app_private.accessory_delivery_gate(case_row.booking_id)->>'detail');$n$
    from start_at for end_at + char_length(end_text) - start_at);
  execute definition;
end;
$patch$;

-- ------------------------------------------------------------------ 5. what the customer owes
do $patch$
declare
  definition text := pg_get_functiondef('app_private.booking_payment_summary(public.bookings)'::regprocedure);
  old_text constant text := 'coalesce(target_booking.total_value, target_booking.booking_amount)::numeric(14, 2)';
  new_text constant text := '(coalesce(target_booking.total_value, target_booking.booking_amount) + app_private.booking_accessory_addons(target_booking.id))::numeric(14, 2)';
begin
  if position('booking_accessory_addons' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'booking_payment_summary anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ 6. photos on a fitting job
do $patch$
declare
  definition text := pg_get_functiondef('public.authorize_object_action(uuid, uuid, text, uuid, text)'::regprocedure);
  old_text constant text := $o$    else false
  end;$o$;
  new_text constant text := $n$    when 'accessory_job' then exists (
      select 1 from public.accessory_fitment_jobs resource_row
      where resource_row.id = target_resource_id
        and resource_row.organization_id = target_organization_id
        and (target_branch_id is null or resource_row.branch_id = target_branch_id)
        and app_private.has_permission(resource_row.organization_id, 'accessories.view')
        and app_private.can_access_branch(resource_row.organization_id, resource_row.branch_id)
        and (target_action = 'DOWNLOAD' or app_private.is_accessories_desk(resource_row.organization_id))
    )
    else false
  end;$n$;
begin
  if position('accessory_job' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'authorize_object_action anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
