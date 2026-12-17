-- Accessories desk, part 4 (owner plan 2026-12-17): the work.
--   update_accessory_job_work      take, release, assign (Manager), note
--   assign_accessory_jobs          many jobs to one person (Manager)
--   reserve_accessory_parts        reserve free stock for the job's items
--   add_accessory_job_item         the desk adds an item to a booking; above the limit the Manager approves
--   decide_accessory_item          the Manager approves or declines an added item
--   remove_accessory_job_item      cancel an item not fitted; a fitted item asks for a return
--   decide_accessory_return        the Manager approves a return; the stock comes back
--   start_accessory_fitting        fitter, before photos; the job must be ready
--   mark_accessories_fitted        items fitted, stock used; all fitted -> QC
--   record_accessory_qc            pass -> DONE (Sales and Delivery told); fail -> back to fitting
--   cancel_accessory_job           the Manager, with a reason
--   request_accessory_change       Sales asks the desk for something on a booking
--   save_accessory_order           draft or edit a supplier order
--   update_accessory_order_status  submit, place (Manager), cancel
--   receive_accessory_order        goods in; stock up; waiting jobs reserved first
--   save_accessory_supplier        suppliers (Manager)
--   create_accessory_counter_sale  a sale at the counter; above the limit the Manager approves
--   decide_accessory_counter_sale  the Manager approves or declines
--   cancel_accessory_counter_sale  the Manager; the stock comes back
--   search_accessory_customers     customers for a counter sale
--   save_accessory_item            catalogue item with cost, HSN and fits (Manager)
--   save_accessory_pack            pack per model (Manager)
--   save_accessories_settings      Manager

-- ------------------------------------------------------------------ shared
create or replace function app_private.lock_accessory_job(
  target_job_id uuid, expected_version bigint, organization uuid, require_owner boolean default true
)
returns public.accessory_fitment_jobs
language plpgsql
security definer
set search_path = ''
as $$
declare
  job_row public.accessory_fitment_jobs%rowtype;
begin
  select * into job_row from public.accessory_fitment_jobs
  where id = target_job_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, job_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_JOB_NOT_FOUND';
  end if;
  if expected_version is not null and job_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'ACCESSORY_JOB_VERSION_CONFLICT';
  end if;
  if require_owner and not app_private.is_accessories_lead(organization)
     and job_row.assigned_user_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'ACCESSORY_JOB_NOT_YOURS';
  end if;
  return job_row;
end;
$$;
revoke all on function app_private.lock_accessory_job(uuid, bigint, uuid, boolean) from public, anon, authenticated;

create or replace function app_private.require_accessory_job_open(job_row public.accessory_fitment_jobs)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if job_row.stage = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'ACCESSORY_JOB_CANCELLED';
  elsif job_row.stage = 'DONE' then
    raise exception using errcode = '23514', message = 'ACCESSORY_JOB_DONE';
  end if;
end;
$$;

create or replace function app_private.accessory_job_result(target_job_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', job_row.id, 'version', job_row.version, 'job_number', job_row.job_number,
    'stage', app_private.accessory_job_view_stage(job_row), 'assigned_user_id', job_row.assigned_user_id)
  from public.accessory_fitment_jobs job_row where job_row.id = target_job_id;
$$;
revoke all on function app_private.accessory_job_result(uuid) from public, anon, authenticated;

create or replace function app_private.accessory_audit(target_organization_id uuid, target_branch_id uuid,
  target_action text, target_resource_type text, target_resource_id uuid, target_metadata jsonb,
  target_request_id uuid default null)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id,
    request_id, metadata)
  values (target_organization_id, auth.uid(), target_action, target_resource_type, target_resource_id::text,
    target_branch_id, target_request_id, coalesce(target_metadata, '{}'::jsonb));
$$;
revoke all on function app_private.accessory_audit(uuid, uuid, text, text, uuid, jsonb, uuid) from public, anon, authenticated;

