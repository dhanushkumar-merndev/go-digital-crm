-- Delivery desk, part 3 (owner plan 2026-12-16): what the desk reads.
--   get_delivery_case_page     Deliveries list (tabs, KPIs, search, filters, readiness)
--   get_delivery_case_detail   one case (Overview, PDI, Preparation & documents, Slot, Handover, Timeline)
--   get_delivery_assignees     people a case can be given to
--   get_delivery_planner       Planner: bays and booked slots for a day or a week, cases to slot
--   get_delivery_settings      Bays & settings
--   get_delivery_dashboard     Dashboard
-- Payment overrides are listed only for the Delivery Manager.

create or replace function app_private.delivery_branch_ids(target_organization_id uuid)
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
revoke all on function app_private.delivery_branch_ids(uuid) from public, anon, authenticated;

-- Why a case needs someone now, in words; null when it does not.
create or replace function app_private.delivery_case_attention(
  case_row public.delivery_cases, readiness jsonb, slot_start timestamptz, target_timezone text
)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when case_row.status in ('DELIVERED', 'CANCELLED') then null
    when slot_start is not null and (slot_start at time zone target_timezone)::date = (now() at time zone target_timezone)::date
         and not coalesce((readiness->>'ready')::boolean, false) then 'Delivery today, not ready'
    when case_row.status = 'READY' and not coalesce((readiness->>'ready')::boolean, false)
      then 'Ready, but ' || lower(coalesce((select line->>'label' from jsonb_array_elements(readiness->'lines') line
                                           where not (line->>'ok')::boolean limit 1), 'something')) || ' is missing'
    when slot_start is not null and slot_start < now() then 'Slot passed, not delivered'
    when case_row.promised_date is not null and case_row.promised_date < (now() at time zone target_timezone)::date
      then 'Promised ' || to_char(case_row.promised_date, 'DD Mon') || ', not delivered'
    when slot_start is not null and (slot_start at time zone target_timezone)::date <= (now() at time zone target_timezone)::date + 2
         and not coalesce((readiness->>'ready')::boolean, false)
      then 'Delivery on ' || to_char(slot_start at time zone target_timezone, 'DD Mon') || ', not ready'
    when exists (select 1 from jsonb_array_elements(coalesce(readiness->'lines', '[]'::jsonb)) line
                 where line->>'key' = 'PDI' and line->>'detail' like '%to fix%') then 'PDI defects to fix'
    when case_row.status = 'READY' and slot_start is null then 'Ready, no slot booked'
    when case_row.promised_date is not null and case_row.promised_date <= (now() at time zone target_timezone)::date + 3
         and slot_start is null then 'Promised ' || to_char(case_row.promised_date, 'DD Mon') || ', no slot booked'
    when case_row.next_followup_at is not null and case_row.next_followup_at < now() then 'Follow-up overdue'
    when case_row.assigned_user_id is null and case_row.status <> 'WAITING' then 'Not taken yet'
    else null
  end;
$$;
revoke all on function app_private.delivery_case_attention(public.delivery_cases, jsonb, timestamptz, text) from public, anon, authenticated;

