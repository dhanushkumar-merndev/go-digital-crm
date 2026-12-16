-- RTO desk, part 2 (owner plan 2026-12-16): every booking opens an RTO case.
--
-- * A confirmed booking opens a case (Documents to collect, unassigned) with the amount the
--   customer paid for registration on the quotation, the buyer type of the lead, the invoice value
--   and fuel of the booked variant, the branch's RTO office and the fee estimate; the branch's RTO
--   desk is told.
-- * A cancelled booking cancels a case still collecting papers. Once the application is on Vahan
--   or a number is allotted, a person decides: the RTO Manager and the case owner are told.
-- * A booking that becomes active again reopens the same case.
-- * The checklist follows the Insurance desk (policy row) and Finance (Form 34 once a loan is
--   approved).
-- * Old cases are mapped; cases registered before the desk existed are closed as Completed
--   (their plate and RC were never tracked). Active bookings without a case are back-filled.

create or replace function app_private.rto_customer_address(target_customer_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select left(nullif(concat_ws(', ',
      nullif(btrim(address_row.address->>'line1'), ''), nullif(btrim(address_row.address->>'line2'), ''),
      nullif(btrim(address_row.address->>'city'), ''), nullif(btrim(address_row.address->>'state'), ''),
      nullif(btrim(address_row.address->>'postal_code'), '')), ''), 400)
  from public.customer_addresses address_row
  where address_row.customer_id = target_customer_id
    and nullif(btrim(coalesce(address_row.address->>'line1', '')), '') is not null
  order by (upper(coalesce(address_row.address_type::text, '')) in ('HOME', 'PERMANENT', 'CURRENT', 'RESIDENTIAL')) desc,
    address_row.created_at desc
  limit 1;
$$;
revoke all on function app_private.rto_customer_address(uuid) from public, anon, authenticated;

create or replace function app_private.open_rto_case_for_booking(target_booking public.bookings, target_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.rto_cases%rowtype;
  company boolean;
begin
  select * into case_row from public.rto_cases
  where organization_id = target_booking.organization_id and booking_id = target_booking.id
  for update;
  if found then
    if case_row.status <> 'CANCELLED' or case_row.deleted_at is not null then
      return case_row.id;
    end if;
    update public.rto_cases
    set status = 'DOCUMENTS', close_reason = null, closed_at = null, closed_by = null,
        due_at = greatest(now() + interval '1 day', coalesce(target_booking.expected_delivery_date - 3, current_date)::timestamptz),
        version = version + 1, updated_at = now()
    where id = case_row.id
    returning * into case_row;
    perform app_private.log_rto_event(case_row, 'reopened', 'CANCELLED', 'DOCUMENTS', target_reason);
  else
    perform app_private.ensure_rto_defaults(target_booking.organization_id);
    select coalesce(lead_row.buyer_type::text = 'COMPANY', false) into company
    from public.leads lead_row where lead_row.id = target_booking.lead_id;
    insert into public.rto_cases (organization_id, branch_id, booking_id, customer_id, status, priority,
      due_at, created_by, buyer_type, buyer_name, buyer_address, rto_office_id, invoice_value, fuel,
      quoted_amount, last_activity_at)
    select target_booking.organization_id, target_booking.branch_id, target_booking.id,
      target_booking.customer_id, 'DOCUMENTS', 'NORMAL',
      greatest(now() + interval '1 day', coalesce(target_booking.expected_delivery_date - 3, current_date)::timestamptz),
      auth.uid(), case when coalesce(company, false) then 'COMPANY' else 'INDIVIDUAL' end,
      customer_row.full_name, app_private.rto_customer_address(target_booking.customer_id),
      app_private.rto_office_for_branch(target_booking.organization_id, target_booking.branch_id),
      variant_row.ex_showroom_price, app_private.rto_variant_fuel(target_booking.variant_id),
      app_private.booking_quoted_rto(target_booking), now()
    from public.customers customer_row
    left join public.vehicle_variants variant_row on variant_row.id = target_booking.variant_id
    where customer_row.id = target_booking.customer_id
    returning * into case_row;
    update public.rto_cases set estimated_amount = (app_private.rto_fee_estimate(case_row)->>'total')::numeric
    where id = case_row.id;
    perform app_private.log_rto_event(case_row, 'opened', null, 'DOCUMENTS', target_reason);
  end if;
  perform app_private.sync_rto_case_checklist(case_row.id);
  perform app_private.notify_rto(case_row,
    array(select app_private.rto_desk_users(case_row.organization_id, case_row.branch_id)),
    'case_opened', 'New RTO case ' || target_booking.booking_number,
    'Booking ' || target_booking.booking_number || ' needs registering. Take the case and collect the papers.',
    'opened:' || case_row.version);
  return case_row.id;
end;
$$;
revoke all on function app_private.open_rto_case_for_booking(public.bookings, text) from public, anon, authenticated;

create or replace function app_private.close_rto_case_for_booking(target_booking public.bookings, target_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.rto_cases%rowtype;
begin
  select * into case_row from public.rto_cases
  where organization_id = target_booking.organization_id and booking_id = target_booking.id
    and deleted_at is null
  for update;
  if not found or case_row.status in ('CANCELLED', 'COMPLETED') then
    return;
  end if;
  if case_row.status <> 'DOCUMENTS' then
    -- On Vahan, temporary or registered: withdrawing or cancelling is a person's call.
    perform app_private.notify_rto(case_row,
      array(select app_private.rto_desk_users(case_row.organization_id, case_row.branch_id, true))
        || case_row.assigned_user_id,
      'booking_cancelled', 'Booking cancelled during registration: ' || target_booking.booking_number,
      case when case_row.status in ('REGISTERED', 'TEMPORARY')
           then 'A number is already allotted. Decide with the RTO and close the case.'
           else 'The application is on Vahan. Withdraw it and close the case.' end,
      'booking_cancelled:' || case_row.version);
    return;
  end if;
  update public.rto_cases
  set status = 'CANCELLED', close_reason = target_reason, closed_at = now(), closed_by = auth.uid(),
      next_followup_at = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_rto_event(case_row, 'cancelled', case_row.status, 'CANCELLED', target_reason);
  perform app_private.notify_rto(case_row,
    array(select app_private.rto_desk_users(case_row.organization_id, case_row.branch_id, true))
      || case_row.assigned_user_id,
    'case_cancelled', 'RTO case closed: ' || target_booking.booking_number, target_reason,
    'cancelled:' || case_row.version);
end;
$$;
revoke all on function app_private.close_rto_case_for_booking(public.bookings, text) from public, anon, authenticated;

create or replace function app_private.sync_rto_case_from_booking()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  active_statuses text[] := array['CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY'];
begin
  if new.deleted_at is not null or new.status = 'CANCELLED' then
    if tg_op = 'UPDATE' and (old.deleted_at is null and old.status <> 'CANCELLED') then
      perform app_private.close_rto_case_for_booking(new, 'Booking cancelled');
    end if;
    return new;
  end if;
  if new.status = any(active_statuses)
     and (tg_op = 'INSERT' or old.status = 'CANCELLED' or old.deleted_at is not null) then
    perform app_private.open_rto_case_for_booking(new,
      case when tg_op = 'INSERT' then 'Booking confirmed' else 'Booking active again' end);
  end if;
  return new;
end;
$$;
revoke all on function app_private.sync_rto_case_from_booking() from public, anon, authenticated;

drop trigger if exists bookings_sync_rto_case on public.bookings;
create trigger bookings_sync_rto_case
  after insert or update of status, deleted_at on public.bookings
  for each row execute function app_private.sync_rto_case_from_booking();

-- Insurance issued / Finance approved: refresh the RTO checklist (policy row, Form 34).
create or replace function app_private.sync_rto_checklist_from_department()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target uuid;
begin
  select case_row.id into target from public.rto_cases case_row
  where case_row.booking_id = new.booking_id and case_row.deleted_at is null
    and case_row.status not in ('CANCELLED', 'COMPLETED');
  if target is not null then
    perform app_private.sync_rto_case_checklist(target);
  end if;
  return new;
end;
$$;
revoke all on function app_private.sync_rto_checklist_from_department() from public, anon, authenticated;

drop trigger if exists insurance_cases_sync_rto_checklist on public.insurance_cases;
create trigger insurance_cases_sync_rto_checklist
  after update of status on public.insurance_cases
  for each row when (old.status is distinct from new.status and new.status in ('POLICY_ISSUED', 'OWN_POLICY'))
  execute function app_private.sync_rto_checklist_from_department();

drop trigger if exists finance_cases_sync_rto_checklist on public.finance_cases;
create trigger finance_cases_sync_rto_checklist
  after update of status on public.finance_cases
  for each row when (old.status is distinct from new.status and new.status in ('APPROVED', 'DO_RECEIVED', 'DISBURSED'))
  execute function app_private.sync_rto_checklist_from_department();

-- ------------------------------------------------------------------ old cases
do $$
declare
  organization uuid;
begin
  for organization in select distinct organization_id from public.rto_cases loop
    perform app_private.ensure_rto_defaults(organization);
  end loop;
end;
$$;

update public.rto_cases case_row
set buyer_type = case when lead_row.buyer_type::text = 'COMPANY' then 'COMPANY' else 'INDIVIDUAL' end,
    buyer_name = coalesce(case_row.buyer_name, customer_row.full_name),
    buyer_address = coalesce(case_row.buyer_address, app_private.rto_customer_address(case_row.customer_id)),
    invoice_value = coalesce(case_row.invoice_value, variant_row.ex_showroom_price),
    fuel = coalesce(case_row.fuel, app_private.rto_variant_fuel(booking_row.variant_id)),
    quoted_amount = coalesce(case_row.quoted_amount, app_private.booking_quoted_rto(booking_row)),
    rto_office_id = coalesce(case_row.rto_office_id, app_private.rto_office_for_branch(case_row.organization_id, case_row.branch_id)),
    chassis_number = coalesce(case_row.chassis_number, app_private.insurance_booking_car(case_row.booking_id)->>'chassis_number'),
    engine_number = coalesce(case_row.engine_number, app_private.insurance_booking_car(case_row.booking_id)->>'engine_number'),
    hypothecation_bank = coalesce(case_row.hypothecation_bank, app_private.rto_loan_bank(case_row.booking_id)),
    registered_at = case when case_row.status = 'REGISTERED' then coalesce(case_row.registered_at, case_row.completed_at, case_row.updated_at)
                         else case_row.registered_at end,
    close_reason = case when case_row.status = 'CANCELLED' then coalesce(case_row.close_reason, 'Closed before the RTO desk') else case_row.close_reason end,
    closed_at = case when case_row.status = 'CANCELLED' then coalesce(case_row.closed_at, case_row.updated_at) else case_row.closed_at end,
    last_activity_at = coalesce(case_row.last_activity_at, case_row.updated_at)
from public.bookings booking_row
join public.customers customer_row on customer_row.id = booking_row.customer_id
left join public.leads lead_row on lead_row.id = booking_row.lead_id
left join public.vehicle_variants variant_row on variant_row.id = booking_row.variant_id
where booking_row.id = case_row.booking_id;

update public.rto_cases case_row
set estimated_amount = (app_private.rto_fee_estimate(case_row)->>'total')::numeric
where case_row.estimated_amount is null and case_row.status <> 'CANCELLED';

-- Registered before the desk: plate and RC were never tracked, so the case is done.
update public.rto_cases
set status = 'COMPLETED', completed_at = coalesce(completed_at, registered_at, updated_at),
    notes = coalesce(notes || E'\n', '') || 'Registered before the RTO desk; plate and RC were not tracked.'
where status = 'REGISTERED';

do $$
declare
  target uuid;
begin
  for target in select id from public.rto_cases where deleted_at is null and status in ('DOCUMENTS', 'SUBMITTED') loop
    perform app_private.sync_rto_case_checklist(target);
  end loop;
end;
$$;

-- Back-fill: active bookings with no case.
do $$
declare
  booking_row public.bookings%rowtype;
begin
  for booking_row in
    select b.* from public.bookings b
    where b.deleted_at is null
      and b.status in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY')
      and not exists (select 1 from public.rto_cases c where c.booking_id = b.id)
  loop
    perform app_private.open_rto_case_for_booking(booking_row, 'Booking confirmed');
  end loop;
end;
$$;
