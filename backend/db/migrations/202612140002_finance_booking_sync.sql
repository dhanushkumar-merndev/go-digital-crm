-- A booking that needs finance opens its finance case by itself (owner plan 2026-12-14).
--
-- * Booking saved with finance required (active statuses) -> case opens in Documents pending,
--   unassigned, its checklist is written, and the branch's Finance desk is notified. A case that
--   was cancelled earlier for the same booking is reopened (one case per booking).
-- * Booking cancelled or deleted -> an open case is cancelled with the reason.
-- * Finance switched off on the booking -> a case not yet approved is cancelled; an approved
--   case (or one with the DO in) is left alone and the Finance Manager is told to check it.
-- * Bookings already marked finance required with no case are back-filled.

create or replace function app_private.open_finance_case_for_booking(target_booking public.bookings, target_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.finance_cases%rowtype;
  company boolean;
begin
  select * into case_row from public.finance_cases
  where organization_id = target_booking.organization_id and booking_id = target_booking.id
  for update;
  if found then
    if case_row.status <> 'CANCELLED' or case_row.deleted_at is not null then
      return case_row.id;
    end if;
    update public.finance_cases
    set status = 'DOCUMENTS_PENDING', close_reason = null, closed_at = null, closed_by = null,
        due_at = now() + interval '1 day', version = version + 1, updated_at = now()
    where id = case_row.id
    returning * into case_row;
    perform app_private.log_finance_event(case_row, 'reopened', 'CANCELLED', 'DOCUMENTS_PENDING', target_reason);
  else
    select coalesce(lead_row.buyer_type::text = 'COMPANY', false) into company
    from public.leads lead_row where lead_row.id = target_booking.lead_id;
    insert into public.finance_cases (organization_id, branch_id, booking_id, customer_id, status,
      priority, due_at, created_by, applicant_type, on_road_price, last_activity_at)
    values (target_booking.organization_id, target_booking.branch_id, target_booking.id,
      target_booking.customer_id, 'DOCUMENTS_PENDING', 'NORMAL', now() + interval '1 day',
      auth.uid(), case when coalesce(company, false) then 'COMPANY' else 'SALARIED' end,
      target_booking.total_value, now())
    returning * into case_row;
    perform app_private.log_finance_event(case_row, 'opened', null, 'DOCUMENTS_PENDING', target_reason);
  end if;
  perform app_private.sync_finance_case_checklist(case_row.id);
  perform app_private.notify_finance(case_row,
    array(select app_private.finance_desk_users(case_row.organization_id, case_row.branch_id)),
    'case_opened', 'New finance case ' || target_booking.booking_number,
    'Booking ' || target_booking.booking_number || ' needs a loan. Take the case and collect the documents.',
    'opened:' || case_row.version);
  return case_row.id;
end;
$$;
revoke all on function app_private.open_finance_case_for_booking(public.bookings, text) from public, anon, authenticated;

create or replace function app_private.close_finance_case_for_booking(target_booking public.bookings, target_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.finance_cases%rowtype;
begin
  select * into case_row from public.finance_cases
  where organization_id = target_booking.organization_id and booking_id = target_booking.id
    and deleted_at is null
  for update;
  if not found or case_row.status in ('DISBURSED', 'REJECTED', 'CANCELLED') then
    return;
  end if;
  update public.finance_cases
  set status = 'CANCELLED', close_reason = target_reason, closed_at = now(), closed_by = auth.uid(),
      next_followup_at = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_finance_event(case_row, 'cancelled', case_row.status, 'CANCELLED', target_reason);
  perform app_private.notify_finance(case_row,
    array(select app_private.finance_desk_users(case_row.organization_id, case_row.branch_id, true))
      || case_row.assigned_user_id,
    'case_cancelled', 'Finance case closed: ' || target_booking.booking_number, target_reason,
    'cancelled:' || case_row.version);
end;
$$;
revoke all on function app_private.close_finance_case_for_booking(public.bookings, text) from public, anon, authenticated;

create or replace function app_private.sync_finance_case_from_booking()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  active_statuses text[] := array['CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY'];
  case_row public.finance_cases%rowtype;
begin
  if new.deleted_at is not null or new.status = 'CANCELLED' then
    if tg_op = 'UPDATE' and (old.deleted_at is null and old.status <> 'CANCELLED') then
      perform app_private.close_finance_case_for_booking(new, 'Booking cancelled');
    end if;
    return new;
  end if;

  if new.finance_required and new.status = any(active_statuses)
     and (tg_op = 'INSERT' or not old.finance_required) then
    perform app_private.open_finance_case_for_booking(new,
      case when tg_op = 'INSERT' then 'Booking needs finance' else 'Finance added to the booking' end);
  elsif tg_op = 'UPDATE' and old.finance_required and not new.finance_required then
    select * into case_row from public.finance_cases
    where organization_id = new.organization_id and booking_id = new.id and deleted_at is null;
    if found and case_row.status in ('DOCUMENTS_PENDING', 'APPLICATION_SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED') then
      perform app_private.close_finance_case_for_booking(new, 'Customer no longer needs a loan');
    elsif found and case_row.status in ('APPROVED', 'DO_RECEIVED') then
      perform app_private.notify_finance(case_row,
        array(select app_private.finance_desk_users(case_row.organization_id, case_row.branch_id, true)),
        'finance_removed', 'Check finance on ' || new.booking_number,
        'Sales switched finance off, but the loan is already approved. Decide whether to close the case.',
        'removed:' || case_row.version);
    end if;
  end if;
  return new;
end;
$$;
revoke all on function app_private.sync_finance_case_from_booking() from public, anon, authenticated;

drop trigger if exists bookings_sync_finance_case on public.bookings;
create trigger bookings_sync_finance_case
  after insert or update of finance_required, status, deleted_at on public.bookings
  for each row execute function app_private.sync_finance_case_from_booking();

-- Back-fill: active bookings marked finance required with no case.
do $$
declare
  booking_row public.bookings%rowtype;
begin
  for booking_row in
    select b.* from public.bookings b
    where b.finance_required and b.deleted_at is null
      and b.status in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY')
      and not exists (select 1 from public.finance_cases c where c.booking_id = b.id)
  loop
    perform app_private.open_finance_case_for_booking(booking_row, 'Booking needs finance');
  end loop;
end;
$$;

-- Existing cases get their loan figures from the old fields. Only cases still collecting
-- documents get a checklist: older ones went to a lender before the checklist existed, and an
-- all-missing list would be wrong for them.
update public.finance_cases case_row
set on_road_price = coalesce(case_row.on_road_price, booking_row.total_value),
    loan_amount = coalesce(case_row.loan_amount, case_row.approved_amount),
    applicant_type = case when lead_row.buyer_type::text = 'COMPANY' then 'COMPANY' else case_row.applicant_type end,
    disbursed_amount = case when case_row.status = 'DISBURSED'
                            then coalesce(case_row.disbursed_amount, case_row.approved_amount)
                            else case_row.disbursed_amount end,
    last_activity_at = coalesce(case_row.last_activity_at, case_row.updated_at)
from public.bookings booking_row
left join public.leads lead_row on lead_row.id = booking_row.lead_id
where booking_row.id = case_row.booking_id;

do $$
declare
  target uuid;
begin
  for target in select id from public.finance_cases
                where deleted_at is null and status = 'DOCUMENTS_PENDING' loop
    perform app_private.sync_finance_case_checklist(target);
  end loop;
end;
$$;

-- Old cases recorded their lender as text: give each one an application row and a lender.
insert into public.finance_lenders (organization_id, name, lender_type)
select distinct case_row.organization_id, btrim(case_row.lender), 'BANK'
from public.finance_cases case_row
where case_row.lender is not null and char_length(btrim(case_row.lender)) >= 2
on conflict do nothing;

insert into public.finance_lender_payouts (lender_id, organization_id)
select lender_row.id, lender_row.organization_id from public.finance_lenders lender_row
on conflict do nothing;

insert into public.finance_applications (organization_id, finance_case_id, lender_id, lender_name,
  application_number, status, requested_amount, sanctioned_amount, submitted_at, decided_at, created_by)
select case_row.organization_id, case_row.id, lender_row.id, lender_row.name,
  case_row.application_reference,
  case case_row.status
    when 'APPLICATION_SUBMITTED' then 'SUBMITTED'
    when 'UNDER_REVIEW' then 'UNDER_REVIEW'
    when 'REJECTED' then 'REJECTED'
    when 'CANCELLED' then 'WITHDRAWN'
    else 'APPROVED' end,
  case_row.approved_amount,
  case when case_row.status in ('APPROVED', 'DISBURSED') then case_row.approved_amount end,
  case_row.created_at,
  case when case_row.status in ('APPROVED', 'DISBURSED', 'REJECTED', 'CANCELLED') then case_row.updated_at end,
  case_row.created_by
from public.finance_cases case_row
join public.finance_lenders lender_row
  on lender_row.organization_id = case_row.organization_id
 and lower(btrim(lender_row.name)) = lower(btrim(case_row.lender)) and lender_row.deleted_at is null
where case_row.lender is not null and case_row.status <> 'DOCUMENTS_PENDING'
  and not exists (select 1 from public.finance_applications a where a.finance_case_id = case_row.id);

update public.finance_cases case_row
set chosen_application_id = application_row.id
from public.finance_applications application_row
where application_row.finance_case_id = case_row.id and application_row.status = 'APPROVED'
  and case_row.chosen_application_id is null and case_row.status in ('APPROVED', 'DISBURSED');