create or replace function app_private.delivery_vehicle_label(target_variant_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select model_row.name || ' ' || variant_row.name from public.vehicle_variants variant_row
  join public.vehicle_models model_row on model_row.id = variant_row.model_id
  where variant_row.id = target_variant_id;
$$;
revoke all on function app_private.delivery_vehicle_label(uuid) from public, anon, authenticated;

-- ------------------------------------------------------------------ case list
create or replace function public.get_delivery_case_page(
  target_view text default 'OPEN',
  target_branch_id uuid default null,
  target_bay_id uuid default null,
  target_assignee uuid default null,
  target_blocker text default null,
  target_search text default null,
  target_from_date date default null,
  target_to_date date default null,
  target_sort text default 'action:asc',
  page_number integer default 1,
  page_size integer default 25,
  target_timezone text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.view');
  scope_branch_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  search_digits text;
  search_compact text;
  today date;
  month_start timestamptz;
  result jsonb;
begin
  if target_view not in ('MINE', 'UNASSIGNED', 'ATTENTION', 'WAITING', 'PREPARING', 'READY', 'SLOTTED', 'TODAY',
                         'DELIVERED', 'CLOSED', 'OPEN', 'ALL')
     or target_sort not in ('action:asc', 'slot:asc', 'promised:asc', 'updated:desc', 'created:desc', 'delivered:desc')
     or (target_blocker is not null and target_blocker not in ('CAR', 'FINANCE', 'INSURANCE', 'REGISTRATION', 'PAYMENT',
                                                              'ACCESSORIES', 'PDI', 'PREPARATION', 'DOCUMENTS'))
     or page_number < 1 or page_size not in (25, 50, 100)
     or (target_from_date is not null and target_to_date is not null and target_from_date > target_to_date)
     or char_length(coalesce(search_value, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_QUERY';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  scope_branch_ids := app_private.delivery_branch_ids(organization);
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  search_digits := regexp_replace(coalesce(search_value, ''), '\D', '', 'g');
  search_compact := upper(regexp_replace(coalesce(search_value, ''), '[\s\-.]', '', 'g'));
  today := (now() at time zone target_timezone)::date;
  month_start := date_trunc('month', now() at time zone target_timezone) at time zone target_timezone;

  with scoped as materialized (
    select case_row.id, case_row.status, case_row.version, case_row.priority, case_row.branch_id,
      case_row.booking_id, case_row.customer_id, case_row.assigned_user_id, case_row.promised_date,
      case_row.ready_at, case_row.delivered_at, case_row.gate_pass_number, case_row.next_followup_at,
      case_row.close_reason, case_row.created_at, case_row.updated_at, case_row.last_activity_at,
      case_row.payment_override_at, case_row.reschedule_count,
      booking_row.booking_number, booking_row.lead_id, booking_row.status as booking_status,
      booking_row.assigned_user_id as consultant_id, booking_row.variant_id, booking_row.color,
      customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      slot_row.id as slot_id, slot_row.starts_at as slot_start, slot_row.ends_at as slot_end,
      slot_row.bay_id, bay_row.name as bay_name, slot_row.customer_informed_at,
      case when case_row.status in ('WAITING', 'PREPARING', 'READY') then app_private.delivery_readiness(case_row) end as readiness,
      app_private.insurance_booking_car(case_row.booking_id) as car,
      (select rto.registration_number from public.rto_cases rto
       where rto.organization_id = case_row.organization_id and rto.booking_id = case_row.booking_id
         and rto.deleted_at is null) as registration_number,
      case_row as case_record
    from public.delivery_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    join public.customers customer_row on customer_row.id = case_row.customer_id
    left join public.delivery_slots slot_row on slot_row.delivery_case_id = case_row.id and slot_row.status = 'BOOKED'
    left join public.delivery_bays bay_row on bay_row.id = slot_row.bay_id
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(scope_branch_ids)
  ), annotated as materialized (
    select scoped.*,
      app_private.delivery_case_attention(scoped.case_record, scoped.readiness, scoped.slot_start, target_timezone) as attention,
      coalesce((scoped.readiness->>'ready')::boolean, false) as is_ready,
      coalesce(scoped.slot_start is not null and (scoped.slot_start at time zone target_timezone)::date = today, false) as is_today
    from scoped
  ), filtered as materialized (
    select annotated.* from annotated
    where (target_bay_id is null or annotated.bay_id = target_bay_id)
      and (target_assignee is null or annotated.assigned_user_id = target_assignee)
      and (target_blocker is null or coalesce(annotated.readiness->'blocked_by', '[]'::jsonb) ? target_blocker)
      and (target_from_date is null or coalesce((annotated.slot_start at time zone target_timezone)::date,
             (annotated.delivered_at at time zone target_timezone)::date, annotated.promised_date) >= target_from_date)
      and (target_to_date is null or coalesce((annotated.slot_start at time zone target_timezone)::date,
             (annotated.delivered_at at time zone target_timezone)::date, annotated.promised_date) <= target_to_date)
      and (search_value is null
           or annotated.booking_number ilike '%' || search_value || '%'
           or annotated.customer_name ilike '%' || search_value || '%'
           or (char_length(search_digits) >= 4 and annotated.customer_phone ilike '%' || search_digits || '%')
           or upper(replace(coalesce(annotated.registration_number, ''), ' ', '')) like '%' || search_compact || '%'
           or coalesce(annotated.car->>'chassis_number', '') ilike '%' || search_value || '%'
           or coalesce(annotated.car->>'vin', '') ilike '%' || search_value || '%'
           or coalesce(annotated.gate_pass_number, '') ilike '%' || search_value || '%')
  ), viewed as materialized (
    select filtered.* from filtered
    where case target_view
      when 'MINE' then filtered.assigned_user_id = auth.uid() and filtered.status in ('WAITING', 'PREPARING', 'READY')
      when 'UNASSIGNED' then filtered.assigned_user_id is null and filtered.status in ('WAITING', 'PREPARING', 'READY')
      when 'ATTENTION' then filtered.attention is not null
      when 'WAITING' then filtered.status = 'WAITING'
      when 'PREPARING' then filtered.status = 'PREPARING'
      when 'READY' then filtered.status = 'READY'
      when 'SLOTTED' then filtered.slot_id is not null
      when 'TODAY' then filtered.is_today or (filtered.status = 'DELIVERED' and (filtered.delivered_at at time zone target_timezone)::date = today)
      when 'DELIVERED' then filtered.status = 'DELIVERED'
      when 'CLOSED' then filtered.status = 'CANCELLED'
      when 'OPEN' then filtered.status in ('WAITING', 'PREPARING', 'READY')
      else true end
  ), paged as (
    select viewed.* from viewed
    order by
      case when target_sort = 'action:asc' then (viewed.attention is null)::int end,
      case when target_sort = 'action:asc' then coalesce(viewed.slot_start, viewed.promised_date::timestamptz, viewed.next_followup_at) end asc nulls last,
      case when target_sort = 'slot:asc' then viewed.slot_start end asc nulls last,
      case when target_sort = 'promised:asc' then viewed.promised_date end asc nulls last,
      case when target_sort = 'updated:desc' then viewed.updated_at end desc,
      case when target_sort = 'created:desc' then viewed.created_at end desc,
      case when target_sort = 'delivered:desc' then viewed.delivered_at end desc nulls last,
      viewed.created_at desc, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'MINE', (select count(*) from filtered where assigned_user_id = auth.uid() and status in ('WAITING', 'PREPARING', 'READY')),
      'UNASSIGNED', (select count(*) from filtered where assigned_user_id is null and status in ('WAITING', 'PREPARING', 'READY')),
      'ATTENTION', (select count(*) from filtered where attention is not null),
      'WAITING', (select count(*) from filtered where status = 'WAITING'),
      'PREPARING', (select count(*) from filtered where status = 'PREPARING'),
      'READY', (select count(*) from filtered where status = 'READY'),
      'SLOTTED', (select count(*) from filtered where slot_id is not null),
      'TODAY', (select count(*) from filtered where is_today or (status = 'DELIVERED' and (delivered_at at time zone target_timezone)::date = today)),
      'DELIVERED', (select count(*) from filtered where status = 'DELIVERED'),
      'CLOSED', (select count(*) from filtered where status = 'CANCELLED'),
      'OPEN', (select count(*) from filtered where status in ('WAITING', 'PREPARING', 'READY')),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'open', (select count(*) from annotated where status in ('WAITING', 'PREPARING', 'READY')),
      'today', (select count(*) from annotated where is_today),
      'ready', (select count(*) from annotated where status = 'READY'),
      'ready_no_slot', (select count(*) from annotated where status = 'READY' and slot_id is null),
      'blocked', (select count(*) from annotated where status in ('WAITING', 'PREPARING') and jsonb_array_length(coalesce(readiness->'blocked_by', '[]'::jsonb)) > 0),
      'overdue', (select count(*) from annotated where status in ('WAITING', 'PREPARING', 'READY') and promised_date < today),
      'delivered_month', (select count(*) from annotated where status = 'DELIVERED' and delivered_at >= month_start)),
    'is_lead', app_private.is_delivery_lead(organization),
    'can_manage', app_private.has_permission(organization, 'delivery.manage'),
    'viewer_id', auth.uid(),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name)
                          from public.branches branch_row
                          where branch_row.id = any(app_private.delivery_branch_ids(organization))), '[]'::jsonb),
    'bays', coalesce((select jsonb_agg(jsonb_build_object('id', bay_row.id, 'name', bay_row.name, 'branch_id', bay_row.branch_id)
                                       order by bay_row.sort_order, bay_row.name)
                      from public.delivery_bays bay_row
                      where bay_row.organization_id = organization and bay_row.deleted_at is null
                        and bay_row.branch_id = any(app_private.delivery_branch_ids(organization))), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'status', paged.status, 'version', paged.version, 'priority', paged.priority,
        'case_number', 'DLV-' || paged.booking_number,
        'branch_id', paged.branch_id,
        'branch_name', (select name from public.branches where id = paged.branch_id),
        'booking_id', paged.booking_id, 'booking_number', paged.booking_number,
        'booking_status', paged.booking_status, 'lead_id', paged.lead_id,
        'customer_id', paged.customer_id, 'customer_name', paged.customer_name,
        'customer_phone', paged.customer_phone,
        'consultant_name', (select full_name from public.profiles where id = paged.consultant_id),
        'vehicle', app_private.delivery_vehicle_label(paged.variant_id), 'color', paged.color,
        'chassis_number', paged.car->>'chassis_number',
        'registration_number', paged.registration_number,
        'promised_date', paged.promised_date,
        'slot_id', paged.slot_id, 'slot_start', paged.slot_start, 'slot_end', paged.slot_end,
        'bay_id', paged.bay_id, 'bay_name', paged.bay_name, 'customer_informed', paged.customer_informed_at is not null,
        'readiness', case when paged.readiness is null then null else jsonb_build_object(
          'ready', paged.readiness->'ready', 'blocked_by', paged.readiness->'blocked_by',
          'lines', (select jsonb_agg(jsonb_build_object('key', line->>'key', 'ok', line->'ok', 'label', line->>'label',
                                                        'detail', line->>'detail'))
                    from jsonb_array_elements(paged.readiness->'lines') line)) end,
        'ready_at', paged.ready_at, 'delivered_at', paged.delivered_at,
        'gate_pass_number', paged.gate_pass_number,
        'payment_overridden', paged.payment_override_at is not null,
        'assigned_user_id', paged.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = paged.assigned_user_id),
        'next_followup_at', paged.next_followup_at,
        'attention', paged.attention,
        'close_reason', paged.close_reason,
        'created_at', paged.created_at, 'updated_at', paged.updated_at,
        'last_activity_at', paged.last_activity_at
      ) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_delivery_case_page(text, uuid, uuid, uuid, text, text, date, date, text, integer, integer, text) from public, anon;
