-- Insurance desk work (owner plan 2026-12-15). Every change goes through these functions:
-- insurance.manage, the case's branch, and -- for anyone below Insurance Manager -- the case must
-- be theirs. A stale version is refused with PT409. Each change is written to the case timeline
-- and audit_logs; the steps a customer cares about also reach the Customer 360 timeline and the
-- booking's Sales Consultant.
--
--   update_insurance_case_work     take / release / assign / note / follow-up / priority / reopen
--   assign_insurance_cases         bulk assign (Insurance Manager)
--   update_insurance_case_details  buyer type, KYC reference, NCB, chassis and engine
--   save_insurance_quote           a quote from one insurer (several per case); withdraw
--   choose_insurance_quote         the quote the customer takes -> Customer accepted
--   update_insurance_covers        covers chosen, Customer Option Form and CIS
--   set_insurance_document         attach / seen in person / verify / reject / reset / waive
--   add_insurance_document         an extra document the insurer asked for
--   submit_insurance_proposal      proposal sent with payment -> Proposal submitted
--   issue_insurance_policy         policy number, dates, premium, file -> Policy issued (insured)
--   set_insurance_own_policy       the customer's own policy: start / save / verify / undo
--   save_insurance_endorsement     request / done / cancel (bank added, corrections)
--   record_insurance_payout        payout from the insurer (Insurance Manager)
--   close_insurance_case           cancelled, always with a reason
--   log_insurance_customer_message quotes, documents list or policy sent to the customer
--   save_insurance_insurer, save_insurance_document_type, save_insurance_cover_option,
--   save_insurance_settings        desk settings (Insurance Manager)

-- ------------------------------------------------------------------ shared
create or replace function app_private.lock_insurance_case(
  target_case_id uuid, expected_version bigint, organization uuid, require_owner boolean default true
)
returns public.insurance_cases
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.insurance_cases%rowtype;
begin
  select * into case_row from public.insurance_cases
  where id = target_case_id and organization_id = organization and deleted_at is null for update;
  if not found or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'INSURANCE_CASE_NOT_FOUND';
  end if;
  if expected_version is not null and case_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'INSURANCE_CASE_VERSION_CONFLICT';
  end if;
  if require_owner and not app_private.is_insurance_lead(organization)
     and case_row.assigned_user_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'INSURANCE_CASE_NOT_YOURS';
  end if;
  return case_row;
end;
$$;
revoke all on function app_private.lock_insurance_case(uuid, bigint, uuid, boolean) from public, anon, authenticated;

create or replace function app_private.require_insurance_case_open(case_row public.insurance_cases)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if case_row.status = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'INSURANCE_CASE_CLOSED';
  end if;
end;
$$;

-- Quote, covers and proposal work stops once the car is insured.
create or replace function app_private.require_insurance_not_insured(case_row public.insurance_cases)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if case_row.status = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'INSURANCE_CASE_CLOSED';
  end if;
  if case_row.status in ('POLICY_ISSUED', 'OWN_POLICY') then
    raise exception using errcode = '23514', message = 'INSURANCE_ALREADY_INSURED';
  end if;
end;
$$;

