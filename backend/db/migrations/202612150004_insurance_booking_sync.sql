-- Every booking opens its insurance case by itself (owner decision 2026-12-15).
--
-- * Booking saved (active statuses) -> case opens in Quote pending, unassigned, with the premium
--   quoted on the quotation's Insurance line and the buyer type of the lead; the branch's
--   Insurance desk is notified. A case cancelled earlier for the same booking is reopened.
-- * Booking cancelled or deleted -> an open case is cancelled with the reason; an issued policy
--   is left alone and the Insurance Manager is told to cancel it with the insurer.
-- * Active bookings with no case are back-filled; old cases get their insurer, dates and
--   premium mapped onto the new fields.

-- Premium the customer was quoted for insurance on the booking's quotation.
create or replace function app_private.booking_quoted_insurance(target_booking public.bookings)
returns numeric
language sql
stable
security definer
set search_path = ''
as $$
  select nullif(sum(item_row.unit_price * item_row.quantity + coalesce(item_row.adjustment, 0)), 0)
  from public.quotation_items item_row
  where item_row.quotation_id = target_booking.quotation_id and item_row.item_type = 'INSURANCE'
    and item_row.deleted_at is null;
$$;
revoke all on function app_private.booking_quoted_insurance(public.bookings) from public, anon, authenticated;