grant execute on function public.get_delivery_case_page(text, uuid, uuid, uuid, text, text, date, date, text, integer, integer, text) to authenticated;

-- ------------------------------------------------------------------ one case
create or replace function app_private.delivery_case_json(target_case_id uuid, include_override boolean)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', case_row.id, 'organization_id', case_row.organization_id, 'status', case_row.status,
    'version', case_row.version, 'priority', case_row.priority,
    'case_number', 'DLV-' || booking_row.booking_number,
    'branch_id', case_row.branch_id, 'branch_name', branch_row.name,
    'assigned_user_id', case_row.assigned_user_id, 'assigned_user_name', assignee_row.full_name,
    'claimed_at', case_row.claimed_at,
    'promised_date', case_row.promised_date, 'next_followup_at', case_row.next_followup_at,
    'followup_note', case_row.followup_note, 'notes', case_row.notes,
    'created_at', case_row.created_at, 'updated_at', case_row.updated_at,
    'ready_at', case_row.ready_at,
    'close_reason', case_row.close_reason, 'closed_at', case_row.closed_at,
    -- Always present: the sheet hides it once the case is closed, but still reads it.
    'readiness', app_private.delivery_readiness(case_row),
    'payment', app_private.delivery_payment_position(case_row)
               || case when include_override then '{}'::jsonb else jsonb_build_object('override_reason', null) end,
    'booking', jsonb_build_object(
      'id', booking_row.id, 'booking_number', booking_row.booking_number, 'status', booking_row.status,
      'total_value', booking_row.total_value, 'finance_required', booking_row.finance_required,
      'expected_delivery_date', booking_row.expected_delivery_date, 'lead_id', booking_row.lead_id,
      'created_at', booking_row.created_at, 'color', booking_row.color,
      'consultant_id', booking_row.assigned_user_id, 'consultant_name', consultant_row.full_name,
      'consultant_phone', consultant_row.phone,
      'vehicle', app_private.delivery_vehicle_label(booking_row.variant_id)),
    'customer', jsonb_build_object(
      'id', customer_row.id, 'name', customer_row.full_name, 'phone', customer_row.primary_phone,
      'email', customer_row.primary_email),
    'car', app_private.insurance_booking_car(booking_row.id),
    'registration', (select jsonb_build_object('status', rto.status, 'registration_number', rto.registration_number,
                       'tr_number', rto.tr_number, 'tr_valid_until', rto.tr_valid_until)
                     from public.rto_cases rto where rto.organization_id = case_row.organization_id
                       and rto.booking_id = booking_row.id and rto.deleted_at is null),
    'accessories', coalesce((
      select jsonb_agg(jsonb_build_object('id', accessory_row.id, 'name', accessory.name, 'quantity', accessory_row.quantity,
        'status', accessory_row.status, 'fitted_at', accessory_row.fitted_at) order by accessory.name)
      from public.booking_accessories accessory_row
      join public.accessories accessory on accessory.id = accessory_row.accessory_id
      where accessory_row.organization_id = case_row.organization_id and accessory_row.booking_id = booking_row.id
        and accessory_row.cancelled_at is null and accessory_row.status <> 'CANCELLED'), '[]'::jsonb),
    'checklist', coalesce((
      select jsonb_agg(jsonb_build_object('id', item.id, 'category', item.category, 'code', item.item_code,
        'label', item.item, 'completed', item.completed, 'not_applicable', item.not_applicable,
        'optional', item.optional, 'version', item.version, 'completed_at', item.completed_at,
        'completed_by_name', (select full_name from public.profiles where id = item.completed_by))
        order by item.category = 'PREPARATION' desc, item.sort_order, item.item)
      from public.delivery_checklist_items item
      where item.organization_id = case_row.organization_id and item.delivery_id = case_row.id and item.retired_at is null), '[]'::jsonb),
    'pdi', (select jsonb_build_object('id', inspection.id, 'status', inspection.status,
              'technician_name', inspection.technician_name, 'notes', inspection.overall_notes,
              'completed_at', inspection.completed_at,
              'completed_by_name', (select full_name from public.profiles where id = inspection.completed_by),
              'items', coalesce((select jsonb_agg(jsonb_build_object('id', point.id, 'category', point.category,
                          'item_name', point.item_name, 'status', point.status, 'defect_notes', point.defect_notes)
                          order by point.category, point.created_at, point.item_name)
                        from public.pdi_checklist_items point where point.inspection_id = inspection.id), '[]'::jsonb))
            from public.pdi_inspections inspection
            where inspection.organization_id = case_row.organization_id and inspection.delivery_id = case_row.id),
    'slot', (select jsonb_build_object('id', slot.id, 'bay_id', slot.bay_id, 'bay_name', bay.name,
               'starts_at', slot.starts_at, 'ends_at', slot.ends_at, 'note', slot.note,
               'customer_informed_at', slot.customer_informed_at, 'informed_channel', slot.informed_channel,
               'informed_by_name', (select full_name from public.profiles where id = slot.informed_by))
             from public.delivery_slots slot join public.delivery_bays bay on bay.id = slot.bay_id
             where slot.delivery_case_id = case_row.id and slot.status = 'BOOKED'),
    'slot_history', coalesce((
      select jsonb_agg(jsonb_build_object('id', slot.id, 'bay_name', bay.name, 'starts_at', slot.starts_at,
        'status', slot.status, 'close_reason', slot.close_reason, 'closed_at', slot.closed_at) order by slot.created_at desc)
      from public.delivery_slots slot join public.delivery_bays bay on bay.id = slot.bay_id
      where slot.delivery_case_id = case_row.id and slot.status <> 'BOOKED'), '[]'::jsonb),
    'handover', jsonb_build_object(
      'delivered_at', case_row.delivered_at, 'delivered_by_name', (select full_name from public.profiles where id = case_row.delivered_by),
      'odometer_km', case_row.odometer_km, 'fuel_level', case_row.fuel_level, 'keys_handed', case_row.keys_handed,
      'walkaround_done', case_row.walkaround_done, 'app_setup_done', case_row.app_setup_done,
      'first_service_due', case_row.first_service_due, 'received_by_name', case_row.received_by_name,
      'handed_documents', to_jsonb(case_row.handed_documents), 'gate_pass_number', case_row.gate_pass_number,
      'signature_file_id', case_row.signature_file_id,
      'signature_file_name', (select original_file_name from public.object_files where id = case_row.signature_file_id),
      'photos', coalesce((select jsonb_agg(jsonb_build_object('id', file_row.id, 'name', file_row.original_file_name,
                           'mime_type', file_row.mime_type))
                         from public.object_files file_row where file_row.id = any(case_row.photo_file_ids)
                           and file_row.deleted_at is null), '[]'::jsonb)),
    'feedback', (select jsonb_build_object('id', feedback.id, 'status', feedback.status, 'rating', feedback.rating)
                 from public.feedback_requests feedback where feedback.delivery_case_id = case_row.id limit 1),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object('id', event_row.id, 'event', event_row.event,
        'from_status', event_row.from_status, 'to_status', event_row.to_status,
        'note', case when not include_override and event_row.event = 'payment_override' then null else event_row.note end,
        'metadata', event_row.metadata,
        'created_at', event_row.created_at, 'actor_name', actor_row.full_name)
        order by event_row.created_at desc, event_row.id)
      from public.delivery_case_events event_row
      left join public.profiles actor_row on actor_row.id = event_row.actor_id
      where event_row.delivery_case_id = case_row.id
    ), '[]'::jsonb)
  )
  from public.delivery_cases case_row
  join public.bookings booking_row on booking_row.id = case_row.booking_id
  join public.customers customer_row on customer_row.id = case_row.customer_id
  join public.branches branch_row on branch_row.id = case_row.branch_id
  left join public.profiles assignee_row on assignee_row.id = case_row.assigned_user_id
  left join public.profiles consultant_row on consultant_row.id = booking_row.assigned_user_id
  where case_row.id = target_case_id;