-- A step the customer's history shows, and a note to the booking's Sales Consultant.
create or replace function app_private.accessory_customer_step(job_row public.accessory_fitment_jobs,
  target_stage text, target_title text, target_body text, notify_sales boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  booking_row public.bookings%rowtype;
begin
  select * into booking_row from public.bookings where id = job_row.booking_id;
  if job_row.customer_id is not null then
    insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
    values (job_row.organization_id, job_row.customer_id, booking_row.lead_id, 'ACCESSORIES_' || target_stage,
      auth.uid(), jsonb_build_object('accessory_job_id', job_row.id, 'job_number', job_row.job_number,
        'booking_id', job_row.booking_id, 'title', target_title, 'detail', target_body));
  end if;
  if notify_sales and booking_row.assigned_user_id is not null then
    perform app_private.notify_accessories(job_row.organization_id, array[booking_row.assigned_user_id],
      lower(target_stage), target_title, target_body, 'accessory_job', job_row.id,
      lower(target_stage) || ':' || job_row.version);
  end if;
end;
$$;
revoke all on function app_private.accessory_customer_step(public.accessory_fitment_jobs, text, text, text, boolean) from public, anon, authenticated;

create or replace function app_private.require_accessory_file(job_row public.accessory_fitment_jobs, target_file_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if target_file_id is null or not exists (
    select 1 from public.object_files file_row
    where file_row.id = target_file_id and file_row.organization_id = job_row.organization_id
      and file_row.resource_type = 'accessory_job' and file_row.resource_id = job_row.id
      and file_row.deleted_at is null) then
    raise exception using errcode = '22023', message = 'ACCESSORY_FILE_INVALID';
  end if;
end;
$$;
revoke all on function app_private.require_accessory_file(public.accessory_fitment_jobs, uuid) from public, anon, authenticated;

create or replace function app_private.accessory_rupees(target_value numeric)
returns text
language sql
immutable
set search_path = ''
as $$
  select '₹' || to_char(coalesce(target_value, 0), 'FM99,99,99,990');
$$;

-- Reserve free stock for a job's ordered items, oldest first. Returns how many were reserved.
create or replace function app_private.reserve_job_items(target_job_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  item_row record;
  reserved integer := 0;
begin
  for item_row in
    select booking_item.id, booking_item.accessory_id, booking_item.quantity, booking_row.branch_id,
      booking_row.organization_id
    from public.booking_accessories booking_item
    join public.bookings booking_row on booking_row.id = booking_item.booking_id
    where booking_item.job_id = target_job_id and booking_item.status = 'ORDERED'
      and booking_item.approval_status in ('NOT_NEEDED', 'APPROVED')
    order by booking_item.created_at, booking_item.id
    for update of booking_item
  loop
    perform app_private.lock_accessory_branch_stock(item_row.organization_id, item_row.accessory_id, item_row.branch_id);
    if app_private.accessory_available(item_row.accessory_id, item_row.branch_id) >= item_row.quantity then
      update public.booking_accessories set status = 'ALLOCATED', version = version + 1, updated_at = now()
      where id = item_row.id;
      reserved := reserved + 1;
    end if;
  end loop;
  return reserved;
end;
$$;
revoke all on function app_private.reserve_job_items(uuid) from public, anon, authenticated;

-- ------------------------------------------------------------------ job: take, release, assign, note
create or replace function public.update_accessory_job_work(
  target_job_id uuid, expected_version bigint, target_action text,
  target_note text default null, target_assignee uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  lead boolean := app_private.is_accessories_lead(organization);
  job_row public.accessory_fitment_jobs%rowtype;
  note_value text := nullif(btrim(coalesce(target_note, '')), '');
  event_name text;
begin
  if coalesce(target_action, '') not in ('TAKE', 'RELEASE', 'ASSIGN', 'NOTE') or char_length(coalesce(note_value, '')) > 1000 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ACTION';
  end if;
  job_row := app_private.lock_accessory_job(target_job_id, expected_version, organization, target_action = 'NOTE');
  if target_action = 'TAKE' then
    perform app_private.require_accessory_job_open(job_row);
    if job_row.assigned_user_id is not null and job_row.assigned_user_id <> auth.uid() then
      raise exception using errcode = 'PT409', message = 'ACCESSORY_JOB_ALREADY_TAKEN';
    end if;
    update public.accessory_fitment_jobs set assigned_user_id = auth.uid(), claimed_at = now(),
      version = version + 1, updated_at = now() where id = job_row.id;
    event_name := 'taken';
  elsif target_action = 'RELEASE' then
    if job_row.assigned_user_id is distinct from auth.uid() and not lead then
      raise exception using errcode = '42501', message = 'ACCESSORY_JOB_NOT_YOURS';
    end if;
    perform app_private.require_accessory_job_open(job_row);
    update public.accessory_fitment_jobs set assigned_user_id = null, claimed_at = null,
      version = version + 1, updated_at = now() where id = job_row.id;
    event_name := 'released';
  elsif target_action = 'ASSIGN' then
    if not lead then
      raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
    end if;
    perform app_private.require_accessory_job_open(job_row);
    if target_assignee is null or not exists (
      select 1 from app_private.accessories_desk_users(organization, job_row.branch_id) person where person = target_assignee) then
      raise exception using errcode = '22023', message = 'ACCESSORY_ASSIGNEE_INVALID';
    end if;
    update public.accessory_fitment_jobs set assigned_user_id = target_assignee, claimed_at = now(),
      version = version + 1, updated_at = now() where id = job_row.id;
    note_value := coalesce(note_value || ' · ', '') || 'to ' || (select full_name from public.profiles where id = target_assignee);
    event_name := 'assigned';
    perform app_private.notify_accessories(organization, array[target_assignee], 'assigned',
      'Fitting job assigned to you', job_row.job_number || ' is now yours.', 'accessory_job', job_row.id,
      'assigned:' || (job_row.version + 1));
  else
    if note_value is null then
      raise exception using errcode = '22023', message = 'ACCESSORY_NOTE_REQUIRED';
    end if;
    update public.accessory_fitment_jobs set version = version + 1, updated_at = now() where id = job_row.id;
    event_name := 'note';
  end if;
  perform app_private.log_accessory_event(organization, job_row.id, null, null, event_name, note_value,
    jsonb_build_object('assignee', target_assignee));
  perform app_private.accessory_audit(organization, job_row.branch_id, 'accessory_job.' || event_name, 'accessory_job',
    job_row.id, jsonb_build_object('note', note_value, 'assignee', target_assignee));
  return app_private.accessory_job_result(job_row.id);
end;
$$;
revoke all on function public.update_accessory_job_work(uuid, bigint, text, text, uuid) from public, anon;
grant execute on function public.update_accessory_job_work(uuid, bigint, text, text, uuid) to authenticated;

create or replace function public.assign_accessory_jobs(target_job_ids uuid[], target_assignee uuid, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  target uuid;
  job_row public.accessory_fitment_jobs%rowtype;
  assigned integer := 0;
  skipped integer := 0;
begin
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  if target_job_ids is null or cardinality(target_job_ids) = 0 or cardinality(target_job_ids) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ACTION';
  end if;
  foreach target in array target_job_ids loop
    select * into job_row from public.accessory_fitment_jobs where id = target and organization_id = organization for update;
    if not found or not app_private.can_access_branch(organization, job_row.branch_id)
       or job_row.stage not in ('OPEN', 'FITTING', 'QC')
       or not exists (select 1 from app_private.accessories_desk_users(organization, job_row.branch_id) person
                      where person = target_assignee) then
      skipped := skipped + 1;
      continue;
    end if;
    perform public.update_accessory_job_work(job_row.id, job_row.version, 'ASSIGN', target_note, target_assignee);
    assigned := assigned + 1;
  end loop;
  return jsonb_build_object('assigned', assigned, 'skipped', skipped);
end;
$$;
revoke all on function public.assign_accessory_jobs(uuid[], uuid, text) from public, anon;
grant execute on function public.assign_accessory_jobs(uuid[], uuid, text) to authenticated;

-- ------------------------------------------------------------------ job: parts
create or replace function public.reserve_accessory_parts(target_job_id uuid, expected_version bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  job_row public.accessory_fitment_jobs%rowtype;
  reserved integer;
  short integer;
begin
  job_row := app_private.lock_accessory_job(target_job_id, expected_version, organization);
  if job_row.stage not in ('OPEN', 'FITTING') then
    raise exception using errcode = '23514', message = 'ACCESSORY_STEP_NOT_ALLOWED';
  end if;
  reserved := app_private.reserve_job_items(job_row.id);
  select count(*) into short from public.booking_accessories
  where job_id = job_row.id and status = 'ORDERED' and approval_status in ('NOT_NEEDED', 'APPROVED');
  update public.accessory_fitment_jobs set version = version + 1, updated_at = now() where id = job_row.id;
  perform app_private.log_accessory_event(organization, job_row.id, null, null, 'parts_reserved',
    case when short > 0 then short || ' item(s) not in stock: order needed' end,
    jsonb_build_object('reserved', reserved, 'short', short));
  return app_private.accessory_job_result(job_row.id) || jsonb_build_object('reserved', reserved, 'short', short);
end;
$$;
revoke all on function public.reserve_accessory_parts(uuid, bigint) from public, anon;
grant execute on function public.reserve_accessory_parts(uuid, bigint) to authenticated;

-- ------------------------------------------------------------------ job: add, decide, remove, return
create or replace function public.add_accessory_job_item(
  target_booking_id uuid, target_accessory_id uuid, target_quantity integer, target_unit_price numeric,
  target_note text default null, target_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  lead boolean := app_private.is_accessories_lead(organization);
  booking_row public.bookings%rowtype;
  accessory_row public.accessories%rowtype;
  job_row public.accessory_fitment_jobs%rowtype;
  limit_pct numeric;
  discount_pct numeric;
  approval text;
  item_id uuid;
  note_value text := nullif(btrim(coalesce(target_note, '')), '');
  existing uuid;
begin
  if target_request_id is not null then
    select resource_id::uuid into existing from public.audit_logs
    where organization_id = organization and request_id = target_request_id and actor_id = auth.uid()
      and action = 'accessory_job.item_added' limit 1;
    if existing is not null then
      return app_private.accessory_job_result(existing) || jsonb_build_object('replayed', true);
    end if;
  end if;
  if target_quantity is null or target_quantity not between 1 and 20 or target_unit_price is null
     or target_unit_price < 0 or char_length(coalesce(note_value, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ITEM';
  end if;
  select * into booking_row from public.bookings
  where id = target_booking_id and organization_id = organization and deleted_at is null for update;
  if not found or not app_private.can_access_branch(organization, booking_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'BOOKING_NOT_FOUND';
  end if;
  if booking_row.status in ('CANCELLED', 'DELIVERED') then
    raise exception using errcode = '23514', message = 'ACCESSORY_BOOKING_NOT_ACTIVE';
  end if;
  select * into accessory_row from public.accessories
  where id = target_accessory_id and organization_id = organization and active;
  if not found then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_NOT_FOUND';
  end if;
  if target_unit_price > accessory_row.price then
    raise exception using errcode = '22023', message = 'ACCESSORY_PRICE_ABOVE_MRP';
  end if;
  job_row := app_private.ensure_booking_accessory_job(booking_row.id);
  if not lead and job_row.assigned_user_id is not null and job_row.assigned_user_id <> auth.uid() then
    raise exception using errcode = '42501', message = 'ACCESSORY_JOB_NOT_YOURS';
  end if;
  select executive_discount_limit_pct into limit_pct from public.accessories_settings where organization_id = organization;
  discount_pct := case when accessory_row.price > 0 then (accessory_row.price - target_unit_price) * 100 / accessory_row.price else 0 end;
  approval := case when discount_pct > coalesce(limit_pct, 10) and not lead then 'PENDING' else 'NOT_NEEDED' end;
  insert into public.booking_accessories (organization_id, booking_id, accessory_id, quantity, unit_price, status,
    source, mrp, discount, job_id, approval_status, added_by, note)
  values (organization, booking_row.id, accessory_row.id, target_quantity, target_unit_price, 'ORDERED', 'DESK',
    accessory_row.price, (accessory_row.price - target_unit_price) * target_quantity, job_row.id, approval,
    auth.uid(), note_value)
  returning id into item_id;
  if job_row.stage = 'QC' then
    update public.accessory_fitment_jobs set stage = 'FITTING' where id = job_row.id;
  end if;
  update public.accessory_fitment_jobs set version = version + 1, updated_at = now() where id = job_row.id;
  perform app_private.log_accessory_event(organization, job_row.id, null, null, 'item_added',
    accessory_row.name || ' ×' || target_quantity || ' at ' || app_private.accessory_rupees(target_unit_price)
      || case when approval = 'PENDING' then ' · waiting for the Manager' else '' end,
    jsonb_build_object('item_id', item_id, 'discount_pct', round(discount_pct, 1), 'approval', approval));
  perform app_private.accessory_audit(organization, booking_row.branch_id, 'accessory_job.item_added', 'accessory_job',
    job_row.id, jsonb_build_object('booking_number', booking_row.booking_number, 'accessory', accessory_row.name,
      'quantity', target_quantity, 'unit_price', target_unit_price, 'mrp', accessory_row.price,
      'approval', approval), target_request_id);
  if approval = 'PENDING' then
    perform app_private.notify_accessories(organization,
      array(select app_private.accessories_desk_users(organization, booking_row.branch_id, true)),
      'approval', 'Discount to approve on ' || job_row.job_number,
      accessory_row.name || ' at ' || round(discount_pct) || '% off for ' || booking_row.booking_number || '.',
      'accessory_job', job_row.id, 'approval:' || item_id);
  end if;
  return app_private.accessory_job_result(job_row.id) || jsonb_build_object('item_id', item_id, 'approval', approval,
    'replayed', false);
end;
$$;
revoke all on function public.add_accessory_job_item(uuid, uuid, integer, numeric, text, uuid) from public, anon;
grant execute on function public.add_accessory_job_item(uuid, uuid, integer, numeric, text, uuid) to authenticated;

create or replace function public.decide_accessory_item(target_item_id uuid, expected_version integer,
  target_approve boolean, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  item_row public.booking_accessories%rowtype;
  job_row public.accessory_fitment_jobs%rowtype;
  note_value text := nullif(btrim(coalesce(target_note, '')), '');
  accessory_name text;
begin
  if target_approve is null then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ACTION';
  end if;
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  select * into item_row from public.booking_accessories where id = target_item_id and organization_id = organization for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'BOOKING_ACCESSORY_NOT_FOUND';
  end if;
  job_row := app_private.lock_accessory_job(item_row.job_id, null, organization, false);
  if item_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'BOOKING_ACCESSORY_VERSION_CONFLICT';
  end if;
  if item_row.approval_status <> 'PENDING' or item_row.status = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'ACCESSORY_NOT_WAITING_APPROVAL';
  end if;
  if not target_approve and note_value is null then
    raise exception using errcode = '22023', message = 'ACCESSORY_REASON_REQUIRED';
  end if;
  update public.booking_accessories
  set approval_status = case when target_approve then 'APPROVED' else 'DECLINED' end,
      status = case when target_approve then status else 'CANCELLED' end,
      cancelled_at = case when target_approve then null else now() end,
      approved_by = auth.uid(), approved_at = now(), version = version + 1, updated_at = now()
  where id = item_row.id;
  update public.accessory_fitment_jobs set version = version + 1, updated_at = now() where id = job_row.id;
  select name into accessory_name from public.accessories where id = item_row.accessory_id;
  perform app_private.log_accessory_event(organization, job_row.id, null, null,
    case when target_approve then 'item_approved' else 'item_declined' end,
    accessory_name || coalesce(': ' || note_value, ''), jsonb_build_object('item_id', item_row.id));
  perform app_private.accessory_audit(organization, job_row.branch_id,
    case when target_approve then 'accessory_job.item_approved' else 'accessory_job.item_declined' end,
    'accessory_job', job_row.id, jsonb_build_object('item_id', item_row.id, 'note', note_value));
  perform app_private.notify_accessories(organization, array[item_row.added_by, job_row.assigned_user_id],
    'item_decided', accessory_name || case when target_approve then ' approved' else ' declined' end,
    job_row.job_number || coalesce(': ' || note_value, '.'), 'accessory_job', job_row.id, 'decided:' || item_row.id);
  return app_private.accessory_job_result(job_row.id);
end;
$$;
revoke all on function public.decide_accessory_item(uuid, integer, boolean, text) from public, anon;
grant execute on function public.decide_accessory_item(uuid, integer, boolean, text) to authenticated;

-- Not fitted yet: cancelled (a reservation is released). Items the customer took on the quotation
-- are the Manager's to drop. Fitted: asks the Manager for a return.
create or replace function public.remove_accessory_job_item(target_item_id uuid, expected_version integer, target_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  lead boolean := app_private.is_accessories_lead(organization);
  item_row public.booking_accessories%rowtype;
  job_row public.accessory_fitment_jobs%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  accessory_name text;
begin
  select * into item_row from public.booking_accessories where id = target_item_id and organization_id = organization for update;
  if not found or item_row.job_id is null then
    raise exception using errcode = 'P0002', message = 'BOOKING_ACCESSORY_NOT_FOUND';
  end if;
  job_row := app_private.lock_accessory_job(item_row.job_id, null, organization);
  if item_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'BOOKING_ACCESSORY_VERSION_CONFLICT';
  end if;
  if reason is null or char_length(reason) < 5 or char_length(reason) > 500 then
    raise exception using errcode = '22023', message = 'ACCESSORY_REASON_REQUIRED';
  end if;
  select name into accessory_name from public.accessories where id = item_row.accessory_id;
  if item_row.status = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'ACCESSORY_ALREADY_CANCELLED';
  elsif item_row.status = 'FITTED' then
    if item_row.return_requested_at is not null then
      raise exception using errcode = '23514', message = 'ACCESSORY_RETURN_ALREADY_ASKED';
    end if;
    update public.booking_accessories set return_requested_at = now(), return_requested_by = auth.uid(),
      return_reason = reason, version = version + 1, updated_at = now()
    where id = item_row.id;
    perform app_private.log_accessory_event(organization, job_row.id, null, null, 'return_requested',
      accessory_name || ': ' || reason, jsonb_build_object('item_id', item_row.id));
    perform app_private.notify_accessories(organization,
      array(select app_private.accessories_desk_users(organization, job_row.branch_id, true)),
      'return', 'Return to approve on ' || job_row.job_number, accessory_name || ': ' || reason,
      'accessory_job', job_row.id, 'return:' || item_row.id);
  else
    if item_row.source = 'QUOTATION' and not lead then
      raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
    end if;
    update public.booking_accessories set status = 'CANCELLED', cancelled_at = now(), note = coalesce(note, reason),
      version = version + 1, updated_at = now()
    where id = item_row.id;
    perform app_private.log_accessory_event(organization, job_row.id, null, null, 'item_removed',
      accessory_name || ': ' || reason, jsonb_build_object('item_id', item_row.id));
  end if;
  update public.accessory_fitment_jobs set version = version + 1, updated_at = now() where id = job_row.id;
  perform app_private.accessory_audit(organization, job_row.branch_id,
    case when item_row.status = 'FITTED' then 'accessory_job.return_requested' else 'accessory_job.item_removed' end,
    'accessory_job', job_row.id, jsonb_build_object('item_id', item_row.id, 'reason', reason));
  return app_private.accessory_job_result(job_row.id);
end;
$$;
revoke all on function public.remove_accessory_job_item(uuid, integer, text) from public, anon;
grant execute on function public.remove_accessory_job_item(uuid, integer, text) to authenticated;

create or replace function public.decide_accessory_return(target_item_id uuid, expected_version integer,
  target_approve boolean, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  item_row public.booking_accessories%rowtype;
  job_row public.accessory_fitment_jobs%rowtype;
  booking_row public.bookings%rowtype;
  note_value text := nullif(btrim(coalesce(target_note, '')), '');
  accessory_name text;
begin
  if target_approve is null then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ACTION';
  end if;
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  select * into item_row from public.booking_accessories where id = target_item_id and organization_id = organization for update;
  if not found or item_row.job_id is null then
    raise exception using errcode = 'P0002', message = 'BOOKING_ACCESSORY_NOT_FOUND';
  end if;
  job_row := app_private.lock_accessory_job(item_row.job_id, null, organization, false);
  if item_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'BOOKING_ACCESSORY_VERSION_CONFLICT';
  end if;
  if item_row.status <> 'FITTED' or item_row.return_requested_at is null then
    raise exception using errcode = '23514', message = 'ACCESSORY_NO_RETURN_ASKED';
  end if;
  select * into booking_row from public.bookings where id = item_row.booking_id;
  select name into accessory_name from public.accessories where id = item_row.accessory_id;
  if target_approve then
    perform app_private.move_accessory_stock(organization, item_row.accessory_id, booking_row.branch_id, 'RETURNED',
      item_row.quantity, booking_row.booking_number || ': ' || item_row.return_reason, item_row.id);
    update public.booking_accessories set status = 'CANCELLED', cancelled_at = now(), returned_at = now(),
      returned_by = auth.uid(), version = version + 1, updated_at = now()
    where id = item_row.id;
  else
    if note_value is null then
      raise exception using errcode = '22023', message = 'ACCESSORY_REASON_REQUIRED';
    end if;
    update public.booking_accessories set return_requested_at = null, return_requested_by = null, return_reason = null,
      version = version + 1, updated_at = now()
    where id = item_row.id;
  end if;
  update public.accessory_fitment_jobs set version = version + 1, updated_at = now() where id = job_row.id;
  perform app_private.log_accessory_event(organization, job_row.id, null, null,
    case when target_approve then 'returned' else 'return_declined' end,
    accessory_name || coalesce(': ' || note_value, ''), jsonb_build_object('item_id', item_row.id));
  perform app_private.accessory_audit(organization, job_row.branch_id,
    case when target_approve then 'accessory_job.returned' else 'accessory_job.return_declined' end,
    'accessory_job', job_row.id, jsonb_build_object('item_id', item_row.id, 'note', note_value, 'quantity', item_row.quantity));
  perform app_private.notify_accessories(organization, array[item_row.return_requested_by], 'return_decided',
    'Return ' || case when target_approve then 'approved' else 'declined' end || ': ' || accessory_name,
    job_row.job_number || coalesce(': ' || note_value, '.'), 'accessory_job', job_row.id, 'return_decided:' || item_row.id);
  return app_private.accessory_job_result(job_row.id);
end;
$$;
revoke all on function public.decide_accessory_return(uuid, integer, boolean, text) from public, anon;
grant execute on function public.decide_accessory_return(uuid, integer, boolean, text) to authenticated;

-- ------------------------------------------------------------------ job: fit, QC, cancel
create or replace function public.start_accessory_fitting(target_job_id uuid, expected_version bigint,
  target_fitter_name text, target_photo_ids uuid[] default '{}')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  job_row public.accessory_fitment_jobs%rowtype;
  fitter text := nullif(btrim(coalesce(target_fitter_name, '')), '');
  photo uuid;
  blockers text[];
begin
  job_row := app_private.lock_accessory_job(target_job_id, expected_version, organization);
  if job_row.stage <> 'OPEN' then
    raise exception using errcode = '23514', message = 'ACCESSORY_STEP_NOT_ALLOWED';
  end if;
  if fitter is null or char_length(fitter) not between 2 and 80 or cardinality(coalesce(target_photo_ids, '{}')) > 12 then
    raise exception using errcode = '22023', message = 'ACCESSORY_FITTER_REQUIRED';
  end if;
  blockers := app_private.accessory_job_blockers(job_row);
  if 'APPROVAL' = any(blockers) then
    raise exception using errcode = '23514', message = 'ACCESSORY_WAITING_APPROVAL';
  elsif 'CAR' = any(blockers) then
    raise exception using errcode = '23514', message = 'ACCESSORY_WAITING_CAR';
  elsif 'PARTS' = any(blockers) then
    raise exception using errcode = '23514', message = 'ACCESSORY_WAITING_PARTS';
  end if;
  if job_row.booking_id is not null and not exists (
      select 1 from public.booking_accessories where job_id = job_row.id and status in ('ALLOCATED', 'FITTED')) then
    raise exception using errcode = '23514', message = 'ACCESSORY_NOTHING_TO_FIT';
  end if;
  foreach photo in array coalesce(target_photo_ids, '{}') loop
    perform app_private.require_accessory_file(job_row, photo);
  end loop;
  if job_row.assigned_user_id is null then
    job_row.assigned_user_id := auth.uid();
  end if;
  update public.accessory_fitment_jobs
  set stage = 'FITTING', fitter_name = fitter, started_at = coalesce(started_at, now()),
      assigned_user_id = job_row.assigned_user_id, claimed_at = coalesce(claimed_at, now()),
      before_photo_ids = (select array(select distinct unnest(before_photo_ids || coalesce(target_photo_ids, '{}')))),
      version = version + 1, updated_at = now()
  where id = job_row.id;
  perform app_private.log_accessory_event(organization, job_row.id, null, null, 'fitting_started', 'Fitter: ' || fitter,
    jsonb_build_object('photos', cardinality(coalesce(target_photo_ids, '{}'))));
  perform app_private.accessory_audit(organization, job_row.branch_id, 'accessory_job.fitting_started', 'accessory_job',
    job_row.id, jsonb_build_object('fitter', fitter));
  return app_private.accessory_job_result(job_row.id);
end;
$$;
revoke all on function public.start_accessory_fitting(uuid, bigint, text, uuid[]) from public, anon;
grant execute on function public.start_accessory_fitting(uuid, bigint, text, uuid[]) to authenticated;

-- Marks reserved items fitted (all of them when target_item_ids is null). Stock is used here.
create or replace function public.mark_accessories_fitted(target_job_id uuid, expected_version bigint,
  target_item_ids uuid[] default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  job_row public.accessory_fitment_jobs%rowtype;
  booking_row public.bookings%rowtype;
  item_row public.booking_accessories%rowtype;
  fitted integer := 0;
  remaining integer;
begin
  job_row := app_private.lock_accessory_job(target_job_id, expected_version, organization);
  if job_row.stage <> 'FITTING' then
    raise exception using errcode = '23514', message = 'ACCESSORY_STEP_NOT_ALLOWED';
  end if;
  if job_row.booking_id is not null then
    select * into booking_row from public.bookings where id = job_row.booking_id;
    for item_row in
      select * from public.booking_accessories
      where job_id = job_row.id and status = 'ALLOCATED'
        and (target_item_ids is null or id = any(target_item_ids))
      order by created_at, id for update
    loop
      perform app_private.move_accessory_stock(organization, item_row.accessory_id, booking_row.branch_id, 'FITTED',
        -item_row.quantity, booking_row.booking_number || ' · ' || job_row.job_number, item_row.id);
      update public.booking_accessories set status = 'FITTED', fitted_by = auth.uid(), fitted_at = now(),
        version = version + 1, updated_at = now()
      where id = item_row.id;
      fitted := fitted + 1;
    end loop;
    select count(*) into remaining from public.booking_accessories
    where job_id = job_row.id and status in ('ORDERED', 'ALLOCATED');
    -- Nothing new fitted is fine only for rework after a failed check: every item already on.
    if fitted = 0 and (remaining > 0 or not exists (
        select 1 from public.booking_accessories where job_id = job_row.id and status = 'FITTED')) then
      raise exception using errcode = '23514', message = 'ACCESSORY_NOTHING_TO_FIT';
    end if;
  else
    remaining := 0;
  end if;
  update public.accessory_fitment_jobs
  set stage = case when remaining = 0 then 'QC' else stage end,
      fitted_at = case when remaining = 0 then now() else fitted_at end,
      version = version + 1, updated_at = now()
  where id = job_row.id;
  perform app_private.log_accessory_event(organization, job_row.id, null, null,
    case when remaining = 0 then 'fitted' else 'items_fitted' end,
    case when remaining = 0 then 'All items fitted; quality check next' else fitted || ' item(s) fitted, ' || remaining || ' to go' end,
    jsonb_build_object('fitted', fitted, 'remaining', remaining));
  perform app_private.accessory_audit(organization, job_row.branch_id, 'accessory_job.fitted', 'accessory_job',
    job_row.id, jsonb_build_object('fitted', fitted, 'remaining', remaining));
  return app_private.accessory_job_result(job_row.id) || jsonb_build_object('fitted', fitted, 'remaining', remaining);
end;
$$;
revoke all on function public.mark_accessories_fitted(uuid, bigint, uuid[]) from public, anon;
grant execute on function public.mark_accessories_fitted(uuid, bigint, uuid[]) to authenticated;

-- target_results: {"<check>": true|false}. Every check true passes; a fail needs a note.
create or replace function public.record_accessory_qc(target_job_id uuid, expected_version bigint,
  target_results jsonb, target_note text default null, target_photo_ids uuid[] default '{}')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  job_row public.accessory_fitment_jobs%rowtype;
  settings_row public.accessories_settings%rowtype;
  note_value text := nullif(btrim(coalesce(target_note, '')), '');
  passed boolean;
  photo uuid;
  check_name text;
  delivery_people uuid[];
begin
  job_row := app_private.lock_accessory_job(target_job_id, expected_version, organization);
  if job_row.stage <> 'QC' then
    raise exception using errcode = '23514', message = 'ACCESSORY_STEP_NOT_ALLOWED';
  end if;
  select * into settings_row from public.accessories_settings where organization_id = organization;
  if coalesce(jsonb_typeof(target_results), '') <> 'object' or char_length(coalesce(note_value, '')) > 1000
     or cardinality(coalesce(target_photo_ids, '{}')) > 12 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_QC';
  end if;
  foreach check_name in array settings_row.qc_items loop
    if coalesce(jsonb_typeof(target_results->check_name), '') <> 'boolean' then
      raise exception using errcode = '22023', message = 'ACCESSORY_QC_INCOMPLETE';
    end if;
  end loop;
  passed := not exists (select 1 from unnest(settings_row.qc_items) item where (target_results->>item)::boolean is false);
  if not passed and note_value is null then
    raise exception using errcode = '22023', message = 'ACCESSORY_QC_NOTE_REQUIRED';
  end if;
  foreach photo in array coalesce(target_photo_ids, '{}') loop
    perform app_private.require_accessory_file(job_row, photo);
  end loop;
  update public.accessory_fitment_jobs
  set stage = case when passed then 'DONE' else 'FITTING' end,
      qc_results = target_results, qc_note = note_value, qc_by = auth.uid(),
      qc_passed_at = case when passed then now() else null end,
      qc_fail_count = qc_fail_count + case when passed then 0 else 1 end,
      completed_at = case when passed then now() else null end,
      after_photo_ids = (select array(select distinct unnest(after_photo_ids || coalesce(target_photo_ids, '{}')))),
      version = version + 1, updated_at = now()
  where id = job_row.id returning * into job_row;
  perform app_private.log_accessory_event(organization, job_row.id, null, null,
    case when passed then 'qc_passed' else 'qc_failed' end, note_value, jsonb_build_object('results', target_results));
  perform app_private.accessory_audit(organization, job_row.branch_id,
    case when passed then 'accessory_job.qc_passed' else 'accessory_job.qc_failed' end,
    'accessory_job', job_row.id, jsonb_build_object('note', note_value));
  if passed then
    perform app_private.accessory_customer_step(job_row, 'FITTED', 'Accessories fitted',
      job_row.job_number || ': ' || ((app_private.accessory_job_item_counts(job_row.id))->>'fitted') || ' item(s) fitted and checked.',
      true);
    select array_agg(distinct person) into delivery_people
    from (select delivery_row.assigned_user_id as person from public.delivery_cases delivery_row
          where delivery_row.booking_id = job_row.booking_id and delivery_row.deleted_at is null) people;
    if delivery_people is not null then
      perform app_private.notify_accessories(organization, delivery_people, 'fitted', 'Accessories fitted',
        job_row.job_number || ' is done; the car is ready from the accessories side.', 'accessory_job', job_row.id,
        'fitted:' || job_row.version);
    end if;
  end if;
  return app_private.accessory_job_result(job_row.id) || jsonb_build_object('passed', passed);
end;
$$;
revoke all on function public.record_accessory_qc(uuid, bigint, jsonb, text, uuid[]) from public, anon;
grant execute on function public.record_accessory_qc(uuid, bigint, jsonb, text, uuid[]) to authenticated;

create or replace function public.cancel_accessory_job(target_job_id uuid, expected_version bigint, target_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  job_row public.accessory_fitment_jobs%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
begin
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  job_row := app_private.lock_accessory_job(target_job_id, expected_version, organization, false);
  perform app_private.require_accessory_job_open(job_row);
  if reason is null or char_length(reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'ACCESSORY_REASON_REQUIRED';
  end if;
  update public.booking_accessories set status = 'CANCELLED', cancelled_at = now(), version = version + 1, updated_at = now()
  where job_id = job_row.id and status in ('ORDERED', 'ALLOCATED');
  update public.accessory_fitment_jobs set stage = 'CANCELLED', cancelled_at = now(), close_reason = reason,
    version = version + 1, updated_at = now()
  where id = job_row.id returning * into job_row;
  perform app_private.log_accessory_event(organization, job_row.id, null, null, 'job_cancelled', reason, '{}'::jsonb);
  perform app_private.accessory_audit(organization, job_row.branch_id, 'accessory_job.cancelled', 'accessory_job',
    job_row.id, jsonb_build_object('reason', reason));
  perform app_private.accessory_customer_step(job_row, 'CANCELLED', 'Accessories cancelled',
    job_row.job_number || ': ' || reason, true);
  return app_private.accessory_job_result(job_row.id);
end;
$$;
revoke all on function public.cancel_accessory_job(uuid, bigint, text) from public, anon;
grant execute on function public.cancel_accessory_job(uuid, bigint, text) to authenticated;

-- Sales asks the desk for something on a booking ("customer wants a dash cam too").
create or replace function public.request_accessory_change(target_booking_id uuid, target_note text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.view', false);
  booking_row public.bookings%rowtype;
  job_row public.accessory_fitment_jobs%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
begin
  if note is null or char_length(note) not between 3 and 1000 then
    raise exception using errcode = '22023', message = 'ACCESSORY_NOTE_REQUIRED';
  end if;
  select * into booking_row from public.bookings
  where id = target_booking_id and organization_id = organization and deleted_at is null;
  if not found or not app_private.can_access_record(booking_row.organization_id, booking_row.branch_id,
       booking_row.team_id, booking_row.assigned_user_id) then
    raise exception using errcode = 'P0002', message = 'BOOKING_NOT_FOUND';
  end if;
  if booking_row.status in ('CANCELLED', 'DELIVERED') then
    raise exception using errcode = '23514', message = 'ACCESSORY_BOOKING_NOT_ACTIVE';
  end if;
  job_row := app_private.ensure_booking_accessory_job(booking_row.id);
  update public.accessory_fitment_jobs set sales_note = note, version = version + 1, updated_at = now()
  where id = job_row.id returning * into job_row;
  perform app_private.log_accessory_event(organization, job_row.id, null, null, 'sales_request', note, '{}'::jsonb);
  perform app_private.notify_accessories(organization,
    coalesce(case when job_row.assigned_user_id is not null then array[job_row.assigned_user_id] end,
             array(select app_private.accessories_desk_users(organization, job_row.branch_id))),
    'sales_request', 'Sales asks on ' || job_row.job_number, booking_row.booking_number || ': ' || note,
    'accessory_job', job_row.id, 'sales_request:' || job_row.version);
  return app_private.accessory_job_result(job_row.id);
end;
$$;
revoke all on function public.request_accessory_change(uuid, text) from public, anon;
grant execute on function public.request_accessory_change(uuid, text) to authenticated;

-- ------------------------------------------------------------------ supplier orders
-- target_lines: [{accessory_id, quantity, unit_cost}]
create or replace function public.save_accessory_order(
  target_order_id uuid, expected_version bigint, target_branch_id uuid, target_supplier_id uuid,
  target_expected_on date, target_note text, target_lines jsonb, target_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  lead boolean := app_private.is_accessories_lead(organization);
  order_row public.accessory_purchase_orders%rowtype;
  line jsonb;
  total numeric := 0;
  note_value text := nullif(btrim(coalesce(target_note, '')), '');
  existing uuid;
begin
  if target_order_id is null and target_request_id is not null then
    select resource_id::uuid into existing from public.audit_logs
    where organization_id = organization and request_id = target_request_id and actor_id = auth.uid()
      and action = 'accessory_order.created' limit 1;
    if existing is not null then
      return (select jsonb_build_object('id', id, 'version', version, 'po_number', po_number, 'status', status, 'replayed', true)
              from public.accessory_purchase_orders where id = existing);
    end if;
  end if;
  if coalesce(jsonb_typeof(target_lines), '') <> 'array' or jsonb_array_length(target_lines) not between 1 and 60
     or char_length(coalesce(note_value, '')) > 1000
     or (target_expected_on is not null and target_expected_on < (now() at time zone 'Asia/Kolkata')::date - 1) then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ORDER';
  end if;
  if not exists (select 1 from public.accessory_suppliers where id = target_supplier_id and organization_id = organization
                 and active and deleted_at is null) then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_SUPPLIER_NOT_FOUND';
  end if;
  for line in select value from jsonb_array_elements(target_lines) loop
    if coalesce(jsonb_typeof(line), '') <> 'object' or coalesce(line->>'quantity', '') !~ '^[0-9]{1,5}$'
       or coalesce(line->>'unit_cost', '') !~ '^[0-9]{1,8}([.][0-9]{1,2})?$'
       or (line->>'quantity')::int < 1
       or coalesce(line->>'accessory_id', '') !~ '^[0-9a-fA-F-]{36}$'
       or not exists (select 1 from public.accessories where id = (line->>'accessory_id')::uuid and organization_id = organization) then
      raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ORDER';
    end if;
    total := total + (line->>'quantity')::int * (line->>'unit_cost')::numeric;
  end loop;
  if (select count(distinct value->>'accessory_id') from jsonb_array_elements(target_lines)) <> jsonb_array_length(target_lines) then
    raise exception using errcode = '22023', message = 'ACCESSORY_ORDER_DUPLICATE_ITEM';
  end if;

  if target_order_id is null then
    if target_branch_id is null or not app_private.can_access_branch(organization, target_branch_id) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    insert into public.accessory_purchase_orders (organization_id, branch_id, supplier_id, po_number, expected_on, note,
      total_amount, created_by)
    values (organization, target_branch_id, target_supplier_id, app_private.next_accessory_number(organization, 'ORDER'),
      target_expected_on, note_value, total, auth.uid())
    returning * into order_row;
  else
    select * into order_row from public.accessory_purchase_orders
    where id = target_order_id and organization_id = organization for update;
    if not found or not app_private.can_access_branch(organization, order_row.branch_id) then
      raise exception using errcode = 'P0002', message = 'ACCESSORY_ORDER_NOT_FOUND';
    end if;
    if order_row.version <> expected_version then
      raise exception using errcode = 'PT409', message = 'ACCESSORY_ORDER_VERSION_CONFLICT';
    end if;
    if not (order_row.status = 'DRAFT' or (lead and order_row.status = 'SUBMITTED')) then
      raise exception using errcode = '23514', message = 'ACCESSORY_ORDER_NOT_EDITABLE';
    end if;
    if not lead and order_row.created_by is distinct from auth.uid() then
      raise exception using errcode = '42501', message = 'ACCESSORY_ORDER_NOT_YOURS';
    end if;
    delete from public.accessory_purchase_order_lines where purchase_order_id = order_row.id;
    update public.accessory_purchase_orders set supplier_id = target_supplier_id, expected_on = target_expected_on,
      note = note_value, total_amount = total, version = version + 1, updated_at = now()
    where id = order_row.id returning * into order_row;
  end if;
  insert into public.accessory_purchase_order_lines (organization_id, purchase_order_id, accessory_id, quantity, unit_cost)
  select organization, order_row.id, (value->>'accessory_id')::uuid, (value->>'quantity')::int, (value->>'unit_cost')::numeric
  from jsonb_array_elements(target_lines);
  perform app_private.log_accessory_event(organization, null, order_row.id, null,
    case when target_order_id is null then 'order_created' else 'order_edited' end,
    jsonb_array_length(target_lines) || ' item(s), ' || app_private.accessory_rupees(total), '{}'::jsonb);
  perform app_private.accessory_audit(organization, order_row.branch_id,
    case when target_order_id is null then 'accessory_order.created' else 'accessory_order.edited' end,
    'accessory_order', order_row.id, jsonb_build_object('po_number', order_row.po_number, 'total', total),
    case when target_order_id is null then target_request_id end);
  return jsonb_build_object('id', order_row.id, 'version', order_row.version, 'po_number', order_row.po_number,
    'status', order_row.status, 'replayed', false);
end;
$$;
revoke all on function public.save_accessory_order(uuid, bigint, uuid, uuid, date, text, jsonb, uuid) from public, anon;
grant execute on function public.save_accessory_order(uuid, bigint, uuid, uuid, date, text, jsonb, uuid) to authenticated;

-- SUBMIT (desk, draft) · PLACE (Manager, draft or submitted) · CANCEL (before goods arrive; a
-- placed order is the Manager's, with a reason)
create or replace function public.update_accessory_order_status(target_order_id uuid, expected_version bigint,
  target_action text, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  lead boolean := app_private.is_accessories_lead(organization);
  order_row public.accessory_purchase_orders%rowtype;
  note_value text := nullif(btrim(coalesce(target_note, '')), '');
  lead_days integer;
begin
  if coalesce(target_action, '') not in ('SUBMIT', 'PLACE', 'CANCEL') or char_length(coalesce(note_value, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ACTION';
  end if;
  select * into order_row from public.accessory_purchase_orders
  where id = target_order_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, order_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_ORDER_NOT_FOUND';
  end if;
  if order_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'ACCESSORY_ORDER_VERSION_CONFLICT';
  end if;
  if target_action = 'SUBMIT' then
    if order_row.status <> 'DRAFT' then
      raise exception using errcode = '23514', message = 'ACCESSORY_ORDER_STEP_NOT_ALLOWED';
    end if;
    update public.accessory_purchase_orders set status = 'SUBMITTED', submitted_at = now(), submitted_by = auth.uid(),
      version = version + 1, updated_at = now() where id = order_row.id returning * into order_row;
    perform app_private.notify_accessories(organization,
      array(select app_private.accessories_desk_users(organization, order_row.branch_id, true)),
      'order_submitted', 'Supplier order to approve', order_row.po_number || ': ' || app_private.accessory_rupees(order_row.total_amount),
      'accessory_order', order_row.id, 'submitted');
  elsif target_action = 'PLACE' then
    if not lead then
      raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
    end if;
    if order_row.status not in ('DRAFT', 'SUBMITTED') then
      raise exception using errcode = '23514', message = 'ACCESSORY_ORDER_STEP_NOT_ALLOWED';
    end if;
    select supplier_row.lead_days into lead_days from public.accessory_suppliers supplier_row where supplier_row.id = order_row.supplier_id;
    update public.accessory_purchase_orders set status = 'PLACED', placed_at = now(), placed_by = auth.uid(),
      submitted_at = coalesce(submitted_at, now()), submitted_by = coalesce(submitted_by, auth.uid()),
      expected_on = coalesce(expected_on, (now() at time zone 'Asia/Kolkata')::date + coalesce(lead_days, 7)),
      version = version + 1, updated_at = now() where id = order_row.id returning * into order_row;
    perform app_private.notify_accessories(organization, array[order_row.created_by], 'order_placed',
      'Supplier order placed', order_row.po_number || ' is placed; due ' || to_char(order_row.expected_on, 'DD Mon') || '.',
      'accessory_order', order_row.id, 'placed');
  else
    if order_row.status in ('RECEIVED', 'CANCELLED') then
      raise exception using errcode = '23514', message = 'ACCESSORY_ORDER_STEP_NOT_ALLOWED';
    end if;
    if order_row.status = 'PARTLY_RECEIVED' and not lead then
      raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
    end if;
    if order_row.status = 'PLACED' and not lead then
      raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
    end if;
    if not lead and order_row.created_by is distinct from auth.uid() then
      raise exception using errcode = '42501', message = 'ACCESSORY_ORDER_NOT_YOURS';
    end if;
    if note_value is null or char_length(note_value) < 5 then
      raise exception using errcode = '22023', message = 'ACCESSORY_REASON_REQUIRED';
    end if;
    update public.accessory_purchase_orders set status = 'CANCELLED', cancelled_at = now(), cancelled_by = auth.uid(),
      cancel_reason = note_value, version = version + 1, updated_at = now() where id = order_row.id returning * into order_row;
  end if;
  perform app_private.log_accessory_event(organization, null, order_row.id, null,
    'order_' || lower(target_action) || case when target_action = 'CANCEL' then 'led' when target_action = 'SUBMIT' then 'ted' else 'd' end,
    note_value, '{}'::jsonb);
  perform app_private.accessory_audit(organization, order_row.branch_id, 'accessory_order.' || lower(target_action),
    'accessory_order', order_row.id, jsonb_build_object('po_number', order_row.po_number, 'note', note_value));
  return jsonb_build_object('id', order_row.id, 'version', order_row.version, 'status', order_row.status);
end;
$$;
revoke all on function public.update_accessory_order_status(uuid, bigint, text, text) from public, anon;
grant execute on function public.update_accessory_order_status(uuid, bigint, text, text) to authenticated;

-- target_lines: [{line_id, quantity}] received now. Waiting jobs in the branch get the parts first.
create or replace function public.receive_accessory_order(target_order_id uuid, expected_version bigint,
  target_lines jsonb, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  order_row public.accessory_purchase_orders%rowtype;
  line jsonb;
  line_row public.accessory_purchase_order_lines%rowtype;
  received_units integer := 0;
  qty integer;
  waiting_job record;
  reserved_jobs integer := 0;
  reserved integer;
  note_value text := nullif(btrim(coalesce(target_note, '')), '');
  received_items uuid[] := '{}';
begin
  select * into order_row from public.accessory_purchase_orders
  where id = target_order_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, order_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_ORDER_NOT_FOUND';
  end if;
  if order_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'ACCESSORY_ORDER_VERSION_CONFLICT';
  end if;
  if order_row.status not in ('PLACED', 'PARTLY_RECEIVED') then
    raise exception using errcode = '23514', message = 'ACCESSORY_ORDER_NOT_PLACED';
  end if;
  if coalesce(jsonb_typeof(target_lines), '') <> 'array' or jsonb_array_length(target_lines) not between 1 and 60
     or char_length(coalesce(note_value, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_RECEIPT';
  end if;
  for line in select value from jsonb_array_elements(target_lines) loop
    if coalesce(line->>'quantity', '') !~ '^[0-9]{1,5}$' or coalesce(line->>'line_id', '') !~ '^[0-9a-fA-F-]{36}$' then
      raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_RECEIPT';
    end if;
    qty := (line->>'quantity')::int;
    continue when qty = 0;
    select * into line_row from public.accessory_purchase_order_lines
    where id = (line->>'line_id')::uuid and purchase_order_id = order_row.id for update;
    if not found or line_row.received_quantity + qty > line_row.quantity then
      raise exception using errcode = '22023', message = 'ACCESSORY_RECEIPT_TOO_MANY';
    end if;
    perform app_private.move_accessory_stock(organization, line_row.accessory_id, order_row.branch_id, 'RECEIVED',
      qty, order_row.po_number, null, null, line_row.id);
    update public.accessory_purchase_order_lines set received_quantity = received_quantity + qty where id = line_row.id;
    received_units := received_units + qty;
    received_items := received_items || line_row.accessory_id;
  end loop;
  if received_units = 0 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_RECEIPT';
  end if;
  update public.accessory_purchase_orders
  set status = case when exists (select 1 from public.accessory_purchase_order_lines
                                 where purchase_order_id = order_row.id and received_quantity < quantity)
                    then 'PARTLY_RECEIVED' else 'RECEIVED' end,
      received_at = now(), version = version + 1, updated_at = now()
  where id = order_row.id returning * into order_row;
  -- Waiting jobs of this branch that need what came in, earliest due first.
  for waiting_job in
    select distinct job_row.id, job_row.due_on, job_row.job_number, job_row.assigned_user_id
    from public.accessory_fitment_jobs job_row
    join public.booking_accessories item_row on item_row.job_id = job_row.id
    where job_row.organization_id = organization and job_row.branch_id = order_row.branch_id
      and job_row.stage in ('OPEN', 'FITTING') and item_row.status = 'ORDERED'
      and item_row.approval_status in ('NOT_NEEDED', 'APPROVED') and item_row.accessory_id = any(received_items)
    order by job_row.due_on nulls last, job_row.job_number
  loop
    reserved := app_private.reserve_job_items(waiting_job.id);
    if reserved > 0 then
      reserved_jobs := reserved_jobs + 1;
      update public.accessory_fitment_jobs set version = version + 1, updated_at = now() where id = waiting_job.id;
      perform app_private.log_accessory_event(organization, waiting_job.id, null, null, 'parts_arrived',
        reserved || ' item(s) reserved from ' || order_row.po_number, jsonb_build_object('order_id', order_row.id));
      if waiting_job.assigned_user_id is not null then
        perform app_private.notify_accessories(organization, array[waiting_job.assigned_user_id], 'parts_arrived',
          'Parts arrived for ' || waiting_job.job_number, 'Reserved from ' || order_row.po_number || '.',
          'accessory_job', waiting_job.id, 'parts:' || order_row.id || ':' || order_row.version);
      end if;
    end if;
  end loop;
  perform app_private.log_accessory_event(organization, null, order_row.id, null, 'order_received',
    received_units || ' unit(s) in' || coalesce(' · ' || note_value, '')
      || case when reserved_jobs > 0 then ' · parts reserved for ' || reserved_jobs || ' job(s)' else '' end,
    jsonb_build_object('units', received_units, 'jobs', reserved_jobs));
  perform app_private.accessory_audit(organization, order_row.branch_id, 'accessory_order.received', 'accessory_order',
    order_row.id, jsonb_build_object('po_number', order_row.po_number, 'units', received_units, 'jobs', reserved_jobs));
  return jsonb_build_object('id', order_row.id, 'version', order_row.version, 'status', order_row.status,
    'received_units', received_units, 'jobs_reserved', reserved_jobs);
end;
$$;
revoke all on function public.receive_accessory_order(uuid, bigint, jsonb, text) from public, anon;
grant execute on function public.receive_accessory_order(uuid, bigint, jsonb, text) to authenticated;

-- target_supplier: {name, gstin, contact_name, phone, email, lead_days, active}
create or replace function public.save_accessory_supplier(target_supplier_id uuid, expected_version bigint, target_supplier jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  supplier_row public.accessory_suppliers%rowtype;
  name_value text := nullif(btrim(coalesce(target_supplier->>'name', '')), '');
  gstin_value text := nullif(upper(btrim(coalesce(target_supplier->>'gstin', ''))), '');
  phone_value text := nullif(regexp_replace(coalesce(target_supplier->>'phone', ''), '[^0-9+]', '', 'g'), '');
  email_value text := nullif(lower(btrim(coalesce(target_supplier->>'email', ''))), '');
  contact_value text := nullif(btrim(coalesce(target_supplier->>'contact_name', '')), '');
  lead_days_value integer;
begin
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  if coalesce(jsonb_typeof(target_supplier), '') <> 'object' or name_value is null or char_length(name_value) not between 2 and 120
     or coalesce(target_supplier->>'lead_days', '7') !~ '^[0-9]{1,3}$'
     or (gstin_value is not null and gstin_value !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$')
     or (email_value is not null and email_value !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')
     or char_length(coalesce(phone_value, '')) > 20 or char_length(coalesce(contact_value, '')) > 120 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_SUPPLIER';
  end if;
  lead_days_value := coalesce((target_supplier->>'lead_days')::int, 7);
  if lead_days_value > 120 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_SUPPLIER';
  end if;
  if exists (select 1 from public.accessory_suppliers where organization_id = organization and deleted_at is null
             and lower(btrim(name)) = lower(name_value) and id is distinct from target_supplier_id) then
    raise exception using errcode = '23505', message = 'ACCESSORY_SUPPLIER_EXISTS';
  end if;
  if target_supplier_id is null then
    insert into public.accessory_suppliers (organization_id, name, gstin, contact_name, phone, email, lead_days, created_by)
    values (organization, name_value, gstin_value, contact_value, phone_value, email_value, lead_days_value, auth.uid())
    returning * into supplier_row;
  else
    select * into supplier_row from public.accessory_suppliers
    where id = target_supplier_id and organization_id = organization and deleted_at is null for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'ACCESSORY_SUPPLIER_NOT_FOUND';
    end if;
    if supplier_row.version <> expected_version then
      raise exception using errcode = 'PT409', message = 'ACCESSORY_SUPPLIER_VERSION_CONFLICT';
    end if;
    update public.accessory_suppliers set name = name_value, gstin = gstin_value, contact_name = contact_value,
      phone = phone_value, email = email_value, lead_days = lead_days_value,
      active = coalesce((target_supplier->>'active')::boolean, active), version = version + 1, updated_at = now()
    where id = supplier_row.id returning * into supplier_row;
  end if;
  perform app_private.accessory_audit(organization, null,
    case when target_supplier_id is null then 'accessory_supplier.created' else 'accessory_supplier.updated' end,
    'accessory_supplier', supplier_row.id, jsonb_build_object('name', supplier_row.name, 'active', supplier_row.active));
  return jsonb_build_object('id', supplier_row.id, 'version', supplier_row.version);
end;
$$;
revoke all on function public.save_accessory_supplier(uuid, bigint, jsonb) from public, anon;
grant execute on function public.save_accessory_supplier(uuid, bigint, jsonb) to authenticated;

-- ------------------------------------------------------------------ counter sales
-- Completes a sale: stock out (SOLD), a fitting job when asked, the customer's history.
create or replace function app_private.complete_accessory_counter_sale(sale_row public.accessory_counter_sales)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  line_row public.accessory_counter_sale_lines%rowtype;
  job_id uuid;
  job_number text;
begin
  for line_row in select * from public.accessory_counter_sale_lines where counter_sale_id = sale_row.id order by id loop
    perform app_private.lock_accessory_branch_stock(sale_row.organization_id, line_row.accessory_id, sale_row.branch_id);
    if app_private.accessory_available(line_row.accessory_id, sale_row.branch_id) < line_row.quantity then
      raise exception using errcode = '22023', message = 'ACCESSORY_NOT_ENOUGH_STOCK';
    end if;
    perform app_private.move_accessory_stock(sale_row.organization_id, line_row.accessory_id, sale_row.branch_id, 'SOLD',
      -line_row.quantity, sale_row.sale_number, null, line_row.id);
  end loop;
  if sale_row.needs_fitting then
    job_number := app_private.next_accessory_number(sale_row.organization_id, 'JOB');
    insert into public.accessory_fitment_jobs (organization_id, branch_id, job_number, counter_sale_id, customer_id, due_on,
      assigned_user_id, claimed_at)
    values (sale_row.organization_id, sale_row.branch_id, job_number, sale_row.id, sale_row.customer_id,
      coalesce(sale_row.fitting_on, (now() at time zone 'Asia/Kolkata')::date), sale_row.sold_by, now())
    on conflict do nothing
    returning id into job_id;
    if job_id is not null then
      perform app_private.log_accessory_event(sale_row.organization_id, job_id, null, sale_row.id, 'job_opened',
        'Fitting for counter sale ' || sale_row.sale_number, '{}'::jsonb);
    end if;
  end if;
  if sale_row.customer_id is not null then
    insert into public.activities (organization_id, customer_id, activity_type, actor_id, metadata)
    values (sale_row.organization_id, sale_row.customer_id, 'ACCESSORIES_COUNTER_SALE', auth.uid(),
      jsonb_build_object('counter_sale_id', sale_row.id, 'sale_number', sale_row.sale_number,
        'title', 'Accessories bought at the counter',
        'detail', sale_row.sale_number || ': ' || app_private.accessory_rupees(sale_row.total)));
  end if;
end;
$$;
revoke all on function app_private.complete_accessory_counter_sale(public.accessory_counter_sales) from public, anon, authenticated;

-- target_sale: {branch_id, customer_id | walk_in_name + walk_in_phone, lines: [{accessory_id, quantity,
-- unit_price}], payment_mode, payment_reference, dms_bill_number, needs_fitting, fitting_on, note}
create or replace function public.create_accessory_counter_sale(target_sale jsonb, target_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  lead boolean := app_private.is_accessories_lead(organization);
  sale_row public.accessory_counter_sales%rowtype;
  branch uuid;
  customer uuid;
  walk_name text := nullif(btrim(coalesce(target_sale->>'walk_in_name', '')), '');
  walk_phone text := right(nullif(regexp_replace(coalesce(target_sale->>'walk_in_phone', ''), '\D', '', 'g'), ''), 10);
  payment text := upper(coalesce(target_sale->>'payment_mode', ''));
  line jsonb;
  accessory_row public.accessories%rowtype;
  mrp_total numeric := 0;
  total numeric := 0;
  limit_pct numeric;
  existing uuid;
begin
  if target_request_id is null then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_SALE';
  end if;
  select resource_id::uuid into existing from public.audit_logs
  where organization_id = organization and request_id = target_request_id and actor_id = auth.uid()
    and action = 'accessory_sale.created' limit 1;
  if existing is not null then
    return (select jsonb_build_object('id', id, 'version', version, 'sale_number', sale_number, 'status', status,
              'replayed', true) from public.accessory_counter_sales where id = existing);
  end if;
  if coalesce(jsonb_typeof(target_sale), '') <> 'object' or coalesce(jsonb_typeof(target_sale->'lines'), '') <> 'array'
     or jsonb_array_length(target_sale->'lines') not between 1 and 30
     or coalesce(target_sale->>'branch_id', '') !~ '^[0-9a-fA-F-]{36}$'
     or payment not in ('CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'OTHER')
     or char_length(coalesce(target_sale->>'payment_reference', '')) > 80
     or char_length(coalesce(target_sale->>'dms_bill_number', '')) > 40
     or char_length(coalesce(target_sale->>'note', '')) > 1000 then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_SALE';
  end if;
  branch := (target_sale->>'branch_id')::uuid;
  if not app_private.can_access_branch(organization, branch) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  if nullif(target_sale->>'customer_id', '') is not null then
    customer := (target_sale->>'customer_id')::uuid;
    if not exists (select 1 from public.customers where id = customer and organization_id = organization and deleted_at is null) then
      raise exception using errcode = 'P0002', message = 'CUSTOMER_NOT_FOUND';
    end if;
    walk_name := null;
    walk_phone := null;
  elsif walk_name is null or char_length(walk_name) not between 2 and 120 or coalesce(walk_phone, '') !~ '^[6-9][0-9]{9}$' then
    raise exception using errcode = '22023', message = 'ACCESSORY_SALE_CUSTOMER_REQUIRED';
  end if;
  if (select count(distinct value->>'accessory_id') from jsonb_array_elements(target_sale->'lines'))
     <> jsonb_array_length(target_sale->'lines') then
    raise exception using errcode = '22023', message = 'ACCESSORY_SALE_DUPLICATE_ITEM';
  end if;
  for line in select value from jsonb_array_elements(target_sale->'lines') loop
    if coalesce(line->>'accessory_id', '') !~ '^[0-9a-fA-F-]{36}$' or coalesce(line->>'quantity', '') !~ '^[0-9]{1,3}$'
       or coalesce(line->>'unit_price', '') !~ '^[0-9]{1,8}([.][0-9]{1,2})?$'
       or (line->>'quantity')::int not between 1 and 100 then
      raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_SALE';
    end if;
    select * into accessory_row from public.accessories
    where id = (line->>'accessory_id')::uuid and organization_id = organization and active;
    if not found then
      raise exception using errcode = 'P0002', message = 'ACCESSORY_NOT_FOUND';
    end if;
    if (line->>'unit_price')::numeric > accessory_row.price then
      raise exception using errcode = '22023', message = 'ACCESSORY_PRICE_ABOVE_MRP';
    end if;
    mrp_total := mrp_total + accessory_row.price * (line->>'quantity')::int;
    total := total + (line->>'unit_price')::numeric * (line->>'quantity')::int;
  end loop;
  select executive_discount_limit_pct into limit_pct from public.accessories_settings where organization_id = organization;
  insert into public.accessory_counter_sales (organization_id, branch_id, sale_number, customer_id, walk_in_name,
    walk_in_phone, status, mrp_total, discount, total, payment_mode, payment_reference, dms_bill_number, needs_fitting,
    fitting_on, note, sold_by)
  values (organization, branch, app_private.next_accessory_number(organization, 'SALE'), customer, walk_name, walk_phone,
    case when not lead and mrp_total > 0 and (mrp_total - total) * 100 / mrp_total > coalesce(limit_pct, 10)
         then 'PENDING_APPROVAL' else 'COMPLETED' end,
    mrp_total, mrp_total - total, total, payment, nullif(btrim(coalesce(target_sale->>'payment_reference', '')), ''),
    nullif(btrim(coalesce(target_sale->>'dms_bill_number', '')), ''),
    coalesce((target_sale->>'needs_fitting')::boolean, false), nullif(target_sale->>'fitting_on', '')::date,
    nullif(btrim(coalesce(target_sale->>'note', '')), ''), auth.uid())
  returning * into sale_row;
  insert into public.accessory_counter_sale_lines (organization_id, counter_sale_id, accessory_id, quantity, mrp, unit_price)
  select organization, sale_row.id, accessory_row2.id, (value->>'quantity')::int, accessory_row2.price, (value->>'unit_price')::numeric
  from jsonb_array_elements(target_sale->'lines')
  join public.accessories accessory_row2 on accessory_row2.id = (value->>'accessory_id')::uuid;
  if sale_row.status = 'COMPLETED' then
    perform app_private.complete_accessory_counter_sale(sale_row);
  else
    perform app_private.notify_accessories(organization,
      array(select app_private.accessories_desk_users(organization, branch, true)),
      'sale_approval', 'Counter sale discount to approve',
      sale_row.sale_number || ': ' || app_private.accessory_rupees(sale_row.discount) || ' off ' || app_private.accessory_rupees(mrp_total),
      'accessory_sale', sale_row.id, 'approval');
  end if;
  perform app_private.log_accessory_event(organization, null, null, sale_row.id, 'sale_created',
    app_private.accessory_rupees(total) || case when sale_row.status = 'PENDING_APPROVAL' then ' · waiting for the Manager' else '' end,
    '{}'::jsonb);
  perform app_private.accessory_audit(organization, branch, 'accessory_sale.created', 'accessory_sale', sale_row.id,
    jsonb_build_object('sale_number', sale_row.sale_number, 'total', total, 'discount', mrp_total - total,
      'status', sale_row.status), target_request_id);
  return jsonb_build_object('id', sale_row.id, 'version', sale_row.version, 'sale_number', sale_row.sale_number,
    'status', sale_row.status, 'replayed', false);
end;
$$;
revoke all on function public.create_accessory_counter_sale(jsonb, uuid) from public, anon;
grant execute on function public.create_accessory_counter_sale(jsonb, uuid) to authenticated;

create or replace function public.decide_accessory_counter_sale(target_sale_id uuid, expected_version bigint,
  target_approve boolean, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  sale_row public.accessory_counter_sales%rowtype;
  note_value text := nullif(btrim(coalesce(target_note, '')), '');
begin
  if target_approve is null then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ACTION';
  end if;
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  select * into sale_row from public.accessory_counter_sales where id = target_sale_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, sale_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_SALE_NOT_FOUND';
  end if;
  if sale_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'ACCESSORY_SALE_VERSION_CONFLICT';
  end if;
  if sale_row.status <> 'PENDING_APPROVAL' then
    raise exception using errcode = '23514', message = 'ACCESSORY_SALE_NOT_WAITING';
  end if;
  if not target_approve and (note_value is null or char_length(note_value) < 5) then
    raise exception using errcode = '22023', message = 'ACCESSORY_REASON_REQUIRED';
  end if;
  update public.accessory_counter_sales
  set status = case when target_approve then 'COMPLETED' else 'CANCELLED' end,
      approved_by = case when target_approve then auth.uid() end, approved_at = case when target_approve then now() end,
      cancelled_by = case when target_approve then null else auth.uid() end,
      cancelled_at = case when target_approve then null else now() end,
      cancel_reason = case when target_approve then null else note_value end,
      version = version + 1, updated_at = now()
  where id = sale_row.id returning * into sale_row;
  if target_approve then
    perform app_private.complete_accessory_counter_sale(sale_row);
  end if;
  perform app_private.log_accessory_event(organization, null, null, sale_row.id,
    case when target_approve then 'sale_approved' else 'sale_declined' end, note_value, '{}'::jsonb);
  perform app_private.accessory_audit(organization, sale_row.branch_id,
    case when target_approve then 'accessory_sale.approved' else 'accessory_sale.declined' end,
    'accessory_sale', sale_row.id, jsonb_build_object('note', note_value));
  perform app_private.notify_accessories(organization, array[sale_row.sold_by], 'sale_decided',
    'Counter sale ' || case when target_approve then 'approved' else 'declined' end,
    sale_row.sale_number || coalesce(': ' || note_value, '.'), 'accessory_sale', sale_row.id, 'decided');
  return jsonb_build_object('id', sale_row.id, 'version', sale_row.version, 'status', sale_row.status);
end;
$$;
revoke all on function public.decide_accessory_counter_sale(uuid, bigint, boolean, text) from public, anon;
grant execute on function public.decide_accessory_counter_sale(uuid, bigint, boolean, text) to authenticated;

create or replace function public.cancel_accessory_counter_sale(target_sale_id uuid, expected_version bigint, target_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  sale_row public.accessory_counter_sales%rowtype;
  line_row public.accessory_counter_sale_lines%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  job_row public.accessory_fitment_jobs%rowtype;
begin
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  select * into sale_row from public.accessory_counter_sales where id = target_sale_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, sale_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_SALE_NOT_FOUND';
  end if;
  if sale_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'ACCESSORY_SALE_VERSION_CONFLICT';
  end if;
  if sale_row.status = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'ACCESSORY_SALE_ALREADY_CANCELLED';
  end if;
  if reason is null or char_length(reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'ACCESSORY_REASON_REQUIRED';
  end if;
  if sale_row.status = 'COMPLETED' then
    for line_row in select * from public.accessory_counter_sale_lines where counter_sale_id = sale_row.id loop
      perform app_private.move_accessory_stock(organization, line_row.accessory_id, sale_row.branch_id, 'RETURNED',
        line_row.quantity, sale_row.sale_number || ': ' || reason, null, line_row.id);
    end loop;
  end if;
  update public.accessory_counter_sales set status = 'CANCELLED', cancelled_by = auth.uid(), cancelled_at = now(),
    cancel_reason = reason, version = version + 1, updated_at = now()
  where id = sale_row.id returning * into sale_row;
  update public.accessory_fitment_jobs set stage = 'CANCELLED', cancelled_at = now(), close_reason = 'Counter sale cancelled',
    version = version + 1, updated_at = now()
  where counter_sale_id = sale_row.id and stage in ('OPEN', 'FITTING', 'QC')
  returning * into job_row;
  perform app_private.log_accessory_event(organization, job_row.id, null, sale_row.id, 'sale_cancelled', reason, '{}'::jsonb);
  perform app_private.accessory_audit(organization, sale_row.branch_id, 'accessory_sale.cancelled', 'accessory_sale',
    sale_row.id, jsonb_build_object('reason', reason));
  return jsonb_build_object('id', sale_row.id, 'version', sale_row.version, 'status', sale_row.status);
end;
$$;
revoke all on function public.cancel_accessory_counter_sale(uuid, bigint, text) from public, anon;
grant execute on function public.cancel_accessory_counter_sale(uuid, bigint, text) to authenticated;

-- Customers for a counter sale: by phone (last 4+ digits) or name, among customers with a lead or
-- booking the desk's branches handle.
create or replace function public.search_accessory_customers(target_search text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  digits text;
  scope_ids uuid[] := app_private.accessory_branch_ids(organization);
begin
  if search_value is null or char_length(search_value) < 3 or char_length(search_value) > 80 then
    return '[]'::jsonb;
  end if;
  digits := regexp_replace(search_value, '\D', '', 'g');
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', picked.id, 'name', picked.full_name, 'phone', picked.primary_phone,
      'last_booking', picked.last_booking) order by picked.full_name)
    from (
      select customer_row.id, customer_row.full_name, customer_row.primary_phone,
        (select booking_row.booking_number from public.bookings booking_row
         where booking_row.customer_id = customer_row.id and booking_row.deleted_at is null
         order by booking_row.created_at desc limit 1) as last_booking
      from public.customers customer_row
      where customer_row.organization_id = organization and customer_row.deleted_at is null
        and ((char_length(digits) >= 4 and customer_row.normalized_phone like '%' || digits || '%')
             or (char_length(digits) < 4 and customer_row.full_name ilike '%' || search_value || '%'))
        and (exists (select 1 from public.bookings booking_row where booking_row.customer_id = customer_row.id
                     and booking_row.branch_id = any(scope_ids))
             or exists (select 1 from public.leads lead_row where lead_row.customer_id = customer_row.id
                        and lead_row.branch_id = any(scope_ids)))
      order by customer_row.full_name limit 10) picked), '[]'::jsonb);
end;
$$;
revoke all on function public.search_accessory_customers(text) from public, anon;
grant execute on function public.search_accessory_customers(text) to authenticated;

-- ------------------------------------------------------------------ catalogue
-- target_item: {name, part_number, category, price, cost_price, hsn_code, description, oem, active,
-- image_object_file_id, clear_image, fits: [model_id]}
create or replace function public.save_accessory_item(target_accessory_id uuid, target_item jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  saved jsonb;
  saved_id uuid;
  cost numeric;
  hsn text := nullif(btrim(coalesce(target_item->>'hsn_code', '')), '');
  description_value text := nullif(btrim(coalesce(target_item->>'description', '')), '');
  fit_ids uuid[];
begin
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  if coalesce(jsonb_typeof(target_item), '') <> 'object'
     or coalesce(target_item->>'price', '') !~ '^[0-9]{1,8}([.][0-9]{1,2})?$'
     or (nullif(target_item->>'cost_price', '') is not null and target_item->>'cost_price' !~ '^[0-9]{1,8}([.][0-9]{1,2})?$')
     or (hsn is not null and hsn !~ '^[0-9]{4,8}$')
     or char_length(coalesce(description_value, '')) > 500
     or (target_item ? 'fits' and coalesce(jsonb_typeof(target_item->'fits'), '') <> 'array') then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ITEM';
  end if;
  cost := nullif(target_item->>'cost_price', '')::numeric;
  if cost is not null and cost > (target_item->>'price')::numeric then
    raise exception using errcode = '22023', message = 'ACCESSORY_COST_ABOVE_MRP';
  end if;
  select coalesce(array_agg(value::uuid), '{}') into fit_ids from jsonb_array_elements_text(coalesce(target_item->'fits', '[]'::jsonb));
  if exists (select 1 from unnest(fit_ids) model_id
             where not exists (select 1 from public.vehicle_models where id = model_id and organization_id = organization)) then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_ITEM';
  end if;
  saved := public.upsert_accessory(target_accessory_id, target_item->>'name', target_item->>'part_number',
    target_item->>'category', (target_item->>'price')::numeric, 0, coalesce((target_item->>'oem')::boolean, true),
    coalesce((target_item->>'active')::boolean, true), nullif(target_item->>'image_object_file_id', '')::uuid,
    coalesce((target_item->>'clear_image')::boolean, false));
  saved_id := coalesce((saved->>'id')::uuid, target_accessory_id);
  update public.accessories set cost_price = cost, hsn_code = hsn, description = description_value, updated_at = now()
  where id = saved_id and organization_id = organization;
  if target_item ? 'fits' then
    delete from public.accessory_models where accessory_id = saved_id and not model_id = any(fit_ids);
    insert into public.accessory_models (organization_id, accessory_id, model_id)
    select organization, saved_id, model_id from unnest(fit_ids) model_id
    on conflict do nothing;
  end if;
  perform app_private.accessory_audit(organization, null, 'accessory.catalogue_saved', 'accessory', saved_id,
    jsonb_build_object('cost_price', cost, 'hsn_code', hsn, 'fits', cardinality(fit_ids)));
  return jsonb_build_object('id', saved_id);
end;
$$;
revoke all on function public.save_accessory_item(uuid, jsonb) from public, anon;
grant execute on function public.save_accessory_item(uuid, jsonb) to authenticated;

-- target_pack: {model_id, name, price, active, items: [{accessory_id, quantity}]}; target_delete
-- removes it (soft).
create or replace function public.save_accessory_pack(target_pack_id uuid, expected_version bigint, target_pack jsonb,
  target_delete boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  pack_row public.accessory_packs%rowtype;
  name_value text := nullif(btrim(coalesce(target_pack->>'name', '')), '');
  model uuid;
begin
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  if target_pack_id is not null then
    select * into pack_row from public.accessory_packs
    where id = target_pack_id and organization_id = organization and deleted_at is null for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'ACCESSORY_PACK_NOT_FOUND';
    end if;
    if pack_row.version <> expected_version then
      raise exception using errcode = 'PT409', message = 'ACCESSORY_PACK_VERSION_CONFLICT';
    end if;
    if target_delete then
      update public.accessory_packs set deleted_at = now(), active = false, version = version + 1, updated_at = now()
      where id = pack_row.id;
      perform app_private.accessory_audit(organization, null, 'accessory_pack.deleted', 'accessory_pack', pack_row.id,
        jsonb_build_object('name', pack_row.name));
      return jsonb_build_object('id', pack_row.id, 'deleted', true);
    end if;
  end if;
  if coalesce(jsonb_typeof(target_pack), '') <> 'object' or name_value is null or char_length(name_value) not between 2 and 80
     or coalesce(target_pack->>'price', '') !~ '^[0-9]{1,8}([.][0-9]{1,2})?$'
     or coalesce(target_pack->>'model_id', '') !~ '^[0-9a-fA-F-]{36}$'
     or coalesce(jsonb_typeof(target_pack->'items'), '') <> 'array' or jsonb_array_length(target_pack->'items') not between 1 and 30
     or exists (select 1 from jsonb_array_elements(target_pack->'items') item
                where coalesce(item->>'accessory_id', '') !~ '^[0-9a-fA-F-]{36}$'
                   or coalesce(item->>'quantity', '1') !~ '^[0-9]{1,2}$'
                   or coalesce((item->>'quantity')::int, 1) not between 1 and 20
                   or not exists (select 1 from public.accessories where id = (item->>'accessory_id')::uuid
                                  and organization_id = organization and active))
     or (select count(distinct item->>'accessory_id') from jsonb_array_elements(target_pack->'items') item)
        <> jsonb_array_length(target_pack->'items') then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_PACK';
  end if;
  model := (target_pack->>'model_id')::uuid;
  if not exists (select 1 from public.vehicle_models where id = model and organization_id = organization) then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_PACK';
  end if;
  if exists (select 1 from public.accessory_packs where organization_id = organization and model_id = model
             and deleted_at is null and lower(btrim(name)) = lower(name_value) and id is distinct from target_pack_id) then
    raise exception using errcode = '23505', message = 'ACCESSORY_PACK_EXISTS';
  end if;
  if target_pack_id is null then
    insert into public.accessory_packs (organization_id, model_id, name, price, active, created_by)
    values (organization, model, name_value, (target_pack->>'price')::numeric,
      coalesce((target_pack->>'active')::boolean, true), auth.uid())
    returning * into pack_row;
  else
    update public.accessory_packs set model_id = model, name = name_value, price = (target_pack->>'price')::numeric,
      active = coalesce((target_pack->>'active')::boolean, active), version = version + 1, updated_at = now()
    where id = pack_row.id returning * into pack_row;
    delete from public.accessory_pack_items where pack_id = pack_row.id;
  end if;
  insert into public.accessory_pack_items (organization_id, pack_id, accessory_id, quantity)
  select organization, pack_row.id, (item->>'accessory_id')::uuid, coalesce((item->>'quantity')::int, 1)
  from jsonb_array_elements(target_pack->'items') item;
  perform app_private.accessory_audit(organization, null,
    case when target_pack_id is null then 'accessory_pack.created' else 'accessory_pack.updated' end,
    'accessory_pack', pack_row.id, jsonb_build_object('name', pack_row.name, 'price', pack_row.price,
      'items', jsonb_array_length(target_pack->'items')));
  return jsonb_build_object('id', pack_row.id, 'version', pack_row.version);
end;
$$;
revoke all on function public.save_accessory_pack(uuid, bigint, jsonb, boolean) from public, anon;
grant execute on function public.save_accessory_pack(uuid, bigint, jsonb, boolean) to authenticated;

-- target_settings: {executive_discount_limit_pct, qc_items, reorder_alerts, due_days_before_delivery}
create or replace function public.save_accessories_settings(expected_version bigint, target_settings jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  settings_row public.accessories_settings%rowtype;
  items text[];
begin
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  perform app_private.ensure_accessories_defaults(organization);
  select * into settings_row from public.accessories_settings where organization_id = organization for update;
  if settings_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'ACCESSORIES_SETTINGS_VERSION_CONFLICT';
  end if;
  if coalesce(jsonb_typeof(target_settings), '') <> 'object'
     or coalesce(target_settings->>'executive_discount_limit_pct', '') !~ '^[0-9]{1,3}([.][0-9]{1,2})?$'
     or (target_settings->>'executive_discount_limit_pct')::numeric > 100
     or coalesce(target_settings->>'due_days_before_delivery', '') !~ '^[0-9]{1,2}$'
     or (target_settings->>'due_days_before_delivery')::int > 30
     or coalesce(jsonb_typeof(target_settings->'reorder_alerts'), '') <> 'boolean'
     or coalesce(jsonb_typeof(target_settings->'qc_items'), '') <> 'array' then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORIES_SETTINGS';
  end if;
  select array_agg(btrim(value)) into items from jsonb_array_elements_text(target_settings->'qc_items')
  where btrim(value) <> '';
  if items is null or cardinality(items) not between 1 and 15
     or exists (select 1 from unnest(items) item where char_length(item) > 120)
     or cardinality(items) <> (select count(distinct lower(item)) from unnest(items) item) then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORIES_SETTINGS';
  end if;
  update public.accessories_settings
  set executive_discount_limit_pct = (target_settings->>'executive_discount_limit_pct')::numeric,
      due_days_before_delivery = (target_settings->>'due_days_before_delivery')::int,
      reorder_alerts = (target_settings->>'reorder_alerts')::boolean,
      qc_items = items, updated_by = auth.uid(), updated_at = now(), version = version + 1
  where organization_id = organization returning * into settings_row;
  perform app_private.accessory_audit(organization, null, 'accessories.settings_saved', 'accessories_settings', organization,
    target_settings);
  return jsonb_build_object('version', settings_row.version);
end;
$$;
revoke all on function public.save_accessories_settings(bigint, jsonb) from public, anon;
grant execute on function public.save_accessories_settings(bigint, jsonb) to authenticated;