create or replace function app_private.open_insurance_case_for_booking(target_booking public.bookings, target_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.insurance_cases%rowtype;
  company boolean;
begin
  select * into case_row from public.insurance_cases
  where organization_id = target_booking.organization_id and booking_id = target_booking.id
  for update;
  if found then
    if case_row.status <> 'CANCELLED' or case_row.deleted_at is not null then
      return case_row.id;
    end if;
    update public.insurance_cases
    set status = 'QUOTE_PENDING', close_reason = null, closed_at = null, closed_by = null,
        due_at = now() + interval '1 day', version = version + 1, updated_at = now()
    where id = case_row.id
    returning * into case_row;
    perform app_private.log_insurance_event(case_row, 'reopened', 'CANCELLED', 'QUOTE_PENDING', target_reason);
  else
    select coalesce(lead_row.buyer_type::text = 'COMPANY', false) into company
    from public.leads lead_row where lead_row.id = target_booking.lead_id;
    insert into public.insurance_cases (organization_id, branch_id, booking_id, customer_id, status,
      priority, due_at, created_by, buyer_type, quoted_premium, last_activity_at)
    values (target_booking.organization_id, target_booking.branch_id, target_booking.id,
      target_booking.customer_id, 'QUOTE_PENDING', 'NORMAL', now() + interval '1 day',
      auth.uid(), case when coalesce(company, false) then 'COMPANY' else 'INDIVIDUAL' end,
      app_private.booking_quoted_insurance(target_booking), now())
    returning * into case_row;
    perform app_private.log_insurance_event(case_row, 'opened', null, 'QUOTE_PENDING', target_reason);
  end if;
  perform app_private.sync_insurance_case_checklist(case_row.id);
  perform app_private.notify_insurance(case_row,
    array(select app_private.insurance_desk_users(case_row.organization_id, case_row.branch_id)),
    'case_opened', 'New insurance case ' || target_booking.booking_number,
    'Booking ' || target_booking.booking_number || ' needs a policy. Take the case and get quotes.',
    'opened:' || case_row.version);
  return case_row.id;
end;
$$;
revoke all on function app_private.open_insurance_case_for_booking(public.bookings, text) from public, anon, authenticated;

create or replace function app_private.close_insurance_case_for_booking(target_booking public.bookings, target_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.insurance_cases%rowtype;
begin
  select * into case_row from public.insurance_cases
  where organization_id = target_booking.organization_id and booking_id = target_booking.id
    and deleted_at is null
  for update;
  if not found or case_row.status = 'CANCELLED' then
    return;
  end if;
  if case_row.status in ('POLICY_ISSUED', 'OWN_POLICY') then
    -- A policy exists: it has to be cancelled with the insurer, which a person decides.
    perform app_private.notify_insurance(case_row,
      array(select app_private.insurance_desk_users(case_row.organization_id, case_row.branch_id, true))
        || case_row.assigned_user_id,
      'booking_cancelled', 'Booking cancelled with a policy: ' || target_booking.booking_number,
      'The policy is already issued. Cancel it with the insurer and close the case.',
      'booking_cancelled:' || case_row.version);
    return;
  end if;
  update public.insurance_cases
  set status = 'CANCELLED', close_reason = target_reason, closed_at = now(), closed_by = auth.uid(),
      next_followup_at = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_insurance_event(case_row, 'cancelled', case_row.status, 'CANCELLED', target_reason);
  perform app_private.notify_insurance(case_row,
    array(select app_private.insurance_desk_users(case_row.organization_id, case_row.branch_id, true))
      || case_row.assigned_user_id,
    'case_cancelled', 'Insurance case closed: ' || target_booking.booking_number, target_reason,
    'cancelled:' || case_row.version);
end;
$$;
revoke all on function app_private.close_insurance_case_for_booking(public.bookings, text) from public, anon, authenticated;

create or replace function app_private.sync_insurance_case_from_booking()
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
      perform app_private.close_insurance_case_for_booking(new, 'Booking cancelled');
    end if;
    return new;
  end if;
  if new.status = any(active_statuses)
     and (tg_op = 'INSERT' or old.status = 'CANCELLED' or old.deleted_at is not null) then
    perform app_private.open_insurance_case_for_booking(new,
      case when tg_op = 'INSERT' then 'Booking confirmed' else 'Booking active again' end);
  end if;
  return new;
end;
$$;
revoke all on function app_private.sync_insurance_case_from_booking() from public, anon, authenticated;

drop trigger if exists bookings_sync_insurance_case on public.bookings;
create trigger bookings_sync_insurance_case
  after insert or update of status, deleted_at on public.bookings
  for each row execute function app_private.sync_insurance_case_from_booking();

-- Old cases recorded their insurer as text: one insurer row each, with a payout row.
insert into public.insurance_insurers (organization_id, name, insurer_type)
select distinct case_row.organization_id, btrim(case_row.insurer),
  case when lower(case_row.insurer) like any (array['%new india%', '%united india%', '%oriental%', '%national insurance%'])
       then 'PUBLIC_SECTOR' else 'PRIVATE' end
from public.insurance_cases case_row
where case_row.insurer is not null and char_length(btrim(case_row.insurer)) >= 2
on conflict do nothing;

insert into public.insurance_insurer_payouts (insurer_id, organization_id)
select insurer_row.id, insurer_row.organization_id from public.insurance_insurers insurer_row
on conflict do nothing;

do $$
declare
  organization uuid;
begin
  for organization in select distinct organization_id from public.insurance_cases loop
    perform app_private.ensure_insurance_defaults(organization);
  end loop;
end;
$$;

-- Old cases: insurer id, buyer type, quoted premium, and for issued policies the OD and TP ends
-- (the old policy_end was the one-year own-damage end) and when it was issued.
update public.insurance_cases case_row
set insurer_id = (select insurer_row.id from public.insurance_insurers insurer_row
                  where insurer_row.organization_id = case_row.organization_id and insurer_row.deleted_at is null
                    and lower(btrim(insurer_row.name)) = lower(btrim(case_row.insurer))),
    buyer_type = case when lead_row.buyer_type::text = 'COMPANY' then 'COMPANY' else 'INDIVIDUAL' end,
    quoted_premium = coalesce(case_row.quoted_premium, app_private.booking_quoted_insurance(booking_row)),
    od_end = case when case_row.status = 'POLICY_ISSUED' then coalesce(case_row.od_end, case_row.policy_end) else case_row.od_end end,
    tp_end = case when case_row.status = 'POLICY_ISSUED' and case_row.policy_start is not null
                  then coalesce(case_row.tp_end, (case_row.policy_start + make_interval(years => settings_row.tp_term_years))::date - 1)
                  else case_row.tp_end end,
    total_premium = case when case_row.status = 'POLICY_ISSUED'
                         then coalesce(case_row.total_premium, app_private.booking_quoted_insurance(booking_row))
                         else case_row.total_premium end,
    issued_at = case when case_row.status = 'POLICY_ISSUED' then coalesce(case_row.issued_at, case_row.updated_at) else case_row.issued_at end,
    last_activity_at = coalesce(case_row.last_activity_at, case_row.updated_at)
from public.bookings booking_row
left join public.leads lead_row on lead_row.id = booking_row.lead_id
cross join lateral (select coalesce((select s.tp_term_years from public.insurance_settings s
                                     where s.organization_id = booking_row.organization_id), 3) as tp_term_years) settings_row
where booking_row.id = case_row.booking_id;

-- Cases past the quote stage get the quote they went with, so the case sheet shows it.
insert into public.insurance_quotes (organization_id, insurance_case_id, insurer_id, insurer_name,
  total_premium, status, shared_at, created_by, created_at)
select case_row.organization_id, case_row.id, case_row.insurer_id, btrim(case_row.insurer),
  case_row.quoted_premium,
  case when case_row.status in ('CUSTOMER_ACCEPTED', 'POLICY_ISSUED') then 'CHOSEN'
       when case_row.status = 'CANCELLED' then 'WITHDRAWN' else 'ACTIVE' end,
  case_row.created_at, case_row.created_by, case_row.created_at
from public.insurance_cases case_row
where case_row.insurer is not null and char_length(btrim(case_row.insurer)) >= 2
  and case_row.quoted_premium is not null and case_row.status <> 'QUOTE_PENDING'
  and not exists (select 1 from public.insurance_quotes q where q.insurance_case_id = case_row.id);

update public.insurance_cases case_row
set chosen_quote_id = quote_row.id
from public.insurance_quotes quote_row
where quote_row.insurance_case_id = case_row.id and quote_row.status = 'CHOSEN'
  and case_row.chosen_quote_id is null;

-- Only cases still at the quote stage get a checklist: later ones were done before it existed.
do $$
declare
  target uuid;
begin
  for target in select id from public.insurance_cases
                where deleted_at is null and status in ('QUOTE_PENDING', 'QUOTE_SHARED', 'CUSTOMER_ACCEPTED') loop
    perform app_private.sync_insurance_case_checklist(target);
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
      and not exists (select 1 from public.insurance_cases c where c.booking_id = b.id)
  loop
    perform app_private.open_insurance_case_for_booking(booking_row, 'Booking confirmed');
  end loop;
end;
$$;