$$;
revoke all on function app_private.delivery_case_json(uuid, boolean) from public, anon, authenticated;

create or replace function public.get_delivery_case_detail(target_case_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.view');
  case_row public.delivery_cases%rowtype;
  lead boolean := app_private.is_delivery_lead(organization);
  can_manage boolean := app_private.has_permission(organization, 'delivery.manage');
begin
  select * into case_row from public.delivery_cases
  where id = target_case_id and organization_id = organization and deleted_at is null;
  if not found or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'DELIVERY_CASE_NOT_FOUND';
  end if;
  return app_private.delivery_case_json(case_row.id, lead) || jsonb_build_object(
    'bays', coalesce((select jsonb_agg(jsonb_build_object('id', bay.id, 'name', bay.name) order by bay.sort_order, bay.name)
                      from public.delivery_bays bay
                      where bay.organization_id = organization and bay.branch_id = case_row.branch_id
                        and bay.deleted_at is null and bay.active), '[]'::jsonb),
    'settings', (select jsonb_build_object('slot_minutes', s.slot_minutes, 'day_start', s.day_start,
                   'day_end', s.day_end, 'days_ahead', s.days_ahead)
                 from public.delivery_settings s where s.organization_id = organization),
    'permissions', jsonb_build_object(
      'is_lead', lead,
      'can_work', can_manage and (lead or coalesce(case_row.assigned_user_id = auth.uid(), false)),
      'can_take', can_manage and case_row.assigned_user_id is null and case_row.status in ('WAITING', 'PREPARING', 'READY'),
      'can_upload', app_private.has_permission(organization, 'document.upload'),
      'can_download', app_private.has_permission(organization, 'document.download')));
end;
$$;
revoke all on function public.get_delivery_case_detail(uuid) from public, anon;
grant execute on function public.get_delivery_case_detail(uuid) to authenticated;

-- People a case can be given to: active Delivery Managers and Executives covering its branch.
create or replace function public.get_delivery_assignees(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.view');
  scope_branch_ids uuid[] := app_private.delivery_branch_ids(organization);
begin
  if target_branch_id is not null and not target_branch_id = any(scope_branch_ids) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', profile_row.id, 'name', profile_row.full_name,
      'role', (select role_row.name from public.user_role_assignments assignment_row
               join public.roles role_row on role_row.id = assignment_row.role_id
               where assignment_row.user_id = profile_row.id and assignment_row.active
                 and role_row.role_key in ('delivery_manager', 'delivery_executive') limit 1),
      'open_cases', (select count(*) from public.delivery_cases case_row
                     where case_row.organization_id = organization and case_row.assigned_user_id = profile_row.id
                       and case_row.deleted_at is null and case_row.branch_id = any(scope_branch_ids)
                       and case_row.status in ('WAITING', 'PREPARING', 'READY')))
      order by profile_row.full_name)
    from public.profiles profile_row
    where profile_row.id in (
      select person from public.branches branch_row,
        lateral app_private.delivery_desk_users(organization, branch_row.id) person
      where branch_row.id = any(case when target_branch_id is null then scope_branch_ids else array[target_branch_id] end))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_delivery_assignees(uuid) from public, anon;