create or replace function app_private.insurance_audit(
  case_row public.insurance_cases, target_action text, target_metadata jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (case_row.organization_id, auth.uid(), 'insurance_case.' || target_action, 'insurance_case',
    case_row.id::text, case_row.branch_id, coalesce(target_metadata, '{}'::jsonb));
$$;
revoke all on function app_private.insurance_audit(public.insurance_cases, text, jsonb) from public, anon, authenticated;

-- A step the customer's history should show, plus a note to the booking's Sales Consultant.
create or replace function app_private.insurance_customer_step(
  case_row public.insurance_cases, target_stage text, target_title text, target_body text, notify_consultant boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  booking_row public.bookings%rowtype;
begin
  select * into booking_row from public.bookings where id = case_row.booking_id;
  insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
  values (case_row.organization_id, case_row.customer_id, booking_row.lead_id, 'INSURANCE_' || target_stage,
    auth.uid(), jsonb_build_object('insurance_case_id', case_row.id, 'booking_id', booking_row.id,
      'booking_number', booking_row.booking_number, 'title', target_title, 'detail', target_body));
  if notify_consultant and booking_row.assigned_user_id is not null then
    insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type,
      resource_id, dedupe_key)
    select case_row.organization_id, booking_row.assigned_user_id, 'insurance.' || lower(target_stage), target_title,
      target_body, case when booking_row.lead_id is not null then 'lead' end, booking_row.lead_id,
      'insurance:' || case_row.id || ':' || lower(target_stage) || ':' || case_row.version
    from public.profiles profile_row
    where profile_row.id = booking_row.assigned_user_id and profile_row.active and profile_row.deleted_at is null
      and profile_row.id is distinct from auth.uid()
    on conflict do nothing;
  end if;
end;
$$;
revoke all on function app_private.insurance_customer_step(public.insurance_cases, text, text, text, boolean) from public, anon, authenticated;

create or replace function app_private.insurance_case_result(target_case_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', id, 'status', status, 'version', version, 'assigned_user_id', assigned_user_id)
  from public.insurance_cases where id = target_case_id;
$$;
revoke all on function app_private.insurance_case_result(uuid) from public, anon, authenticated;

create or replace function app_private.insurance_booking_number(case_row public.insurance_cases)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select booking_number from public.bookings where id = case_row.booking_id;
$$;
revoke all on function app_private.insurance_booking_number(public.insurance_cases) from public, anon, authenticated;

-- A file the caller attaches to the case must have been uploaded for this case.
create or replace function app_private.require_insurance_file(case_row public.insurance_cases, target_file_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if target_file_id is not null and not exists (
    select 1 from public.object_files file_row
    where file_row.id = target_file_id and file_row.organization_id = case_row.organization_id
      and file_row.resource_type = 'insurance_case' and file_row.resource_id = case_row.id
      and file_row.deleted_at is null) then
    raise exception using errcode = '22023', message = 'INSURANCE_FILE_INVALID';
  end if;
end;
$$;
revoke all on function app_private.require_insurance_file(public.insurance_cases, uuid) from public, anon, authenticated;

-- ------------------------------------------------------------------ work on the case
create or replace function public.update_insurance_case_work(
  target_case_id uuid,
  expected_version bigint,
  target_action text,
  target_note text default null,
  target_assignee uuid default null,
  target_followup_at timestamptz default null,
  target_priority text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  lead boolean := app_private.is_insurance_lead(organization);
  case_row public.insurance_cases%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  event_name text;
  assignee_name text;
begin
  if target_action not in ('TAKE', 'RELEASE', 'ASSIGN', 'NOTE', 'FOLLOWUP', 'PRIORITY', 'REOPEN')
     or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_ACTION';
  end if;
  case_row := app_private.lock_insurance_case(target_case_id, expected_version, organization,
    target_action in ('NOTE', 'FOLLOWUP', 'PRIORITY'));

  if target_action = 'TAKE' then
    perform app_private.require_insurance_case_open(case_row);
    if case_row.assigned_user_id is not null and case_row.assigned_user_id <> auth.uid() then
      raise exception using errcode = 'PT409', message = 'INSURANCE_CASE_ALREADY_TAKEN';
    end if;
    update public.insurance_cases set assigned_user_id = auth.uid(), claimed_at = now(),
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'taken';
  elsif target_action = 'RELEASE' then
    if case_row.assigned_user_id is distinct from auth.uid() and not lead then
      raise exception using errcode = '42501', message = 'INSURANCE_CASE_NOT_YOURS';
    end if;
    perform app_private.require_insurance_case_open(case_row);
    update public.insurance_cases set assigned_user_id = null, claimed_at = null,
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'released';
  elsif target_action = 'ASSIGN' then
    if not lead then
      raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
    end if;
    perform app_private.require_insurance_case_open(case_row);
    if target_assignee is null or not exists (
      select 1 from app_private.insurance_desk_users(organization, case_row.branch_id) person where person = target_assignee) then
      raise exception using errcode = '22023', message = 'INSURANCE_ASSIGNEE_INVALID';
    end if;
    update public.insurance_cases set assigned_user_id = target_assignee, claimed_at = now(),
      version = version + 1, updated_at = now() where id = case_row.id;
    select full_name into assignee_name from public.profiles where id = target_assignee;
    note := coalesce(note || ' · ', '') || 'to ' || assignee_name;
    event_name := 'assigned';
    perform app_private.notify_insurance(case_row, array[target_assignee], 'assigned',
      'Insurance case assigned to you',
      'INS-' || app_private.insurance_booking_number(case_row)
        || ' is now yours' || coalesce(': ' || nullif(btrim(target_note), ''), '.'),
      'assigned:' || (case_row.version + 1));
  elsif target_action = 'FOLLOWUP' then
    if target_followup_at is not null and (target_followup_at < now() - interval '1 day' or target_followup_at > now() + interval '180 days') then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_FOLLOWUP';
    end if;
    update public.insurance_cases set next_followup_at = target_followup_at, followup_note = note,
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := case when target_followup_at is null then 'followup_cleared' else 'followup_set' end;
  elsif target_action = 'PRIORITY' then
    if target_priority is null or target_priority not in ('LOW', 'NORMAL', 'HIGH', 'URGENT') then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_ACTION';
    end if;
    update public.insurance_cases set priority = target_priority, version = version + 1, updated_at = now()
    where id = case_row.id;
    event_name := 'priority';
    note := coalesce(note || ' · ', '') || initcap(lower(target_priority));
  elsif target_action = 'REOPEN' then
    if not lead then
      raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
    end if;
    if case_row.status <> 'CANCELLED' then
      raise exception using errcode = '23514', message = 'INSURANCE_CASE_NOT_CLOSED';
    end if;
    if note is null then
      raise exception using errcode = '22023', message = 'INSURANCE_REASON_REQUIRED';
    end if;
    update public.insurance_cases set status = case when chosen_quote_id is not null then 'CUSTOMER_ACCEPTED'
                                                    when exists (select 1 from public.insurance_quotes q
                                                                 where q.insurance_case_id = case_row.id and q.status = 'ACTIVE')
                                                      then 'QUOTE_SHARED' else 'QUOTE_PENDING' end,
      close_reason = null, closed_at = null, closed_by = null, version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.sync_insurance_case_checklist(case_row.id);
    event_name := 'reopened';
  else
    if note is null then
      raise exception using errcode = '22023', message = 'INSURANCE_NOTE_REQUIRED';
    end if;
    update public.insurance_cases set version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'note';
  end if;

  perform app_private.log_insurance_event(case_row, event_name, case_row.status,
    (select status from public.insurance_cases where id = case_row.id), note,
    jsonb_build_object('followup_at', target_followup_at, 'assignee', target_assignee));
  perform app_private.insurance_audit(case_row, event_name, jsonb_build_object('note', note,
    'assignee', target_assignee, 'followup_at', target_followup_at, 'priority', target_priority));
  return app_private.insurance_case_result(case_row.id);
end;
$$;
revoke all on function public.update_insurance_case_work(uuid, bigint, text, text, uuid, timestamptz, text) from public, anon;
grant execute on function public.update_insurance_case_work(uuid, bigint, text, text, uuid, timestamptz, text) to authenticated;

create or replace function public.assign_insurance_cases(target_case_ids uuid[], target_assignee uuid, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  target uuid;
  case_row public.insurance_cases%rowtype;
  assigned integer := 0;
  skipped integer := 0;
begin
  if not app_private.is_insurance_lead(organization) then
    raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
  end if;
  if target_case_ids is null or cardinality(target_case_ids) = 0 or cardinality(target_case_ids) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_ACTION';
  end if;
  foreach target in array target_case_ids loop
    select * into case_row from public.insurance_cases
    where id = target and organization_id = organization and deleted_at is null for update;
    if not found or not app_private.can_access_branch(organization, case_row.branch_id)
       or case_row.status = 'CANCELLED'
       or not exists (select 1 from app_private.insurance_desk_users(organization, case_row.branch_id) person
                      where person = target_assignee) then
      skipped := skipped + 1;
      continue;
    end if;
    perform public.update_insurance_case_work(case_row.id, case_row.version, 'ASSIGN', target_note, target_assignee);
    assigned := assigned + 1;
  end loop;
  return jsonb_build_object('assigned', assigned, 'skipped', skipped);
end;
$$;
revoke all on function public.assign_insurance_cases(uuid[], uuid, text) from public, anon;
grant execute on function public.assign_insurance_cases(uuid[], uuid, text) to authenticated;

-- ------------------------------------------------------------------ buyer, KYC, NCB, car
create or replace function public.update_insurance_case_details(target_case_id uuid, expected_version bigint, target_details jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  details jsonb := coalesce(target_details, '{}'::jsonb);
  checklist_changed boolean;
begin
  if jsonb_typeof(details) <> 'object' then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_DETAILS';
  end if;
  case_row := app_private.lock_insurance_case(target_case_id, expected_version, organization);
  perform app_private.require_insurance_case_open(case_row);
  begin
    update public.insurance_cases set
      buyer_type = coalesce(details ->> 'buyer_type', buyer_type),
      kyc_reference = case when details ? 'kyc_reference' then nullif(btrim(details ->> 'kyc_reference'), '') else kyc_reference end,
      ncb_source = coalesce(details ->> 'ncb_source', ncb_source),
      ncb_percent = case when details ? 'ncb_percent' then (nullif(details ->> 'ncb_percent', ''))::numeric else ncb_percent end,
      previous_insurer = case when details ? 'previous_insurer' then nullif(btrim(details ->> 'previous_insurer'), '') else previous_insurer end,
      previous_policy_number = case when details ? 'previous_policy_number' then nullif(btrim(details ->> 'previous_policy_number'), '') else previous_policy_number end,
      chassis_number = case when details ? 'chassis_number' then nullif(upper(btrim(details ->> 'chassis_number')), '') else chassis_number end,
      engine_number = case when details ? 'engine_number' then nullif(upper(btrim(details ->> 'engine_number')), '') else engine_number end,
      version = version + 1, updated_at = now()
    where id = case_row.id;
  exception
    when check_violation or invalid_text_representation or numeric_value_out_of_range then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_DETAILS';
  end;
  -- No NCB source means no NCB.
  update public.insurance_cases set ncb_percent = null, previous_insurer = null, previous_policy_number = null
  where id = case_row.id and ncb_source = 'NONE' and (ncb_percent is not null or previous_insurer is not null);

  select (c.buyer_type <> case_row.buyer_type or c.ncb_source <> case_row.ncb_source) into checklist_changed
  from public.insurance_cases c where c.id = case_row.id;
  if checklist_changed and case_row.status not in ('POLICY_ISSUED', 'OWN_POLICY') then
    perform app_private.sync_insurance_case_checklist(case_row.id);
  end if;
  perform app_private.log_insurance_event(case_row, 'details_updated', case_row.status, case_row.status, null,
    details - 'kyc_reference');
  perform app_private.insurance_audit(case_row, 'details_updated', details);
  return app_private.insurance_case_result(case_row.id);
end;
$$;
revoke all on function public.update_insurance_case_details(uuid, bigint, jsonb) from public, anon;
grant execute on function public.update_insurance_case_details(uuid, bigint, jsonb) to authenticated;

-- ------------------------------------------------------------------ quotes
-- target_action SAVE (new when target_quote_id is null) or WITHDRAW. The total is worked out here:
-- OD + TP + PA + add-ons - discount + GST, so the desk and the customer always see the same sum.
create or replace function public.save_insurance_quote(
  target_case_id uuid, target_quote_id uuid, expected_version bigint, target_action text, target_quote jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  quote_row public.insurance_quotes%rowtype;
  quote jsonb := coalesce(target_quote, '{}'::jsonb);
  insurer_row public.insurance_insurers%rowtype;
  quote_addons jsonb;
  addon_total numeric;
  od numeric; tp numeric; pa numeric; discount numeric; gst numeric;
  saved uuid;
begin
  if target_action not in ('SAVE', 'WITHDRAW') then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_QUOTE';
  end if;
  case_row := app_private.lock_insurance_case(target_case_id, null, organization);
  perform app_private.require_insurance_not_insured(case_row);
  if case_row.own_policy then
    raise exception using errcode = '23514', message = 'INSURANCE_OWN_POLICY_CASE';
  end if;
  if target_quote_id is not null then
    select * into quote_row from public.insurance_quotes
    where id = target_quote_id and insurance_case_id = case_row.id for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'INSURANCE_QUOTE_NOT_FOUND';
    end if;
    if quote_row.version <> expected_version then
      raise exception using errcode = 'PT409', message = 'INSURANCE_QUOTE_VERSION_CONFLICT';
    end if;
  end if;

  if target_action = 'WITHDRAW' then
    if target_quote_id is null then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_QUOTE';
    end if;
    update public.insurance_quotes set status = 'WITHDRAWN', version = version + 1, updated_at = now()
    where id = quote_row.id;
    if case_row.chosen_quote_id = quote_row.id then
      update public.insurance_cases set chosen_quote_id = null, status = 'QUOTE_SHARED',
        version = version + 1, updated_at = now() where id = case_row.id;
    else
      update public.insurance_cases set version = version + 1, updated_at = now() where id = case_row.id;
    end if;
    perform app_private.log_insurance_event(case_row, 'quote_withdrawn', case_row.status,
      (select status from public.insurance_cases where id = case_row.id), quote_row.insurer_name);
    perform app_private.insurance_audit(case_row, 'quote_withdrawn', jsonb_build_object('quote_id', quote_row.id));
    return app_private.insurance_case_result(case_row.id) || jsonb_build_object('quote_id', quote_row.id);
  end if;

  select * into insurer_row from public.insurance_insurers
  where id = (nullif(quote ->> 'insurer_id', ''))::uuid and organization_id = organization
    and deleted_at is null and active;
  if not found then
    raise exception using errcode = '22023', message = 'INSURANCE_INSURER_INVALID';
  end if;
  begin
    quote_addons := coalesce(quote -> 'addons', '[]'::jsonb);
    if jsonb_typeof(quote_addons) <> 'array' or jsonb_array_length(quote_addons) > 20 or exists (
      select 1 from jsonb_array_elements(quote_addons) item
      where jsonb_typeof(item) <> 'object' or coalesce(item ->> 'code', '') = ''
        or not exists (select 1 from public.insurance_cover_options option_row
                       where option_row.organization_id = organization and option_row.kind = 'ADDON'
                         and option_row.code = item ->> 'code')
        or coalesce((nullif(item ->> 'premium', ''))::numeric, 0) < 0) then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_QUOTE';
    end if;
    quote_addons := coalesce((select jsonb_agg(jsonb_build_object('code', item ->> 'code',
                          'premium', coalesce((nullif(item ->> 'premium', ''))::numeric, 0)))
                        from jsonb_array_elements(quote_addons) item), '[]'::jsonb);
    addon_total := coalesce((select sum((item ->> 'premium')::numeric) from jsonb_array_elements(quote_addons) item), 0);
    od := coalesce((nullif(quote ->> 'od_premium', ''))::numeric, 0);
    tp := coalesce((nullif(quote ->> 'tp_premium', ''))::numeric, 0);
    pa := coalesce((nullif(quote ->> 'pa_premium', ''))::numeric, 0);
    discount := coalesce((nullif(quote ->> 'discount_amount', ''))::numeric, 0);
    gst := coalesce((nullif(quote ->> 'gst_amount', ''))::numeric, 0);
    if od + tp + pa + addon_total + gst - discount <= 0 or discount > od + addon_total then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_QUOTE';
    end if;
    if target_quote_id is null then
      insert into public.insurance_quotes (organization_id, insurance_case_id, insurer_id, insurer_name, quote_reference,
        idv, od_premium, tp_premium, pa_premium, addon_premium, addons, ncb_percent, discount_amount, gst_amount,
        total_premium, valid_until, created_by)
      values (organization, case_row.id, insurer_row.id, insurer_row.name, nullif(btrim(quote ->> 'quote_reference'), ''),
        (nullif(quote ->> 'idv', ''))::numeric, od, tp, pa, addon_total, quote_addons,
        coalesce((nullif(quote ->> 'ncb_percent', ''))::numeric, 0), discount, gst,
        od + tp + pa + addon_total + gst - discount, (nullif(quote ->> 'valid_until', ''))::date, auth.uid())
      returning id into saved;
    else
      if quote_row.status <> 'ACTIVE' then
        raise exception using errcode = '23514', message = 'INSURANCE_QUOTE_LOCKED';
      end if;
      update public.insurance_quotes set insurer_id = insurer_row.id, insurer_name = insurer_row.name,
        quote_reference = nullif(btrim(quote ->> 'quote_reference'), ''),
        idv = (nullif(quote ->> 'idv', ''))::numeric, od_premium = od, tp_premium = tp, pa_premium = pa,
        addon_premium = addon_total, addons = quote_addons,
        ncb_percent = coalesce((nullif(quote ->> 'ncb_percent', ''))::numeric, 0),
        discount_amount = discount, gst_amount = gst, total_premium = od + tp + pa + addon_total + gst - discount,
        valid_until = (nullif(quote ->> 'valid_until', ''))::date, version = version + 1, updated_at = now()
      where id = quote_row.id;
      saved := quote_row.id;
    end if;
  exception
    when check_violation or invalid_text_representation or numeric_value_out_of_range or datetime_field_overflow then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_QUOTE';
  end;
  update public.insurance_cases set version = version + 1, updated_at = now() where id = case_row.id;
  perform app_private.log_insurance_event(case_row,
    case when target_quote_id is null then 'quote_added' else 'quote_updated' end, case_row.status, case_row.status,
    insurer_row.name || ' · ₹' || to_char(od + tp + pa + addon_total + gst - discount, 'FM99,99,99,999'),
    jsonb_build_object('quote_id', saved));
  perform app_private.insurance_audit(case_row, 'quote_saved', jsonb_build_object('quote_id', saved,
    'insurer', insurer_row.name, 'total', od + tp + pa + addon_total + gst - discount));
  return app_private.insurance_case_result(case_row.id) || jsonb_build_object('quote_id', saved);
end;
$$;
revoke all on function public.save_insurance_quote(uuid, uuid, bigint, text, jsonb) from public, anon;
grant execute on function public.save_insurance_quote(uuid, uuid, bigint, text, jsonb) to authenticated;

-- The covers chosen must include every mandatory section (third-party liability by law).
create or replace function app_private.require_insurance_covers(organization uuid, target_covers text[])
returns text[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  covers text[] := array(select distinct unnest(coalesce(target_covers, '{}')));
begin
  if exists (select 1 from unnest(covers) code
             where not exists (select 1 from public.insurance_cover_options option_row
                               where option_row.organization_id = organization and option_row.code = code)) then
    raise exception using errcode = '22023', message = 'INSURANCE_COVER_INVALID';
  end if;
  if exists (select 1 from public.insurance_cover_options option_row
             where option_row.organization_id = organization and option_row.active and option_row.mandatory
               and not option_row.code = any(covers)) then
    raise exception using errcode = '22023', message = 'INSURANCE_MANDATORY_COVER_MISSING';
  end if;
  return covers;
end;
$$;
revoke all on function app_private.require_insurance_covers(uuid, text[]) from public, anon, authenticated;

create or replace function public.choose_insurance_quote(
  target_case_id uuid, expected_version bigint, target_quote_id uuid, target_covers text[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  quote_row public.insurance_quotes%rowtype;
  chosen_covers text[];
begin
  case_row := app_private.lock_insurance_case(target_case_id, expected_version, organization);
  perform app_private.require_insurance_not_insured(case_row);
  if case_row.status = 'PROPOSAL_SUBMITTED' then
    raise exception using errcode = '23514', message = 'INSURANCE_PROPOSAL_ALREADY_SUBMITTED';
  end if;
  select * into quote_row from public.insurance_quotes
  where id = target_quote_id and insurance_case_id = case_row.id and status in ('ACTIVE', 'CHOSEN') for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'INSURANCE_QUOTE_NOT_FOUND';
  end if;
  if quote_row.valid_until is not null and quote_row.valid_until < current_date then
    raise exception using errcode = '23514', message = 'INSURANCE_QUOTE_EXPIRED';
  end if;
  -- Covers: the ones sent, else the mandatory sections, the sections priced in the quote and its add-ons.
  chosen_covers := app_private.require_insurance_covers(organization, coalesce(target_covers,
    array(select option_row.code from public.insurance_cover_options option_row
          where option_row.organization_id = organization and option_row.active
            and (option_row.mandatory
                 or (option_row.code = 'SECTION_OD' and quote_row.od_premium > 0)
                 or (option_row.code = 'SECTION_PA' and quote_row.pa_premium > 0)))
    || array(select item ->> 'code' from jsonb_array_elements(quote_row.addons) item)));

  update public.insurance_quotes set status = 'ACTIVE', version = version + 1, updated_at = now()
  where insurance_case_id = case_row.id and status = 'CHOSEN' and id <> quote_row.id;
  update public.insurance_quotes set status = 'CHOSEN', version = version + 1, updated_at = now()
  where id = quote_row.id and status <> 'CHOSEN';
  update public.insurance_cases set status = 'CUSTOMER_ACCEPTED', chosen_quote_id = quote_row.id,
    insurer_id = quote_row.insurer_id, insurer = quote_row.insurer_name, covers = chosen_covers,
    idv = quote_row.idv, od_premium = quote_row.od_premium, tp_premium = quote_row.tp_premium,
    pa_premium = quote_row.pa_premium, addon_premium = quote_row.addon_premium, gst_amount = quote_row.gst_amount,
    total_premium = quote_row.total_premium,
    ncb_percent = case when ncb_source <> 'NONE' then coalesce(nullif(quote_row.ncb_percent, 0), ncb_percent) else ncb_percent end,
    version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_insurance_event(case_row, 'quote_chosen', case_row.status, 'CUSTOMER_ACCEPTED',
    quote_row.insurer_name || ' · ₹' || to_char(quote_row.total_premium, 'FM99,99,99,999'),
    jsonb_build_object('quote_id', quote_row.id, 'covers', chosen_covers));
  perform app_private.insurance_audit(case_row, 'quote_chosen', jsonb_build_object('quote_id', quote_row.id,
    'insurer', quote_row.insurer_name, 'total', quote_row.total_premium, 'covers', chosen_covers));
  perform app_private.insurance_customer_step(case_row, 'QUOTE_ACCEPTED',
    'Insurance chosen: ' || quote_row.insurer_name,
    'The customer took ' || quote_row.insurer_name || ' at ₹' || to_char(quote_row.total_premium, 'FM99,99,99,999')
      || ' for booking ' || app_private.insurance_booking_number(case_row) || '.', true);
  return app_private.insurance_case_result(case_row.id);
end;
$$;
revoke all on function public.choose_insurance_quote(uuid, bigint, uuid, text[]) from public, anon;
grant execute on function public.choose_insurance_quote(uuid, bigint, uuid, text[]) to authenticated;

-- Covers chosen and the IRDAI papers the customer signs: the Customer Option Form (the covers
-- they picked) and the Customer Information Sheet.
create or replace function public.update_insurance_covers(
  target_case_id uuid, expected_version bigint, target_covers text[], target_option_form_at timestamptz default null,
  target_option_form_file_id uuid default null, target_cis_given_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  chosen_covers text[];
begin
  case_row := app_private.lock_insurance_case(target_case_id, expected_version, organization);
  perform app_private.require_insurance_not_insured(case_row);
  chosen_covers := app_private.require_insurance_covers(organization, target_covers);
  perform app_private.require_insurance_file(case_row, target_option_form_file_id);
  if (target_option_form_at is not null and target_option_form_at > now() + interval '1 day')
     or (target_cis_given_at is not null and target_cis_given_at > now() + interval '1 day') then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_DATE';
  end if;
  update public.insurance_cases set covers = chosen_covers,
    option_form_at = target_option_form_at,
    option_form_file_id = coalesce(target_option_form_file_id, option_form_file_id),
    cis_given_at = target_cis_given_at, version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_insurance_event(case_row, 'covers_updated', case_row.status, case_row.status, null,
    jsonb_build_object('covers', chosen_covers, 'option_form_at', target_option_form_at, 'cis_given_at', target_cis_given_at));
  perform app_private.insurance_audit(case_row, 'covers_updated', jsonb_build_object('covers', chosen_covers,
    'option_form_at', target_option_form_at, 'cis_given_at', target_cis_given_at,
    'option_form_file_id', target_option_form_file_id));
  return app_private.insurance_case_result(case_row.id);
end;
$$;
revoke all on function public.update_insurance_covers(uuid, bigint, text[], timestamptz, uuid, timestamptz) from public, anon;
grant execute on function public.update_insurance_covers(uuid, bigint, text[], timestamptz, uuid, timestamptz) to authenticated;

-- ------------------------------------------------------------------ documents
-- Who may attach a file: the case's Insurance worker, or the booking's Sales Consultant
-- (document.upload + the booking in their record scope). Everything else is Insurance only.
create or replace function app_private.can_attach_insurance_document(case_row public.insurance_cases)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.has_permission(case_row.organization_id, 'document.upload') and (
    (app_private.has_permission(case_row.organization_id, 'insurance.manage')
     and app_private.can_access_branch(case_row.organization_id, case_row.branch_id)
     and (app_private.is_insurance_lead(case_row.organization_id) or case_row.assigned_user_id = auth.uid()))
    or exists (
      select 1 from public.bookings booking_row
      where booking_row.id = case_row.booking_id and booking_row.deleted_at is null
        and app_private.has_permission(case_row.organization_id, 'booking.view')
        and app_private.can_access_record(case_row.organization_id, booking_row.branch_id, booking_row.team_id,
                                          booking_row.assigned_user_id)));
$$;
revoke all on function app_private.can_attach_insurance_document(public.insurance_cases) from public, anon, authenticated;

create or replace function public.set_insurance_document(
  target_document_id uuid,
  expected_version bigint,
  target_action text,
  target_object_file_id uuid default null,
  target_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  document_row public.insurance_case_documents%rowtype;
  case_row public.insurance_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  next_status text;
  insurance_worker boolean;
begin
  if auth.uid() is null or organization is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if target_action not in ('ATTACH', 'SEEN_OFFLINE', 'VERIFY', 'REJECT', 'RESET', 'WAIVE', 'REQUIRE')
     or char_length(coalesce(reason, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_DOCUMENT_ACTION';
  end if;
  select * into document_row from public.insurance_case_documents
  where id = target_document_id and organization_id = organization and superseded_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'INSURANCE_DOCUMENT_NOT_FOUND';
  end if;
  select * into case_row from public.insurance_cases where id = document_row.insurance_case_id for update;
  if case_row.deleted_at is not null then
    raise exception using errcode = 'P0002', message = 'INSURANCE_DOCUMENT_NOT_FOUND';
  end if;
  if document_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'INSURANCE_DOCUMENT_VERSION_CONFLICT';
  end if;
  perform app_private.require_insurance_case_open(case_row);
  insurance_worker := app_private.has_permission(organization, 'insurance.manage')
    and app_private.can_access_branch(organization, case_row.branch_id)
    and (app_private.is_insurance_lead(organization) or case_row.assigned_user_id = auth.uid());

  if target_action = 'ATTACH' then
    if not app_private.can_attach_insurance_document(case_row) then
      raise exception using errcode = '42501', message = 'INSURANCE_DOCUMENT_UPLOAD_DENIED';
    end if;
    if target_object_file_id is null then
      raise exception using errcode = '22023', message = 'INSURANCE_FILE_INVALID';
    end if;
    perform app_private.require_insurance_file(case_row, target_object_file_id);
    update public.insurance_case_documents set status = 'RECEIVED', object_file_id = target_object_file_id,
      seen_offline = false, reject_reason = null, uploaded_by = auth.uid(), uploaded_at = now(),
      verified_by = null, verified_at = null, version = version + 1, updated_at = now()
    where id = document_row.id;
    next_status := 'RECEIVED';
    -- A Sales Consultant's upload tells the case owner it is there to check.
    if not insurance_worker then
      perform app_private.notify_insurance(case_row,
        array[case_row.assigned_user_id]
          || array(select app_private.insurance_desk_users(case_row.organization_id, case_row.branch_id, true)),
        'document_uploaded', 'Document uploaded: ' || document_row.document_type,
        'Sales added ' || document_row.document_type || ' to INS-'
          || app_private.insurance_booking_number(case_row) || '. Check it.',
        'doc:' || document_row.id || ':' || (document_row.version + 1));
    end if;
  else
    if not insurance_worker then
      raise exception using errcode = '42501', message = 'INSURANCE_CASE_NOT_YOURS';
    end if;
    if target_action = 'SEEN_OFFLINE' then
      update public.insurance_case_documents set status = 'VERIFIED', seen_offline = true, reject_reason = null,
        verified_by = auth.uid(), verified_at = now(), version = version + 1, updated_at = now()
      where id = document_row.id;
      next_status := 'VERIFIED';
    elsif target_action = 'VERIFY' then
      if document_row.status <> 'RECEIVED' then
        raise exception using errcode = '23514', message = 'INSURANCE_DOCUMENT_NOT_RECEIVED';
      end if;
      update public.insurance_case_documents set status = 'VERIFIED', verified_by = auth.uid(), verified_at = now(),
        version = version + 1, updated_at = now() where id = document_row.id;
      next_status := 'VERIFIED';
    elsif target_action = 'REJECT' then
      if reason is null or char_length(reason) < 3 then
        raise exception using errcode = '22023', message = 'INSURANCE_REASON_REQUIRED';
      end if;
      update public.insurance_case_documents set status = 'REJECTED', reject_reason = reason,
        verified_by = auth.uid(), verified_at = now(), version = version + 1, updated_at = now()
      where id = document_row.id;
      next_status := 'REJECTED';
      perform app_private.insurance_customer_step(case_row, 'DOCUMENT_REJECTED',
        document_row.document_type || ' needs to be given again',
        'Insurance could not accept ' || document_row.document_type || ': ' || reason || '. Please ask the customer.', true);
    elsif target_action = 'RESET' then
      update public.insurance_case_documents set status = 'MISSING', object_file_id = null, seen_offline = false,
        reject_reason = null, uploaded_by = null, uploaded_at = null, verified_by = null, verified_at = null,
        version = version + 1, updated_at = now() where id = document_row.id;
      next_status := 'MISSING';
    else
      if not app_private.is_insurance_lead(organization) then
        raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
      end if;
      if target_action = 'WAIVE' and reason is null then
        raise exception using errcode = '22023', message = 'INSURANCE_REASON_REQUIRED';
      end if;
      update public.insurance_case_documents set required = (target_action = 'REQUIRE'),
        version = version + 1, updated_at = now() where id = document_row.id;
      next_status := document_row.status;
    end if;
  end if;

  update public.insurance_cases set last_activity_at = now(), updated_at = now() where id = case_row.id;
  insert into public.insurance_case_events (organization_id, insurance_case_id, event, from_status, to_status, actor_id, note, metadata)
  values (organization, case_row.id, 'document_' || lower(target_action), document_row.status, next_status,
    auth.uid(), document_row.document_type || coalesce(': ' || reason, ''),
    jsonb_build_object('document_id', document_row.id, 'doc_group', document_row.doc_group));
  perform app_private.insurance_audit(case_row, 'document_' || lower(target_action),
    jsonb_build_object('document_id', document_row.id, 'document_type', document_row.document_type,
      'object_file_id', target_object_file_id, 'reason', reason));
  return jsonb_build_object('id', document_row.id, 'status', next_status,
    'version', (select version from public.insurance_case_documents where id = document_row.id));
end;
$$;
revoke all on function public.set_insurance_document(uuid, bigint, text, uuid, text) from public, anon;
grant execute on function public.set_insurance_document(uuid, bigint, text, uuid, text) to authenticated;

create or replace function public.add_insurance_document(target_case_id uuid, target_name text, target_required boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  name text := btrim(coalesce(target_name, ''));
  target_group text;
  inserted uuid;
begin
  if char_length(name) not between 2 and 120 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_DOCUMENT';
  end if;
  case_row := app_private.lock_insurance_case(target_case_id, null, organization);
  perform app_private.require_insurance_case_open(case_row);
  target_group := case when case_row.own_policy then 'OWN_POLICY' else case_row.buyer_type end;
  if exists (select 1 from public.insurance_case_documents where insurance_case_id = case_row.id
             and superseded_at is null and doc_group = target_group and lower(btrim(document_type)) = lower(name)) then
    raise exception using errcode = '23505', message = 'INSURANCE_DOCUMENT_EXISTS';
  end if;
  insert into public.insurance_case_documents (organization_id, insurance_case_id, document_type, doc_group,
    required, sort_order, status)
  values (organization, case_row.id, name, target_group, coalesce(target_required, true), 500, 'MISSING')
  returning id into inserted;
  perform app_private.log_insurance_event(case_row, 'document_added', case_row.status, case_row.status, name);
  perform app_private.insurance_audit(case_row, 'document_added', jsonb_build_object('document_type', name));
  return jsonb_build_object('id', inserted);
end;
$$;
revoke all on function public.add_insurance_document(uuid, text, boolean) from public, anon;
grant execute on function public.add_insurance_document(uuid, text, boolean) to authenticated;

-- ------------------------------------------------------------------ proposal and policy
create or replace function public.submit_insurance_proposal(target_case_id uuid, expected_version bigint, target_proposal jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  proposal jsonb := coalesce(target_proposal, '{}'::jsonb);
  car jsonb;
  chassis text;
  engine text;
  missing integer;
begin
  case_row := app_private.lock_insurance_case(target_case_id, expected_version, organization);
  perform app_private.require_insurance_not_insured(case_row);
  if case_row.status not in ('CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED') or case_row.chosen_quote_id is null then
    raise exception using errcode = '23514', message = 'INSURANCE_QUOTE_NOT_CHOSEN';
  end if;
  car := app_private.insurance_booking_car(case_row.booking_id);
  chassis := coalesce(nullif(upper(btrim(proposal ->> 'chassis_number')), ''), case_row.chassis_number, car ->> 'chassis_number');
  engine := coalesce(nullif(upper(btrim(proposal ->> 'engine_number')), ''), case_row.engine_number, car ->> 'engine_number');
  if chassis is null or engine is null then
    raise exception using errcode = '23514', message = 'INSURANCE_CAR_NOT_ALLOCATED';
  end if;
  if case_row.option_form_at is null then
    raise exception using errcode = '23514', message = 'INSURANCE_OPTION_FORM_REQUIRED';
  end if;
  select count(*) into missing from public.insurance_case_documents
  where insurance_case_id = case_row.id and superseded_at is null and required and status in ('MISSING', 'REJECTED');
  if missing > 0 then
    raise exception using errcode = '23514', message = 'INSURANCE_DOCUMENTS_PENDING';
  end if;
  begin
    update public.insurance_cases set status = 'PROPOSAL_SUBMITTED',
      proposal_number = nullif(btrim(proposal ->> 'proposal_number'), ''),
      cover_note_number = nullif(btrim(proposal ->> 'cover_note_number'), ''),
      proposal_submitted_at = coalesce(proposal_submitted_at, now()),
      premium_paid_amount = (nullif(proposal ->> 'premium_paid_amount', ''))::numeric,
      premium_payment_mode = nullif(proposal ->> 'premium_payment_mode', ''),
      premium_payment_reference = nullif(btrim(proposal ->> 'premium_payment_reference'), ''),
      premium_paid_at = (nullif(proposal ->> 'premium_paid_at', ''))::date,
      chassis_number = chassis, engine_number = engine,
      version = version + 1, updated_at = now()
    where id = case_row.id;
  exception
    when check_violation or invalid_text_representation or numeric_value_out_of_range or datetime_field_overflow then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_PROPOSAL';
  end;
  if (select premium_paid_amount is null or premium_payment_mode is null from public.insurance_cases where id = case_row.id) then
    raise exception using errcode = '22023', message = 'INSURANCE_PAYMENT_REQUIRED';
  end if;
  perform app_private.log_insurance_event(case_row,
    case when case_row.status = 'PROPOSAL_SUBMITTED' then 'proposal_updated' else 'proposal_submitted' end,
    case_row.status, 'PROPOSAL_SUBMITTED', nullif(btrim(proposal ->> 'proposal_number'), ''),
    proposal - 'premium_payment_reference');
  perform app_private.insurance_audit(case_row, 'proposal_submitted', proposal);
  if case_row.status <> 'PROPOSAL_SUBMITTED' then
    perform app_private.insurance_customer_step(case_row, 'PROPOSAL_SUBMITTED', 'Insurance proposal sent',
      'The proposal for booking ' || app_private.insurance_booking_number(case_row) || ' went to '
        || coalesce(case_row.insurer, 'the insurer') || '.', false);
  end if;
  return app_private.insurance_case_result(case_row.id);
end;
$$;
revoke all on function public.submit_insurance_proposal(uuid, bigint, jsonb) from public, anon;
grant execute on function public.submit_insurance_proposal(uuid, bigint, jsonb) to authenticated;

-- Issue (or correct) the policy. OD and TP ends default from the terms in settings.
create or replace function public.issue_insurance_policy(target_case_id uuid, expected_version bigint, target_policy jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  policy jsonb := coalesce(target_policy, '{}'::jsonb);
  settings_row public.insurance_settings%rowtype;
  start_date date;
  policy_file uuid;
  loan_bank text;
  insurer_rate numeric;
  first_issue boolean;
begin
  case_row := app_private.lock_insurance_case(target_case_id, expected_version, organization);
  perform app_private.require_insurance_case_open(case_row);
  if case_row.status not in ('PROPOSAL_SUBMITTED', 'POLICY_ISSUED') then
    raise exception using errcode = '23514', message = 'INSURANCE_PROPOSAL_REQUIRED';
  end if;
  first_issue := case_row.status <> 'POLICY_ISSUED';
  perform app_private.ensure_insurance_defaults(organization);
  select * into settings_row from public.insurance_settings where organization_id = organization;
  policy_file := (nullif(policy ->> 'policy_file_id', ''))::uuid;
  perform app_private.require_insurance_file(case_row, policy_file);
  loan_bank := app_private.insurance_loan_bank(case_row.booking_id);
  begin
    start_date := (policy ->> 'policy_start')::date;
    if start_date is null or char_length(btrim(coalesce(policy ->> 'policy_number', ''))) < 2
       or start_date < current_date - 400 or start_date > current_date + 120 then
      raise exception using errcode = '22023', message = 'INSURANCE_POLICY_DETAILS_REQUIRED';
    end if;
    if coalesce(policy_file, case_row.policy_file_id) is null then
      raise exception using errcode = '22023', message = 'INSURANCE_POLICY_FILE_REQUIRED';
    end if;
    update public.insurance_cases set status = 'POLICY_ISSUED',
      policy_number = btrim(policy ->> 'policy_number'), policy_start = start_date,
      od_end = coalesce((nullif(policy ->> 'od_end', ''))::date,
                        (start_date + make_interval(years => settings_row.od_term_years))::date - 1),
      tp_end = coalesce((nullif(policy ->> 'tp_end', ''))::date,
                        (start_date + make_interval(years => settings_row.tp_term_years))::date - 1),
      policy_end = coalesce((nullif(policy ->> 'od_end', ''))::date,
                        (start_date + make_interval(years => settings_row.od_term_years))::date - 1),
      idv = coalesce((nullif(policy ->> 'idv', ''))::numeric, idv),
      od_premium = coalesce((nullif(policy ->> 'od_premium', ''))::numeric, od_premium),
      tp_premium = coalesce((nullif(policy ->> 'tp_premium', ''))::numeric, tp_premium),
      pa_premium = coalesce((nullif(policy ->> 'pa_premium', ''))::numeric, pa_premium),
      addon_premium = coalesce((nullif(policy ->> 'addon_premium', ''))::numeric, addon_premium),
      gst_amount = coalesce((nullif(policy ->> 'gst_amount', ''))::numeric, gst_amount),
      total_premium = coalesce((nullif(policy ->> 'total_premium', ''))::numeric, total_premium),
      policy_file_id = coalesce(policy_file, policy_file_id),
      hypothecation_on_policy = coalesce((policy ->> 'hypothecation_on_policy')::boolean, hypothecation_on_policy),
      hypothecation_bank = case when coalesce((policy ->> 'hypothecation_on_policy')::boolean, hypothecation_on_policy)
                                then coalesce(nullif(btrim(policy ->> 'hypothecation_bank'), ''), hypothecation_bank, loan_bank)
                                else hypothecation_bank end,
      issued_at = coalesce(issued_at, now()), next_followup_at = null,
      version = version + 1, updated_at = now()
    where id = case_row.id;
  exception
    when check_violation or invalid_text_representation or numeric_value_out_of_range or datetime_field_overflow then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_POLICY';
  end;
  -- Payout expected on the OD premium at the insurer's rate, written once.
  select payout_row.payout_percent into insurer_rate from public.insurance_insurer_payouts payout_row
  where payout_row.insurer_id = case_row.insurer_id;
  insert into public.insurance_case_payouts (insurance_case_id, organization_id, payout_percent, payout_expected, updated_by)
  select case_row.id, organization, insurer_rate,
    round(coalesce(c.od_premium, 0) * coalesce(insurer_rate, 0) / 100, 2), auth.uid()
  from public.insurance_cases c where c.id = case_row.id and coalesce(insurer_rate, 0) > 0
  on conflict (insurance_case_id) do nothing;

  perform app_private.log_insurance_event(case_row, case when first_issue then 'policy_issued' else 'policy_updated' end,
    case_row.status, 'POLICY_ISSUED', btrim(policy ->> 'policy_number'), policy);
  perform app_private.insurance_audit(case_row, case when first_issue then 'policy_issued' else 'policy_updated' end, policy);
  if first_issue then
    perform app_private.insurance_customer_step(case_row, 'POLICY_ISSUED', 'Car insured',
      coalesce(case_row.insurer, 'Insurer') || ' policy ' || btrim(policy ->> 'policy_number') || ' issued for booking '
        || app_private.insurance_booking_number(case_row) || '.', true);
  end if;
  return app_private.insurance_case_result(case_row.id);
end;
$$;
revoke all on function public.issue_insurance_policy(uuid, bigint, jsonb) from public, anon;
grant execute on function public.issue_insurance_policy(uuid, bigint, jsonb) to authenticated;

-- The customer brings their own policy. START switches the case to it (its own checklist),
-- SAVE records the policy, VERIFY confirms it covers this car (insured), UNDO goes back to
-- dealer quotes.
create or replace function public.set_insurance_own_policy(
  target_case_id uuid, expected_version bigint, target_action text, target_policy jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  policy jsonb := coalesce(target_policy, '{}'::jsonb);
  policy_file uuid;
  car jsonb;
  missing integer;
begin
  if target_action not in ('START', 'SAVE', 'VERIFY', 'UNDO') then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_ACTION';
  end if;
  case_row := app_private.lock_insurance_case(target_case_id, expected_version, organization);
  perform app_private.require_insurance_case_open(case_row);
  if case_row.status = 'POLICY_ISSUED' or case_row.status = 'PROPOSAL_SUBMITTED' then
    raise exception using errcode = '23514', message = 'INSURANCE_DEALER_POLICY_IN_PROGRESS';
  end if;

  if target_action = 'START' then
    update public.insurance_cases set own_policy = true, status = 'QUOTE_PENDING', chosen_quote_id = null,
      version = version + 1, updated_at = now() where id = case_row.id;
    update public.insurance_quotes set status = 'WITHDRAWN', version = version + 1, updated_at = now()
    where insurance_case_id = case_row.id and status <> 'WITHDRAWN';
    perform app_private.sync_insurance_case_checklist(case_row.id);
    perform app_private.log_insurance_event(case_row, 'own_policy_started', case_row.status, 'QUOTE_PENDING',
      nullif(btrim(policy ->> 'note'), ''));
  elsif target_action = 'UNDO' then
    if not case_row.own_policy then
      raise exception using errcode = '23514', message = 'INSURANCE_NOT_OWN_POLICY';
    end if;
    update public.insurance_cases set own_policy = false, status = 'QUOTE_PENDING', version = version + 1,
      updated_at = now() where id = case_row.id;
    perform app_private.sync_insurance_case_checklist(case_row.id);
    perform app_private.log_insurance_event(case_row, 'own_policy_undone', case_row.status, 'QUOTE_PENDING',
      nullif(btrim(policy ->> 'note'), ''));
  else
    if not case_row.own_policy then
      raise exception using errcode = '23514', message = 'INSURANCE_NOT_OWN_POLICY';
    end if;
    policy_file := (nullif(policy ->> 'policy_file_id', ''))::uuid;
    perform app_private.require_insurance_file(case_row, policy_file);
    begin
      update public.insurance_cases set
        insurer = coalesce(nullif(btrim(policy ->> 'insurer'), ''), insurer),
        insurer_id = null,
        policy_number = coalesce(nullif(btrim(policy ->> 'policy_number'), ''), policy_number),
        policy_start = coalesce((nullif(policy ->> 'policy_start', ''))::date, policy_start),
        od_end = coalesce((nullif(policy ->> 'od_end', ''))::date, od_end),
        tp_end = coalesce((nullif(policy ->> 'tp_end', ''))::date, tp_end),
        policy_end = coalesce((nullif(policy ->> 'od_end', ''))::date, policy_end),
        idv = coalesce((nullif(policy ->> 'idv', ''))::numeric, idv),
        total_premium = coalesce((nullif(policy ->> 'total_premium', ''))::numeric, total_premium),
        covers = case when jsonb_typeof(policy -> 'covers') = 'array'
                      then array(select jsonb_array_elements_text(policy -> 'covers')) else covers end,
        chassis_number = coalesce(nullif(upper(btrim(policy ->> 'chassis_number')), ''), chassis_number),
        engine_number = coalesce(nullif(upper(btrim(policy ->> 'engine_number')), ''), engine_number),
        hypothecation_on_policy = coalesce((policy ->> 'hypothecation_on_policy')::boolean, hypothecation_on_policy),
        hypothecation_bank = coalesce(nullif(btrim(policy ->> 'hypothecation_bank'), ''), hypothecation_bank),
        policy_file_id = coalesce(policy_file, policy_file_id),
        version = version + 1, updated_at = now()
      where id = case_row.id
      returning * into case_row;
    exception
      when check_violation or invalid_text_representation or numeric_value_out_of_range or datetime_field_overflow then
        raise exception using errcode = '22023', message = 'INVALID_INSURANCE_POLICY';
    end;
    if target_action = 'VERIFY' then
      perform app_private.require_insurance_covers(organization, case_row.covers);
      car := app_private.insurance_booking_car(case_row.booking_id);
      if case_row.policy_number is null or case_row.insurer is null or case_row.policy_start is null
         or case_row.od_end is null or case_row.tp_end is null then
        raise exception using errcode = '22023', message = 'INSURANCE_POLICY_DETAILS_REQUIRED';
      end if;
      if case_row.chassis_number is null
         or (car ->> 'chassis_number' is not null and upper(car ->> 'chassis_number') <> case_row.chassis_number) then
        raise exception using errcode = '23514', message = 'INSURANCE_CHASSIS_MISMATCH';
      end if;
      if case_row.od_end < current_date or case_row.tp_end < current_date then
        raise exception using errcode = '23514', message = 'INSURANCE_POLICY_EXPIRED';
      end if;
      select count(*) into missing from public.insurance_case_documents
      where insurance_case_id = case_row.id and superseded_at is null and required and status in ('MISSING', 'REJECTED');
      if missing > 0 or case_row.policy_file_id is null then
        raise exception using errcode = '23514', message = 'INSURANCE_DOCUMENTS_PENDING';
      end if;
      update public.insurance_cases set status = 'OWN_POLICY', issued_at = coalesce(issued_at, now()),
        next_followup_at = null, version = version + 1, updated_at = now() where id = case_row.id;
      perform app_private.insurance_customer_step(case_row, 'OWN_POLICY_VERIFIED', 'Own insurance checked',
        'The customer''s ' || case_row.insurer || ' policy ' || case_row.policy_number || ' covers booking '
          || app_private.insurance_booking_number(case_row) || '.', true);
    end if;
    perform app_private.log_insurance_event(case_row, case when target_action = 'VERIFY' then 'own_policy_verified'
      else 'own_policy_saved' end, case_row.status,
      (select status from public.insurance_cases where id = case_row.id), case_row.policy_number, policy);
  end if;
  perform app_private.insurance_audit(case_row, 'own_policy_' || lower(target_action), policy);
  return app_private.insurance_case_result(case_row.id);
end;
$$;
revoke all on function public.set_insurance_own_policy(uuid, bigint, text, jsonb) from public, anon;
grant execute on function public.set_insurance_own_policy(uuid, bigint, text, jsonb) to authenticated;

-- ------------------------------------------------------------------ endorsements
create or replace function public.save_insurance_endorsement(
  target_case_id uuid, target_endorsement_id uuid, expected_version bigint, target_action text,
  target_type text default null, target_details text default null, target_number text default null,
  target_file_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  endorsement_row public.insurance_endorsements%rowtype;
  saved uuid;
begin
  if target_action not in ('REQUEST', 'DONE', 'CANCEL')
     or char_length(coalesce(target_details, '')) > 1000 or char_length(coalesce(target_number, '')) > 80 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_ENDORSEMENT';
  end if;
  case_row := app_private.lock_insurance_case(target_case_id, null, organization);
  perform app_private.require_insurance_case_open(case_row);
  if case_row.status not in ('POLICY_ISSUED', 'OWN_POLICY') then
    raise exception using errcode = '23514', message = 'INSURANCE_NOT_INSURED';
  end if;
  perform app_private.require_insurance_file(case_row, target_file_id);
  if target_action = 'REQUEST' then
    if target_type is null or target_type not in ('HYPOTHECATION', 'NAME', 'ADDRESS', 'CHASSIS_ENGINE', 'OTHER') then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_ENDORSEMENT';
    end if;
    insert into public.insurance_endorsements (organization_id, insurance_case_id, endorsement_type, details, requested_by)
    values (organization, case_row.id, target_type,
      coalesce(nullif(btrim(coalesce(target_details, '')), ''),
               case when target_type = 'HYPOTHECATION' then 'Add ' || coalesce(app_private.insurance_loan_bank(case_row.booking_id), 'the loan bank') end),
      auth.uid())
    returning * into endorsement_row;
  else
    select * into endorsement_row from public.insurance_endorsements
    where id = target_endorsement_id and insurance_case_id = case_row.id for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'INSURANCE_ENDORSEMENT_NOT_FOUND';
    end if;
    if endorsement_row.version <> expected_version then
      raise exception using errcode = 'PT409', message = 'INSURANCE_ENDORSEMENT_VERSION_CONFLICT';
    end if;
    if endorsement_row.status <> 'REQUESTED' then
      raise exception using errcode = '23514', message = 'INSURANCE_ENDORSEMENT_CLOSED';
    end if;
    update public.insurance_endorsements set status = case when target_action = 'DONE' then 'DONE' else 'CANCELLED' end,
      endorsement_number = nullif(btrim(coalesce(target_number, '')), ''), file_id = coalesce(target_file_id, file_id),
      completed_by = auth.uid(), completed_at = now(), version = version + 1, updated_at = now()
    where id = endorsement_row.id
    returning * into endorsement_row;
    if target_action = 'DONE' and endorsement_row.endorsement_type = 'HYPOTHECATION' then
      update public.insurance_cases set hypothecation_on_policy = true,
        hypothecation_bank = coalesce(app_private.insurance_loan_bank(booking_id), hypothecation_bank)
      where id = case_row.id;
    end if;
  end if;
  update public.insurance_cases set version = version + 1, updated_at = now() where id = case_row.id;
  perform app_private.log_insurance_event(case_row, 'endorsement_' || lower(target_action), case_row.status, case_row.status,
    initcap(lower(replace(endorsement_row.endorsement_type, '_', ' '))) || coalesce(': ' || endorsement_row.details, ''),
    jsonb_build_object('endorsement_id', endorsement_row.id));
  perform app_private.insurance_audit(case_row, 'endorsement_' || lower(target_action),
    jsonb_build_object('endorsement_id', endorsement_row.id, 'type', endorsement_row.endorsement_type,
      'number', target_number, 'file_id', target_file_id));
  saved := endorsement_row.id;
  return app_private.insurance_case_result(case_row.id) || jsonb_build_object('endorsement_id', saved);
end;
$$;
revoke all on function public.save_insurance_endorsement(uuid, uuid, bigint, text, text, text, text, uuid) from public, anon;
grant execute on function public.save_insurance_endorsement(uuid, uuid, bigint, text, text, text, text, uuid) to authenticated;

-- ------------------------------------------------------------------ payout, close, messages
create or replace function public.record_insurance_payout(
  target_case_id uuid, target_percent numeric, target_expected numeric, target_received numeric,
  target_received_at date, target_reference text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
begin
  if not app_private.is_insurance_lead(organization) then
    raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
  end if;
  case_row := app_private.lock_insurance_case(target_case_id, null, organization, false);
  if case_row.status <> 'POLICY_ISSUED' then
    raise exception using errcode = '23514', message = 'INSURANCE_NOT_ISSUED';
  end if;
  if (target_percent is not null and (target_percent < 0 or target_percent > 50))
     or (target_expected is not null and target_expected < 0) or (target_received is not null and target_received < 0)
     or (target_received is not null and target_received_at is null)
     or char_length(coalesce(target_reference, '')) > 120 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_PAYOUT';
  end if;
  insert into public.insurance_case_payouts (insurance_case_id, organization_id, payout_percent, payout_expected,
    payout_received, payout_received_at, payout_reference, updated_by)
  values (case_row.id, organization, target_percent, target_expected, target_received, target_received_at,
    nullif(btrim(coalesce(target_reference, '')), ''), auth.uid())
  on conflict (insurance_case_id) do update set payout_percent = excluded.payout_percent,
    payout_expected = excluded.payout_expected, payout_received = excluded.payout_received,
    payout_received_at = excluded.payout_received_at, payout_reference = excluded.payout_reference,
    updated_by = excluded.updated_by, updated_at = now();
  insert into public.insurance_case_events (organization_id, insurance_case_id, event, actor_id, note, metadata)
  values (organization, case_row.id, 'payout_recorded', auth.uid(), null,
    jsonb_build_object('payout', jsonb_build_object('percent', target_percent, 'expected', target_expected,
      'received', target_received)));
  perform app_private.insurance_audit(case_row, 'payout_recorded', jsonb_build_object('percent', target_percent,
    'expected', target_expected, 'received', target_received, 'received_at', target_received_at));
  return jsonb_build_object('id', case_row.id);
end;
$$;
revoke all on function public.record_insurance_payout(uuid, numeric, numeric, numeric, date, text) from public, anon;
grant execute on function public.record_insurance_payout(uuid, numeric, numeric, numeric, date, text) to authenticated;

-- Cancel a case. An issued policy can only be closed by the Insurance Manager (it has to be
-- cancelled with the insurer too).
create or replace function public.close_insurance_case(target_case_id uuid, expected_version bigint, target_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
begin
  if reason is null or char_length(reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'INSURANCE_REASON_REQUIRED';
  end if;
  case_row := app_private.lock_insurance_case(target_case_id, expected_version, organization);
  perform app_private.require_insurance_case_open(case_row);
  if case_row.status in ('POLICY_ISSUED', 'OWN_POLICY') and not app_private.is_insurance_lead(organization) then
    raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
  end if;
  update public.insurance_cases set status = 'CANCELLED', close_reason = reason, closed_at = now(),
    closed_by = auth.uid(), next_followup_at = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  update public.insurance_endorsements set status = 'CANCELLED', completed_by = auth.uid(), completed_at = now(),
    version = version + 1, updated_at = now()
  where insurance_case_id = case_row.id and status = 'REQUESTED';
  perform app_private.log_insurance_event(case_row, 'cancelled', case_row.status, 'CANCELLED', reason);
  perform app_private.insurance_audit(case_row, 'cancelled', jsonb_build_object('reason', reason,
    'was_insured', case_row.status in ('POLICY_ISSUED', 'OWN_POLICY')));
  perform app_private.insurance_customer_step(case_row, 'CANCELLED', 'Insurance case closed', reason, true);
  return app_private.insurance_case_result(case_row.id);
end;
$$;
revoke all on function public.close_insurance_case(uuid, bigint, text) from public, anon;
grant execute on function public.close_insurance_case(uuid, bigint, text) to authenticated;

-- What the customer was sent (by hand, or as a preview to copy). Quotes sent move the case to
-- Quotes shared. The text is built here so the desk sends the same wording every time.
create or replace function public.log_insurance_customer_message(
  target_case_id uuid, target_kind text, target_channel text, target_mode text, target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  case_row public.insurance_cases%rowtype;
  booking_row public.bookings%rowtype;
  customer_name text;
  message text;
begin
  if target_kind not in ('QUOTES', 'DOCUMENTS', 'POLICY') or target_channel not in ('WHATSAPP', 'SMS', 'EMAIL', 'CALL', 'OTHER')
     or target_mode not in ('MANUAL', 'PREVIEW') or char_length(coalesce(target_note, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_MESSAGE';
  end if;
  case_row := app_private.lock_insurance_case(target_case_id, null, organization);
  select * into booking_row from public.bookings where id = case_row.booking_id;
  select full_name into customer_name from public.customers where id = case_row.customer_id;
  if target_kind = 'QUOTES' then
    message := 'Hello ' || customer_name || ', insurance quotes for your car (booking ' || booking_row.booking_number || '): '
      || coalesce((select string_agg(quote_row.insurer_name || ' — ₹' || to_char(quote_row.total_premium, 'FM99,99,99,999')
                     || coalesce(' (IDV ₹' || to_char(quote_row.idv, 'FM99,99,99,999') || ')', '')
                     || case when jsonb_array_length(quote_row.addons) > 0 then ', with '
                          || (select string_agg(option_row.name, ', ' order by option_row.sort_order)
                              from jsonb_array_elements(quote_row.addons) item
                              join public.insurance_cover_options option_row
                                on option_row.organization_id = organization and option_row.code = item ->> 'code')
                        else '' end,
                     '; ' order by quote_row.total_premium)
                   from public.insurance_quotes quote_row
                   where quote_row.insurance_case_id = case_row.id and quote_row.status in ('ACTIVE', 'CHOSEN')
                     and (quote_row.valid_until is null or quote_row.valid_until >= current_date)), 'none ready yet')
      || '. Tell us which one you prefer.';
  elsif target_kind = 'DOCUMENTS' then
    message := 'Hello ' || customer_name || ', for your car insurance (booking ' || booking_row.booking_number || ') please share: '
      || coalesce((select string_agg(document_type
                     || case when status = 'REJECTED' then ' — again, ' || coalesce(reject_reason, 'not clear') else '' end,
                     '; ' order by sort_order)
                   from public.insurance_case_documents
                   where insurance_case_id = case_row.id and superseded_at is null and required
                     and status in ('MISSING', 'REJECTED')), 'nothing more — all documents are in')
      || '. Thank you.';
  else
    if case_row.status not in ('POLICY_ISSUED', 'OWN_POLICY') then
      raise exception using errcode = '23514', message = 'INSURANCE_NOT_INSURED';
    end if;
    message := 'Hello ' || customer_name || ', your car is insured: ' || coalesce(case_row.insurer, '') || ' policy '
      || coalesce(case_row.policy_number, '') || ', own damage till ' || to_char(case_row.od_end, 'DD Mon YYYY')
      || ', third-party till ' || to_char(case_row.tp_end, 'DD Mon YYYY') || '. Thank you.';
  end if;
  if target_mode = 'PREVIEW' then
    return jsonb_build_object('message', message);
  end if;
  if target_kind = 'DOCUMENTS' then
    update public.insurance_cases set documents_requested_at = now(), last_activity_at = now() where id = case_row.id;
  elsif target_kind = 'QUOTES' then
    if not exists (select 1 from public.insurance_quotes where insurance_case_id = case_row.id and status in ('ACTIVE', 'CHOSEN')) then
      raise exception using errcode = '23514', message = 'INSURANCE_NO_QUOTES';
    end if;
    update public.insurance_quotes set shared_at = now() where insurance_case_id = case_row.id
      and status in ('ACTIVE', 'CHOSEN') and shared_at is null;
    update public.insurance_cases set status = case when status = 'QUOTE_PENDING' then 'QUOTE_SHARED' else status end,
      version = version + 1, updated_at = now(), last_activity_at = now()
    where id = case_row.id;
  end if;
  insert into public.insurance_case_events (organization_id, insurance_case_id, event, from_status, to_status, actor_id, note, metadata)
  values (organization, case_row.id, 'customer_' || lower(target_kind) || '_sent', case_row.status,
    (select status from public.insurance_cases where id = case_row.id), auth.uid(),
    initcap(lower(target_channel)) || ' (sent by hand)' || coalesce(' · ' || nullif(btrim(target_note), ''), ''),
    jsonb_build_object('channel', target_channel, 'mode', 'MANUAL', 'message', message));
  insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
  values (organization, case_row.customer_id, booking_row.lead_id, 'COMMUNICATION_MARKED', auth.uid(),
    jsonb_build_object('channel', target_channel, 'mode', 'MANUAL', 'insurance_case_id', case_row.id,
      'title', case target_kind when 'QUOTES' then 'Insurance quotes shared'
                                when 'DOCUMENTS' then 'Insurance documents requested' else 'Policy details sent' end,
      'detail', message));
  perform app_private.insurance_audit(case_row, 'customer_' || lower(target_kind) || '_sent',
    jsonb_build_object('channel', target_channel, 'mode', 'MANUAL'));
  return jsonb_build_object('message', message, 'logged', true) || app_private.insurance_case_result(case_row.id);
end;
$$;
revoke all on function public.log_insurance_customer_message(uuid, text, text, text, text) from public, anon;
grant execute on function public.log_insurance_customer_message(uuid, text, text, text, text) to authenticated;

-- ------------------------------------------------------------------ desk settings (Insurance Manager)
create or replace function public.save_insurance_insurer(target_insurer_id uuid, expected_version bigint, target_insurer jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  insurer_row public.insurance_insurers%rowtype;
  branches uuid[];
  addons text[];
  saved uuid;
  percent numeric := (nullif(target_insurer ->> 'payout_percent', ''))::numeric;
begin
  if not app_private.is_insurance_lead(organization) then
    raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
  end if;
  if target_insurer is null or char_length(btrim(coalesce(target_insurer ->> 'name', ''))) not between 2 and 120
     or coalesce(target_insurer ->> 'insurer_type', 'PRIVATE') not in ('PRIVATE', 'PUBLIC_SECTOR', 'OTHER')
     or (percent is not null and (percent < 0 or percent > 50)) then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_INSURER';
  end if;
  if jsonb_typeof(target_insurer -> 'branch_ids') = 'array' and jsonb_array_length(target_insurer -> 'branch_ids') > 0 then
    branches := array(select value::uuid from jsonb_array_elements_text(target_insurer -> 'branch_ids'));
    if exists (select 1 from unnest(branches) b where not app_private.can_access_branch(organization, b)) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
  end if;
  addons := case when jsonb_typeof(target_insurer -> 'addons_offered') = 'array'
                 then array(select jsonb_array_elements_text(target_insurer -> 'addons_offered')) end;
  begin
    if target_insurer_id is null then
      insert into public.insurance_insurers (organization_id, name, insurer_type, branch_ids, addons_offered,
        contact_name, contact_phone, contact_email, notes, created_by)
      values (organization, btrim(target_insurer ->> 'name'), coalesce(target_insurer ->> 'insurer_type', 'PRIVATE'),
        branches, coalesce(addons, '{}'), nullif(btrim(target_insurer ->> 'contact_name'), ''),
        nullif(btrim(target_insurer ->> 'contact_phone'), ''), nullif(btrim(target_insurer ->> 'contact_email'), ''),
        nullif(btrim(target_insurer ->> 'notes'), ''), auth.uid())
      returning id into saved;
    else
      select * into insurer_row from public.insurance_insurers
      where id = target_insurer_id and organization_id = organization and deleted_at is null for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'INSURANCE_INSURER_NOT_FOUND';
      end if;
      if insurer_row.version <> expected_version then
        raise exception using errcode = 'PT409', message = 'INSURANCE_INSURER_VERSION_CONFLICT';
      end if;
      update public.insurance_insurers set name = btrim(target_insurer ->> 'name'),
        insurer_type = coalesce(target_insurer ->> 'insurer_type', insurer_type), branch_ids = branches,
        addons_offered = coalesce(addons, addons_offered),
        contact_name = nullif(btrim(target_insurer ->> 'contact_name'), ''),
        contact_phone = nullif(btrim(target_insurer ->> 'contact_phone'), ''),
        contact_email = nullif(btrim(target_insurer ->> 'contact_email'), ''),
        notes = nullif(btrim(target_insurer ->> 'notes'), ''),
        active = coalesce((target_insurer ->> 'active')::boolean, active),
        version = version + 1, updated_at = now()
      where id = insurer_row.id;
      saved := insurer_row.id;
    end if;
  exception
    when unique_violation then
      raise exception using errcode = '23505', message = 'INSURANCE_INSURER_EXISTS';
    when check_violation or invalid_text_representation then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_INSURER';
  end;
  insert into public.insurance_insurer_payouts (insurer_id, organization_id, payout_percent, updated_by)
  values (saved, organization, coalesce(percent, 0), auth.uid())
  on conflict (insurer_id) do update set payout_percent = coalesce(percent, public.insurance_insurer_payouts.payout_percent),
    updated_by = auth.uid(), updated_at = now();
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), case when target_insurer_id is null then 'insurance_insurer.created' else 'insurance_insurer.updated' end,
    'insurance_insurer', saved::text, target_insurer);
  return jsonb_build_object('id', saved, 'version', (select version from public.insurance_insurers where id = saved));
end;
$$;
revoke all on function public.save_insurance_insurer(uuid, bigint, jsonb) from public, anon;
grant execute on function public.save_insurance_insurer(uuid, bigint, jsonb) to authenticated;

create or replace function public.save_insurance_document_type(
  target_type_id uuid, expected_version bigint, target_doc_group text, target_name text,
  target_required boolean, target_sort_order integer, target_active boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  type_row public.insurance_document_types%rowtype;
  saved uuid;
begin
  if not app_private.is_insurance_lead(organization) then
    raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
  end if;
  if target_doc_group not in ('INDIVIDUAL', 'COMPANY', 'NCB_TRANSFER', 'OWN_POLICY')
     or char_length(btrim(coalesce(target_name, ''))) not between 2 and 120
     or coalesce(target_sort_order, 100) not between 0 and 10000 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_DOCUMENT';
  end if;
  begin
    if target_type_id is null then
      insert into public.insurance_document_types (organization_id, doc_group, name, required, sort_order, active)
      values (organization, target_doc_group, btrim(target_name), coalesce(target_required, true),
        coalesce(target_sort_order, 100), coalesce(target_active, true))
      returning id into saved;
    else
      select * into type_row from public.insurance_document_types
      where id = target_type_id and organization_id = organization for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'INSURANCE_DOCUMENT_TYPE_NOT_FOUND';
      end if;
      if type_row.version <> expected_version then
        raise exception using errcode = 'PT409', message = 'INSURANCE_DOCUMENT_TYPE_VERSION_CONFLICT';
      end if;
      update public.insurance_document_types set doc_group = target_doc_group, name = btrim(target_name),
        required = coalesce(target_required, required), sort_order = coalesce(target_sort_order, sort_order),
        active = coalesce(target_active, active), version = version + 1, updated_at = now()
      where id = type_row.id;
      saved := type_row.id;
    end if;
  exception
    when unique_violation then
      raise exception using errcode = '23505', message = 'INSURANCE_DOCUMENT_EXISTS';
  end;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'insurance_document_type.saved', 'insurance_document_type', saved::text,
    jsonb_build_object('doc_group', target_doc_group, 'name', target_name, 'required', target_required,
      'active', target_active));
  return jsonb_build_object('id', saved);
end;
$$;
revoke all on function public.save_insurance_document_type(uuid, bigint, text, text, boolean, integer, boolean) from public, anon;
grant execute on function public.save_insurance_document_type(uuid, bigint, text, text, boolean, integer, boolean) to authenticated;

-- Covers and add-ons. Codes are fixed once made (quotes and policies refer to them); the
-- third-party section stays mandatory.
create or replace function public.save_insurance_cover_option(target_option_id uuid, expected_version bigint, target_option jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  option_row public.insurance_cover_options%rowtype;
  option jsonb := coalesce(target_option, '{}'::jsonb);
  saved uuid;
begin
  if not app_private.is_insurance_lead(organization) then
    raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
  end if;
  begin
    if target_option_id is null then
      insert into public.insurance_cover_options (organization_id, code, name, kind, mandatory, description, sort_order)
      values (organization, upper(regexp_replace(btrim(coalesce(option ->> 'code', option ->> 'name', '')), '[^A-Za-z0-9]+', '_', 'g')),
        btrim(option ->> 'name'), 'ADDON', false, nullif(btrim(option ->> 'description'), ''),
        coalesce((nullif(option ->> 'sort_order', ''))::integer, 300))
      returning id into saved;
    else
      select * into option_row from public.insurance_cover_options
      where id = target_option_id and organization_id = organization for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'INSURANCE_COVER_NOT_FOUND';
      end if;
      if option_row.version <> expected_version then
        raise exception using errcode = 'PT409', message = 'INSURANCE_COVER_VERSION_CONFLICT';
      end if;
      update public.insurance_cover_options set name = coalesce(nullif(btrim(option ->> 'name'), ''), name),
        description = case when option ? 'description' then nullif(btrim(option ->> 'description'), '') else description end,
        sort_order = coalesce((nullif(option ->> 'sort_order', ''))::integer, sort_order),
        mandatory = case when code = 'SECTION_TP' then true
                         else coalesce((option ->> 'mandatory')::boolean, mandatory) end,
        active = case when code = 'SECTION_TP' then true else coalesce((option ->> 'active')::boolean, active) end,
        version = version + 1, updated_at = now()
      where id = option_row.id;
      saved := option_row.id;
    end if;
  exception
    when unique_violation then
      raise exception using errcode = '23505', message = 'INSURANCE_COVER_EXISTS';
    when check_violation or invalid_text_representation or not_null_violation then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_COVER';
  end;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'insurance_cover.saved', 'insurance_cover_option', saved::text, option);
  return jsonb_build_object('id', saved);
end;
$$;
revoke all on function public.save_insurance_cover_option(uuid, bigint, jsonb) from public, anon;
grant execute on function public.save_insurance_cover_option(uuid, bigint, jsonb) to authenticated;

create or replace function public.save_insurance_settings(expected_version bigint, target_settings jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  settings_row public.insurance_settings%rowtype;
begin
  if not app_private.is_insurance_lead(organization) then
    raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
  end if;
  perform app_private.ensure_insurance_defaults(organization);
  select * into settings_row from public.insurance_settings where organization_id = organization for update;
  if settings_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'INSURANCE_SETTINGS_VERSION_CONFLICT';
  end if;
  begin
    update public.insurance_settings set
      tp_term_years = coalesce((nullif(target_settings ->> 'tp_term_years', ''))::integer, tp_term_years),
      od_term_years = coalesce((nullif(target_settings ->> 'od_term_years', ''))::integer, od_term_years),
      renewal_window_days = coalesce((nullif(target_settings ->> 'renewal_window_days', ''))::integer, renewal_window_days),
      version = version + 1, updated_by = auth.uid(), updated_at = now()
    where organization_id = organization;
  exception
    when check_violation or invalid_text_representation then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_SETTINGS';
  end;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'insurance_settings.updated', 'organization', organization::text, target_settings);
  return jsonb_build_object('version', (select version from public.insurance_settings where organization_id = organization));
end;
$$;
revoke all on function public.save_insurance_settings(bigint, jsonb) from public, anon;
grant execute on function public.save_insurance_settings(bigint, jsonb) to authenticated;