grant execute on function public.get_delivery_assignees(uuid) to authenticated;

-- ------------------------------------------------------------------ planner
-- Bays of one branch with their booked and used slots from target_from_date for target_days days,
-- and the open cases of that branch without a slot (to book).
create or replace function public.get_delivery_planner(
  target_branch_id uuid default null,
  target_from_date date default null,
  target_days integer default 1,
  target_timezone text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.view');
  scope_branch_ids uuid[] := app_private.delivery_branch_ids(organization);
  branch uuid := target_branch_id;
  from_date date;
  period_from timestamptz;
  period_to timestamptz;
begin
  if target_days not in (1, 7) then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_QUERY';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  if branch is null then
    select id into branch from public.branches where id = any(scope_branch_ids) order by name limit 1;
  elsif not branch = any(scope_branch_ids) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  perform app_private.ensure_delivery_defaults(organization);
  from_date := coalesce(target_from_date, (now() at time zone target_timezone)::date);
  period_from := from_date::timestamp at time zone target_timezone;
  period_to := (from_date + target_days)::timestamp at time zone target_timezone;
  return jsonb_build_object(
    'branch_id', branch,
    'from_date', from_date, 'days', target_days,
    'is_lead', app_private.is_delivery_lead(organization),
    'can_manage', app_private.has_permission(organization, 'delivery.manage'),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(scope_branch_ids)), '[]'::jsonb),
    'settings', (select jsonb_build_object('slot_minutes', s.slot_minutes, 'day_start', s.day_start,
                   'day_end', s.day_end, 'days_ahead', s.days_ahead)
                 from public.delivery_settings s where s.organization_id = organization),
    'bays', coalesce((select jsonb_agg(jsonb_build_object('id', bay.id, 'name', bay.name) order by bay.sort_order, bay.name)
                      from public.delivery_bays bay
                      where bay.organization_id = organization and bay.branch_id = branch
                        and bay.deleted_at is null and bay.active), '[]'::jsonb),
    'slots', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', slot.id, 'bay_id', slot.bay_id, 'case_id', case_row.id, 'case_version', case_row.version,
        'starts_at', slot.starts_at, 'ends_at', slot.ends_at, 'status', slot.status,
        'case_status', case_row.status, 'customer_name', customer_row.full_name,
        'booking_number', booking_row.booking_number,
        'vehicle', app_private.delivery_vehicle_label(booking_row.variant_id),
        'assigned_user_name', (select full_name from public.profiles where id = case_row.assigned_user_id),
        'ready', case when case_row.status = 'DELIVERED' then true
                      else coalesce((app_private.delivery_readiness(case_row)->>'ready')::boolean, false) end,
        'customer_informed', slot.customer_informed_at is not null) order by slot.starts_at)
      from public.delivery_slots slot
      join public.delivery_cases case_row on case_row.id = slot.delivery_case_id
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      where slot.organization_id = organization and slot.branch_id = branch
        and slot.status in ('BOOKED', 'USED') and slot.starts_at < period_to and slot.ends_at > period_from), '[]'::jsonb),
    'unslotted', coalesce((
      select jsonb_agg(item order by item->>'sort')
      from (
        select jsonb_build_object('case_id', case_row.id, 'version', case_row.version, 'status', case_row.status,
          'customer_name', customer_row.full_name, 'booking_number', booking_row.booking_number,
          'vehicle', app_private.delivery_vehicle_label(booking_row.variant_id),
          'promised_date', case_row.promised_date,
          'assigned_user_name', (select full_name from public.profiles where id = case_row.assigned_user_id),
          'sort', (case_row.status <> 'READY')::int || coalesce(to_char(case_row.promised_date, 'YYYYMMDD'), '99999999')) as item
        from public.delivery_cases case_row
        join public.bookings booking_row on booking_row.id = case_row.booking_id
        join public.customers customer_row on customer_row.id = case_row.customer_id
        where case_row.organization_id = organization and case_row.branch_id = branch and case_row.deleted_at is null
          and case_row.status in ('PREPARING', 'READY')
          and not exists (select 1 from public.delivery_slots slot where slot.delivery_case_id = case_row.id and slot.status = 'BOOKED')
        order by (case_row.status <> 'READY'), case_row.promised_date nulls last
        limit 40) unslotted_rows), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_delivery_planner(uuid, date, integer, text) from public, anon;
grant execute on function public.get_delivery_planner(uuid, date, integer, text) to authenticated;

create or replace function public.get_delivery_settings()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.view');
  scope_branch_ids uuid[] := app_private.delivery_branch_ids(organization);
begin
  perform app_private.ensure_delivery_defaults(organization);
  return jsonb_build_object(
    'is_lead', app_private.is_delivery_lead(organization),
    'settings', (select jsonb_build_object('slot_minutes', s.slot_minutes, 'day_start', s.day_start,
                   'day_end', s.day_end, 'days_ahead', s.days_ahead, 'version', s.version)
                 from public.delivery_settings s where s.organization_id = organization),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name,
        'bays', coalesce((select jsonb_agg(jsonb_build_object('id', bay.id, 'name', bay.name, 'active', bay.active,
                            'sort_order', bay.sort_order, 'version', bay.version,
                            'upcoming', (select count(*) from public.delivery_slots slot
                                         where slot.bay_id = bay.id and slot.status = 'BOOKED' and slot.starts_at >= now()))
                            order by bay.sort_order, bay.name)
                          from public.delivery_bays bay
                          where bay.organization_id = organization and bay.branch_id = branch_row.id
                            and bay.deleted_at is null), '[]'::jsonb)) order by branch_row.name)
      from public.branches branch_row where branch_row.id = any(scope_branch_ids)), '[]'::jsonb));
end;
$$;
revoke all on function public.get_delivery_settings() from public, anon;
grant execute on function public.get_delivery_settings() to authenticated;

-- ------------------------------------------------------------------ dashboard
create or replace function public.get_delivery_dashboard(
  target_from_date date default null,
  target_to_date date default null,
  target_branch_id uuid default null,
  target_timezone text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.view');
  lead boolean := app_private.is_delivery_lead(organization);
  scope_branch_ids uuid[] := app_private.delivery_branch_ids(organization);
  from_date date;
  to_date date;
  period_from timestamptz;
  period_to timestamptz;
  today date;
  result jsonb;
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  today := (now() at time zone target_timezone)::date;
  from_date := coalesce(target_from_date, date_trunc('month', now() at time zone target_timezone)::date);
  to_date := coalesce(target_to_date, today);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_PERIOD';
  end if;
  period_from := from_date::timestamp at time zone target_timezone;
  period_to := (to_date + 1)::timestamp at time zone target_timezone;

  with cases as materialized (
    select case_row.id, case_row.status, case_row.assigned_user_id, case_row.promised_date, case_row.created_at,
      case_row.ready_at, case_row.delivered_at, case_row.payment_override_at, case_row.payment_override_reason,
      case_row.next_followup_at,
      booking_row.booking_number, booking_row.created_at as booked_at, customer_row.full_name as customer_name,
      slot.starts_at as slot_start, bay.name as bay_name,
      case when case_row.status in ('WAITING', 'PREPARING', 'READY') then app_private.delivery_readiness(case_row) end as readiness,
      case_row as case_record
    from public.delivery_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    join public.customers customer_row on customer_row.id = case_row.customer_id
    left join public.delivery_slots slot on slot.delivery_case_id = case_row.id and slot.status = 'BOOKED'
    left join public.delivery_bays bay on bay.id = slot.bay_id
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(scope_branch_ids)
  ), live_cases as materialized (
    select cases.*, app_private.delivery_case_attention(cases.case_record, cases.readiness, cases.slot_start, target_timezone) as attention,
      coalesce((cases.readiness->>'ready')::boolean, false) as is_ready,
      (cases.slot_start at time zone target_timezone)::date as slot_day
    from cases where cases.status in ('WAITING', 'PREPARING', 'READY')
  ), delivered as materialized (
    select * from cases where status = 'DELIVERED' and delivered_at >= period_from and delivered_at < period_to
  ), period_cases as materialized (
    select * from cases where created_at >= period_from and created_at < period_to
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'is_lead', lead,
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(app_private.delivery_branch_ids(organization))), '[]'::jsonb),
    'kpis', jsonb_build_object(
      'open', (select count(*) from live_cases),
      'mine_open', (select count(*) from live_cases where assigned_user_id = auth.uid()),
      'unassigned', (select count(*) from live_cases where assigned_user_id is null),
      'today', (select count(*) from live_cases where slot_day = today)
               + (select count(*) from cases where status = 'DELIVERED' and (delivered_at at time zone target_timezone)::date = today),
      'today_delivered', (select count(*) from cases where status = 'DELIVERED' and (delivered_at at time zone target_timezone)::date = today),
      'tomorrow', (select count(*) from live_cases where slot_day = today + 1),
      'this_week', (select count(*) from live_cases where slot_day between today and today + 6),
      'ready', (select count(*) from live_cases where status = 'READY'),
      'ready_no_slot', (select count(*) from live_cases where status = 'READY' and slot_start is null),
      'waiting', (select count(*) from live_cases where not is_ready),
      'overdue', (select count(*) from live_cases where promised_date < today),
      'needs_action', (select count(*) from live_cases where attention is not null),
      'delivered_count', (select count(*) from delivered),
      'on_time_pct', (select case when count(*) filter (where promised_date is not null) = 0 then null
                                  else round(100.0 * count(*) filter (where promised_date is not null
                                         and (delivered_at at time zone target_timezone)::date <= promised_date)
                                       / count(*) filter (where promised_date is not null)) end from delivered),
      'avg_days_to_deliver', (select round(avg(extract(epoch from delivered_at - booked_at) / 86400)::numeric, 1) from delivered),
      'avg_days_ready_to_delivered', (select round(avg(extract(epoch from delivered_at - ready_at) / 86400)::numeric, 1)
                                      from delivered where ready_at is not null and ready_at <= delivered_at)),
    'blocked_by', (select jsonb_build_object(
        'CAR', count(*) filter (where readiness->'blocked_by' ? 'CAR'),
        'FINANCE', count(*) filter (where readiness->'blocked_by' ? 'FINANCE'),
        'INSURANCE', count(*) filter (where readiness->'blocked_by' ? 'INSURANCE'),
        'REGISTRATION', count(*) filter (where readiness->'blocked_by' ? 'REGISTRATION'),
        'PAYMENT', count(*) filter (where readiness->'blocked_by' ? 'PAYMENT'),
        'ACCESSORIES', count(*) filter (where readiness->'blocked_by' ? 'ACCESSORIES'),
        'PDI', count(*) filter (where readiness->'blocked_by' ? 'PDI'),
        'PREPARATION', count(*) filter (where readiness->'blocked_by' ? 'PREPARATION'),
        'DOCUMENTS', count(*) filter (where readiness->'blocked_by' ? 'DOCUMENTS'))
      from live_cases),
    'attention', coalesce((
      select jsonb_agg(item order by item ->> 'sort')
      from (
        select jsonb_build_object('id', live_cases.id, 'case_number', 'DLV-' || live_cases.booking_number,
          'customer_name', live_cases.customer_name, 'status', live_cases.status,
          'reason', live_cases.attention, 'assigned_user_name', (select full_name from public.profiles where id = live_cases.assigned_user_id),
          'slot_start', live_cases.slot_start, 'promised_date', live_cases.promised_date,
          'sort', coalesce(to_char(live_cases.slot_start at time zone target_timezone, 'YYYYMMDDHH24MI'),
                           to_char(live_cases.promised_date, 'YYYYMMDD') || '9999', '999999999999') || live_cases.id) as item
        from live_cases
        where live_cases.attention is not null
          and (lead or live_cases.assigned_user_id = auth.uid() or live_cases.assigned_user_id is null)
        order by coalesce(live_cases.slot_start, live_cases.promised_date::timestamptz) nulls last, live_cases.created_at
        limit 8) attention_rows), '[]'::jsonb),
    'upcoming', coalesce((
      select jsonb_agg(jsonb_build_object('id', live_cases.id, 'case_number', 'DLV-' || live_cases.booking_number,
          'customer_name', live_cases.customer_name, 'slot_start', live_cases.slot_start, 'bay_name', live_cases.bay_name,
          'ready', live_cases.is_ready,
          'assigned_user_name', (select full_name from public.profiles where id = live_cases.assigned_user_id))
        order by live_cases.slot_start)
      from live_cases where live_cases.slot_day between today and today + 1), '[]'::jsonb),
    'funnel', jsonb_build_array(
      jsonb_build_object('stage', 'Booked', 'value', (select count(*) from period_cases where status <> 'CANCELLED')),
      jsonb_build_object('stage', 'Car allocated', 'value', (select count(*) from period_cases
         where status = 'DELIVERED' or (status <> 'CANCELLED' and not coalesce(readiness->'blocked_by' ? 'CAR', true)))),
      jsonb_build_object('stage', 'Insured', 'value', (select count(*) from period_cases
         where status = 'DELIVERED' or (status <> 'CANCELLED' and not coalesce(readiness->'blocked_by' ? 'INSURANCE', true)))),
      jsonb_build_object('stage', 'Registered', 'value', (select count(*) from period_cases
         where status = 'DELIVERED' or (status <> 'CANCELLED' and not coalesce(readiness->'blocked_by' ? 'REGISTRATION', true)))),
      jsonb_build_object('stage', 'Paid', 'value', (select count(*) from period_cases
         where status = 'DELIVERED' or (status <> 'CANCELLED' and not coalesce(readiness->'blocked_by' ? 'PAYMENT', true)))),
      jsonb_build_object('stage', 'Ready', 'value', (select count(*) from period_cases where status in ('READY', 'DELIVERED'))),
      jsonb_build_object('stage', 'Delivered', 'value', (select count(*) from period_cases where status = 'DELIVERED'))),
    'status_counts', (select coalesce(jsonb_object_agg(status, total), '{}'::jsonb)
                      from (select status, count(*) as total from cases group by status) counts),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', day, 'booked', booked, 'ready', ready_count, 'delivered', delivered_count)
                       order by day)
      from (
        select days.day::date as day,
          (select count(*) from period_cases where (created_at at time zone target_timezone)::date = days.day::date) as booked,
          (select count(*) from cases where ready_at is not null
             and (ready_at at time zone target_timezone)::date = days.day::date) as ready_count,
          (select count(*) from delivered where (delivered_at at time zone target_timezone)::date = days.day::date) as delivered_count
        from generate_series(from_date, to_date, interval '1 day') as days(day)) daily_rows), '[]'::jsonb),
    'team', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', person, 'name', (select full_name from public.profiles where id = person),
        'open', (select count(*) from live_cases where assigned_user_id = person),
        'needs_action', (select count(*) from live_cases where assigned_user_id = person and attention is not null),
        'delivered', (select count(*) from delivered where assigned_user_id = person))
        order by (select full_name from public.profiles where id = person))
      from (select distinct person from public.branches branch_row,
              lateral app_private.delivery_desk_users(organization, branch_row.id) person
            where branch_row.id = any(scope_branch_ids)) people), '[]'::jsonb) end,
    'overrides', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('id', id, 'case_number', 'DLV-' || booking_number, 'customer_name', customer_name,
        'at', payment_override_at, 'reason', payment_override_reason, 'status', status) order by payment_override_at desc)
      from (select * from cases where payment_override_at >= period_from and payment_override_at < period_to
            order by payment_override_at desc limit 10) override_rows), '[]'::jsonb) end,
    'feedback', (select jsonb_build_object('requested', count(*), 'completed', count(*) filter (where feedback.status = 'COMPLETED'),
                   'average', round(avg(feedback.rating) filter (where feedback.status = 'COMPLETED')::numeric, 1))
                 from public.feedback_requests feedback
                 where feedback.delivery_case_id in (select id from delivered))
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_delivery_dashboard(date, date, uuid, text) from public, anon;
grant execute on function public.get_delivery_dashboard(date, date, uuid, text) to authenticated;
