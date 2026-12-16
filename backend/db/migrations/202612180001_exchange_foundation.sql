-- Exchange desk foundation (AGENTS.md §25 Used Car / Exchange, §54.7 §31-35; owner plan 2026-12-16).
--
-- The old exchange case was a booking's "old car" with a status moved by hand. This turns it into
-- the desk a dealership's exchange team runs:
--
-- 1. exchange_settings: the price above which the Exchange Manager approves an offer, how long an
--    offer stays valid, inspection points switched off.
-- 2. exchange_inspection_items: the standard ~30-point inspection, graded Good / Average / Poor.
-- 3. exchange_paper_items: the papers collected from the owner (RC, Forms 28/29/30/35, bank NOC...),
--    some needed at pickup, the rest before the RC transfer.
-- 4. exchange_case_events: the timeline.
-- 5. exchange_cases gains the lead it came from, a case number, the desk owner, inspection,
--    background checks, valuation, approval, offer, the customer's answer, pickup with loan payoff
--    and the credit posted to the booking, RC transfer and close reason. Statuses:
--      REQUESTED -> INSPECTION_SCHEDULED -> EVALUATED -> OFFERED -> ACCEPTED -> PICKED_UP -> COMPLETED,
--      REJECTED, CANCELLED (DRAFT stays for a Sales draft). Approval is a flag, not a status.
-- 6. booking_payments learns the EXCHANGE mode: the agreed price less the loan the dealer pays off,
--    posted only by the Exchange desk when the old car is handed in.
-- New tables are read only through the Exchange RPCs (no direct grants).

-- ------------------------------------------------------------------ 1. settings
create table if not exists public.exchange_settings (
  organization_id uuid primary key references public.organizations(id),
  approval_limit numeric(14,2) not null default 300000 check (approval_limit between 0 and 100000000),
  offer_valid_days integer not null default 7 check (offer_valid_days between 1 and 60),
  disabled_points text[] not null default '{}',
  version bigint not null default 1 check (version > 0),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now(),
  check (cardinality(disabled_points) <= 60)
);

-- ------------------------------------------------------------------ 2. case columns and statuses
alter table public.exchange_cases
  add column if not exists case_number text,
  add column if not exists lead_id uuid references public.leads(id),
  add column if not exists requested_by uuid references public.profiles(id),
  add column if not exists claimed_at timestamptz,
  add column if not exists transmission text,
  add column if not exists colour text,
  add column if not exists owners_count smallint,
  add column if not exists inspection_at timestamptz,
  add column if not exists inspection_place text,
  add column if not exists inspection_address text,
  add column if not exists inspected_at timestamptz,
  add column if not exists inspected_by uuid references public.profiles(id),
  add column if not exists condition_grade text,
  add column if not exists inspection_note text,
  add column if not exists photo_file_ids uuid[] not null default '{}',
  add column if not exists rc_verified boolean,
  add column if not exists insurance_type text,
  add column if not exists insurance_valid_until date,
  add column if not exists insurance_claims boolean,
  add column if not exists hypothecated boolean,
  add column if not exists loan_bank text,
  add column if not exists loan_outstanding numeric(14,2),
  add column if not exists challan_amount numeric(14,2),
  add column if not exists market_value numeric(14,2),
  add column if not exists refurbishment_estimate numeric(14,2),
  add column if not exists proposed_value numeric(14,2),
  add column if not exists proposed_at timestamptz,
  add column if not exists proposed_by uuid references public.profiles(id),
  add column if not exists offer_approval text not null default 'NOT_NEEDED',
  add column if not exists approval_requested_at timestamptz,
  add column if not exists approved_by uuid references public.profiles(id),
  add column if not exists approved_at timestamptz,
  add column if not exists approval_note text,
  add column if not exists offered_value numeric(14,2),
  add column if not exists offered_at timestamptz,
  add column if not exists offer_valid_until date,
  add column if not exists offer_count integer not null default 0,
  add column if not exists customer_informed_at timestamptz,
  add column if not exists informed_channel text,
  add column if not exists decided_at timestamptz,
  add column if not exists decided_by uuid references public.profiles(id),
  add column if not exists rejection_reason text,
  add column if not exists picked_up_at timestamptz,
  add column if not exists picked_up_by uuid references public.profiles(id),
  add column if not exists pickup_odometer_km integer,
  add column if not exists loan_payoff_amount numeric(14,2),
  add column if not exists loan_payoff_bank text,
  add column if not exists loan_payoff_at date,
  add column if not exists credit_amount numeric(14,2),
  add column if not exists shortfall_amount numeric(14,2),
  add column if not exists credit_payment_id uuid references public.booking_payments(id),
  add column if not exists rc_transfer_submitted_on date,
  add column if not exists rc_transfer_office text,
  add column if not exists rc_transferred_on date,
  add column if not exists new_rc_file_id uuid references public.object_files(id),
  add column if not exists sent_to_yard_at timestamptz,
  add column if not exists completed_at timestamptz,
  add column if not exists close_reason text,
  add column if not exists closed_at timestamptz,
  add column if not exists closed_by uuid references public.profiles(id),
  add column if not exists next_followup_at timestamptz,
  add column if not exists followup_note text,
  add column if not exists last_activity_at timestamptz;

alter table public.exchange_cases drop constraint if exists exchange_cases_workflow_check;

-- Old rows. Before the desk, the Sales Consultant who asked was put down as the case owner; the
-- owner is now the Exchange person working it, and the consultant is the requester.
update public.exchange_cases case_row
set requested_by = coalesce(case_row.requested_by, case_row.created_by, case_row.assigned_user_id),
    last_activity_at = coalesce(case_row.last_activity_at, case_row.updated_at),
    offered_value = case when case_row.status in ('OFFERED', 'ACCEPTED') then coalesce(case_row.offered_value, case_row.estimated_value, case_row.accepted_value) else case_row.offered_value end,
    proposed_value = case when case_row.status in ('EVALUATED', 'OFFERED', 'ACCEPTED') then coalesce(case_row.proposed_value, case_row.estimated_value, case_row.accepted_value) else case_row.proposed_value end;
update public.exchange_cases case_row
set assigned_user_id = null
where case_row.assigned_user_id is not null
  and not exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.user_id = case_row.assigned_user_id and assignment_row.active
      and role_row.role_key in ('exchange_manager', 'exchange_executive'));
-- A car already delivered with an accepted exchange: the old car was taken in back then.
update public.exchange_cases case_row
set status = 'COMPLETED', completed_at = coalesce(case_row.completed_at, case_row.updated_at),
    accepted_value = coalesce(case_row.accepted_value, case_row.estimated_value),
    close_reason = 'Completed before the Exchange desk'
from public.bookings booking_row
where booking_row.id = case_row.booking_id and booking_row.status = 'DELIVERED' and case_row.status = 'ACCEPTED';
-- Still open on a booking that is delivered or cancelled: nothing left to value.
update public.exchange_cases case_row
set status = 'CANCELLED', closed_at = coalesce(case_row.closed_at, case_row.updated_at),
    close_reason = case when booking_row.status = 'CANCELLED' then 'Booking cancelled'
                        else 'New car delivered before the old car was valued' end
from public.bookings booking_row
where booking_row.id = case_row.booking_id and booking_row.status in ('DELIVERED', 'CANCELLED')
  and case_row.status in ('DRAFT', 'REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED');
update public.exchange_cases set close_reason = coalesce(close_reason, 'Closed before the Exchange desk'),
  closed_at = coalesce(closed_at, updated_at)
where status in ('CANCELLED', 'REJECTED');
update public.exchange_cases set rejection_reason = coalesce(rejection_reason, 'Customer declined the offer'),
  decided_at = coalesce(decided_at, updated_at)
where status = 'REJECTED';
update public.exchange_cases set decided_at = coalesce(decided_at, updated_at) where status in ('ACCEPTED', 'COMPLETED');

-- Case numbers: EX-00001 per dealership, oldest first.
update public.exchange_cases case_row
set case_number = numbered.number
from (
  select id, 'EX-' || lpad(row_number() over (partition by organization_id order by created_at, id)::text, 5, '0') as number
  from public.exchange_cases
) numbered
where numbered.id = case_row.id and case_row.case_number is null;
-- The updates queued the deferred cache trigger; run it now so the table can be altered again.
set constraints all immediate;

alter table public.exchange_cases add constraint exchange_cases_workflow_check check (
  version > 0
  and priority in ('LOW', 'NORMAL', 'HIGH', 'URGENT')
  and status in ('DRAFT', 'REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED',
                 'PICKED_UP', 'COMPLETED', 'REJECTED', 'CANCELLED')
  and (estimated_value is null or estimated_value between 0 and 10000000000)
  and (accepted_value is null or accepted_value between 0 and 10000000000)
  and (customer_expected_value is null or customer_expected_value between 0 and 10000000000)
  and (odometer_km is null or odometer_km between 0 and 5000000)
  and (fuel_type is null or char_length(btrim(fuel_type)) between 2 and 40)
  and (ownership is null or char_length(btrim(ownership)) between 2 and 40)
  and (notes is null or char_length(btrim(notes)) <= 4000)
);
alter table public.exchange_cases drop constraint if exists exchange_cases_desk_check;
alter table public.exchange_cases add constraint exchange_cases_desk_check check (
  (case_number is null or char_length(case_number) between 4 and 20)
  and (transmission is null or transmission in ('MANUAL', 'AUTOMATIC', 'AMT', 'CVT', 'DCT', 'EV'))
  and (colour is null or char_length(colour) <= 60)
  and (owners_count is null or owners_count between 1 and 9)
  and (inspection_place is null or inspection_place in ('SHOWROOM', 'CUSTOMER_LOCATION', 'OTHER'))
  and (inspection_address is null or char_length(inspection_address) <= 300)
  and (condition_grade is null or condition_grade in ('EXCELLENT', 'GOOD', 'AVERAGE', 'POOR'))
  and (inspection_note is null or char_length(inspection_note) <= 2000)
  and cardinality(photo_file_ids) <= 24
  and (insurance_type is null or insurance_type in ('COMPREHENSIVE', 'ZERO_DEP', 'THIRD_PARTY', 'EXPIRED'))
  and (loan_bank is null or char_length(loan_bank) <= 120)
  and (loan_outstanding is null or loan_outstanding between 0 and 10000000000)
  and (challan_amount is null or challan_amount between 0 and 100000000)
  and (market_value is null or market_value between 0 and 10000000000)
  and (refurbishment_estimate is null or refurbishment_estimate between 0 and 10000000000)
  and (proposed_value is null or proposed_value between 0 and 10000000000)
  and offer_approval in ('NOT_NEEDED', 'PENDING', 'APPROVED', 'RETURNED')
  and (approval_note is null or char_length(approval_note) <= 500)
  and (offered_value is null or offered_value between 0 and 10000000000)
  and offer_count between 0 and 1000
  and (informed_channel is null or informed_channel in ('CALL', 'WHATSAPP', 'SMS', 'EMAIL', 'IN_PERSON', 'OTHER'))
  and (rejection_reason is null or char_length(rejection_reason) <= 500)
  and (pickup_odometer_km is null or pickup_odometer_km between 0 and 5000000)
  and (loan_payoff_amount is null or loan_payoff_amount between 0 and 10000000000)
  and (loan_payoff_bank is null or char_length(loan_payoff_bank) <= 120)
  and (credit_amount is null or credit_amount between 0 and 10000000000)
  and (shortfall_amount is null or shortfall_amount between 0 and 10000000000)
  and (rc_transfer_office is null or char_length(rc_transfer_office) <= 120)
  and (close_reason is null or char_length(close_reason) <= 500)
  and (followup_note is null or char_length(followup_note) <= 500)
);
alter table public.exchange_cases alter column status set default 'REQUESTED';
create unique index if not exists exchange_cases_number_idx
  on public.exchange_cases (organization_id, case_number) where case_number is not null;
create index if not exists exchange_cases_lead_idx
  on public.exchange_cases (organization_id, lead_id) where deleted_at is null and lead_id is not null;
create index if not exists exchange_cases_inspection_idx
  on public.exchange_cases (organization_id, inspection_at) where deleted_at is null and inspection_at is not null;
create index if not exists exchange_cases_followup_idx
  on public.exchange_cases (organization_id, next_followup_at) where deleted_at is null and next_followup_at is not null;

-- A new case gets the next number of its dealership.
create or replace function app_private.set_exchange_case_number()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_number integer;
begin
  if new.case_number is not null then
    return new;
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('exchange-number:' || new.organization_id::text, 0));
  select coalesce(max(substring(case_number from 4)::integer), 0) + 1 into next_number
  from public.exchange_cases
  where organization_id = new.organization_id and case_number ~ '^EX-[0-9]+$';
  new.case_number := 'EX-' || lpad(next_number::text, 5, '0');
  return new;
end;
$$;
revoke all on function app_private.set_exchange_case_number() from public, anon, authenticated;
drop trigger if exists exchange_cases_set_number on public.exchange_cases;
create trigger exchange_cases_set_number before insert on public.exchange_cases
  for each row execute function app_private.set_exchange_case_number();

-- ------------------------------------------------------------------ 3. inspection points
create table if not exists public.exchange_inspection_items (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  exchange_case_id uuid not null references public.exchange_cases(id),
  code text not null check (code ~ '^[A-Z_]{2,40}$'),
  category text not null check (category in ('EXTERIOR', 'INTERIOR', 'ENGINE', 'UNDERBODY', 'TYRES', 'ELECTRICAL', 'HISTORY')),
  label text not null check (char_length(label) between 2 and 120),
  sort_order integer not null default 0,
  grade text check (grade is null or grade in ('GOOD', 'AVERAGE', 'POOR', 'NA')),
  note text check (note is null or char_length(note) <= 500),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);
create unique index if not exists exchange_inspection_items_code_idx
  on public.exchange_inspection_items (exchange_case_id, code);

-- ------------------------------------------------------------------ 4. papers
create table if not exists public.exchange_paper_items (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  exchange_case_id uuid not null references public.exchange_cases(id),
  code text not null check (code ~ '^[A-Z_0-9]{2,40}$'),
  label text not null check (char_length(label) between 2 and 120),
  sort_order integer not null default 0,
  -- PICKUP: needed before the car is taken in. TRANSFER: needed before the RC transfer.
  needed_for text not null check (needed_for in ('PICKUP', 'TRANSFER')),
  optional boolean not null default false,
  loan_only boolean not null default false,
  received boolean not null default false,
  not_applicable boolean not null default false,
  file_id uuid references public.object_files(id),
  received_at timestamptz,
  received_by uuid references public.profiles(id),
  version bigint not null default 1 check (version > 0),
  updated_at timestamptz not null default now(),
  check (not (received and not_applicable))
);
create unique index if not exists exchange_paper_items_code_idx
  on public.exchange_paper_items (exchange_case_id, code);

-- ------------------------------------------------------------------ 5. timeline
create table if not exists public.exchange_case_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  exchange_case_id uuid not null references public.exchange_cases(id),
  event text not null check (char_length(event) between 2 and 60),
  from_status text,
  to_status text,
  actor_id uuid references public.profiles(id),
  note text check (note is null or char_length(note) <= 2000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists exchange_case_events_case_idx on public.exchange_case_events (exchange_case_id, created_at);
create index if not exists exchange_case_events_org_idx on public.exchange_case_events (organization_id, created_at desc);

-- ------------------------------------------------------------------ access
do $$
declare
  table_name text;
begin
  foreach table_name in array array['exchange_settings', 'exchange_inspection_items', 'exchange_paper_items', 'exchange_case_events']
  loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('alter table public.%I force row level security', table_name);
    execute format('revoke all on table public.%I from anon, authenticated', table_name);
    execute format('grant all on table public.%I to service_role', table_name);
    execute format('drop policy if exists block_authenticated_hard_delete on public.%I', table_name);
    execute format('create policy block_authenticated_hard_delete on public.%I as restrictive for delete to authenticated using (false)', table_name);
  end loop;
end;
$$;

-- ------------------------------------------------------------------ 6. the EXCHANGE payment mode
do $$
declare
  constraint_name text;
begin
  for constraint_name in
    select conname from pg_constraint
    where conrelid = 'public.booking_payments'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) like '%FINANCE_DISBURSEMENT%'
  loop
    execute format('alter table public.booking_payments drop constraint %I', constraint_name);
  end loop;
end;
$$;
alter table public.booking_payments add constraint booking_payments_payment_mode_check check (
  payment_mode in ('CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'FINANCE_DISBURSEMENT', 'EXCHANGE', 'OTHER'));

-- An exchange credit is reversed only by the Exchange desk (cancelling the case after pickup).
do $patch$
declare
  definition text := pg_get_functiondef('public.void_booking_payment(uuid,text)'::regprocedure);
  old_text text := $o$  if payment_row.deleted_at is not null then
    return app_private.booking_payment_summary(booking_row) || jsonb_build_object('replayed', true);
  end if;$o$;
  new_text text := $n$  if payment_row.deleted_at is not null then
    return app_private.booking_payment_summary(booking_row) || jsonb_build_object('replayed', true);
  end if;
  if payment_row.payment_mode = 'EXCHANGE' then
    raise exception using errcode = '42501', message = 'EXCHANGE_CREDIT_FROM_EXCHANGE_DESK';
  end if;$n$;
begin
  if position('EXCHANGE_CREDIT_FROM_EXCHANGE_DESK' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'void_booking_payment anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ helpers
-- Exchange Manager-level people assign, approve prices above the limit and edit settings.
create or replace function app_private.is_exchange_lead(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.user_id = auth.uid() and assignment_row.active
      and assignment_row.organization_id = target_organization_id
      and role_row.role_key in ('exchange_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.is_exchange_lead(uuid) from public, anon, authenticated;

-- Same test for a named user (the report worker runs without a session).
create or replace function app_private.exchange_user_is_lead(target_organization_id uuid, target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.user_id = target_user_id and assignment_row.active
      and assignment_row.organization_id = target_organization_id
      and role_row.role_key in ('exchange_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.exchange_user_is_lead(uuid, uuid) from public, anon, authenticated;

-- People who work on the Exchange desk itself (not Sales asking for a valuation).
create or replace function app_private.is_exchange_desk(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.is_exchange_lead(target_organization_id) or exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.user_id = auth.uid() and assignment_row.active
      and assignment_row.organization_id = target_organization_id
      and role_row.role_key = 'exchange_executive');
$$;
revoke all on function app_private.is_exchange_desk(uuid) from public, anon, authenticated;

create or replace function app_private.exchange_actor_org(target_permission text)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  select profile_row.organization_id into organization from public.profiles profile_row
  where profile_row.id = auth.uid() and profile_row.active and profile_row.deleted_at is null;
  if organization is null or not app_private.has_permission(organization, target_permission) then
    raise exception using errcode = '42501', message = 'EXCHANGE_PERMISSION_REQUIRED';
  end if;
  return organization;
end;
$$;
revoke all on function app_private.exchange_actor_org(text) from public, anon, authenticated;

create or replace function app_private.ensure_exchange_defaults(target_organization_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.exchange_settings (organization_id) values (target_organization_id)
  on conflict (organization_id) do nothing;
$$;
revoke all on function app_private.ensure_exchange_defaults(uuid) from public, anon, authenticated;

-- The standard inspection, created once per case; points the dealership switched off are left out.
create or replace function app_private.ensure_exchange_inspection(target_case_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.exchange_inspection_items (organization_id, exchange_case_id, code, category, label, sort_order)
  select case_row.organization_id, case_row.id, point.code, point.category, point.label, point.sort_order
  from public.exchange_cases case_row
  left join public.exchange_settings settings on settings.organization_id = case_row.organization_id
  cross join (values
    ('BODY_PANELS', 'EXTERIOR', 'Body panels: dents and scratches', 1),
    ('REPAINT', 'EXTERIOR', 'Repainted panels', 2),
    ('RUST', 'EXTERIOR', 'Rust or corrosion', 3),
    ('BUMPERS', 'EXTERIOR', 'Bumpers and grille', 4),
    ('GLASS', 'EXTERIOR', 'Windshield and glass', 5),
    ('LIGHTS', 'EXTERIOR', 'Headlamps and tail lamps', 6),
    ('SEATS', 'INTERIOR', 'Seats and upholstery', 11),
    ('DASHBOARD', 'INTERIOR', 'Dashboard and controls', 12),
    ('AC', 'INTERIOR', 'AC cooling', 13),
    ('INFOTAINMENT', 'INTERIOR', 'Music system and screen', 14),
    ('ROOF_CARPET', 'INTERIOR', 'Roof liner and carpets', 15),
    ('FLOOD_SIGNS', 'INTERIOR', 'Smell or water marks (flood signs)', 16),
    ('ENGINE_START', 'ENGINE', 'Engine start and idle', 21),
    ('ENGINE_NOISE', 'ENGINE', 'Engine noise and smoke', 22),
    ('LEAKS', 'ENGINE', 'Oil or coolant leaks', 23),
    ('GEARBOX', 'ENGINE', 'Gearbox and clutch', 24),
    ('BATTERY', 'ENGINE', 'Battery', 25),
    ('SUSPENSION', 'UNDERBODY', 'Suspension and steering', 31),
    ('BRAKES', 'UNDERBODY', 'Brakes', 32),
    ('CHASSIS', 'UNDERBODY', 'Chassis and pillars (accident repair)', 33),
    ('EXHAUST', 'UNDERBODY', 'Exhaust', 34),
    ('TYRES', 'TYRES', 'Tyres: tread and age', 41),
    ('SPARE', 'TYRES', 'Spare wheel and tools', 42),
    ('WINDOWS_MIRRORS', 'ELECTRICAL', 'Power windows and mirrors', 51),
    ('WARNING_LIGHTS', 'ELECTRICAL', 'Warning lights on the dashboard', 52),
    ('HORN_WIPERS', 'ELECTRICAL', 'Horn and wipers', 53),
    ('SERVICE_HISTORY', 'HISTORY', 'Service history', 61),
    ('ODOMETER', 'HISTORY', 'Odometer reading looks genuine', 62),
    ('KEYS', 'HISTORY', 'Both keys available', 63),
    ('ACCIDENT', 'HISTORY', 'Accident history (insurance claims)', 64)
  ) as point(code, category, label, sort_order)
  where case_row.id = target_case_id
    and not point.code = any(coalesce(settings.disabled_points, '{}'))
  on conflict (exchange_case_id, code) do nothing;
end;
$$;
revoke all on function app_private.ensure_exchange_inspection(uuid) from public, anon, authenticated;

-- The papers taken from the owner. Loan papers count only when the car is on a loan.
create or replace function app_private.ensure_exchange_papers(target_case_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.exchange_paper_items (organization_id, exchange_case_id, code, label, sort_order, needed_for,
    optional, loan_only)
  select case_row.organization_id, case_row.id, paper.code, paper.label, paper.sort_order, paper.needed_for,
    paper.optional, paper.loan_only
  from public.exchange_cases case_row
  cross join (values
    ('RC_ORIGINAL', 'Original RC', 1, 'PICKUP', false, false),
    ('SECOND_KEY', 'Both keys', 2, 'PICKUP', false, false),
    ('OWNER_ID', 'Owner ID and address proof', 3, 'PICKUP', false, false),
    ('OWNER_PAN', 'Owner PAN', 4, 'PICKUP', false, false),
    ('FORM_29', 'Form 29, two copies signed', 5, 'PICKUP', false, false),
    ('FORM_30', 'Form 30 signed', 6, 'PICKUP', false, false),
    ('SALE_LETTER', 'Sale / delivery note signed by the owner', 7, 'PICKUP', false, false),
    ('INSURANCE_COPY', 'Insurance copy', 8, 'PICKUP', false, false),
    ('PUC', 'PUC certificate', 9, 'PICKUP', true, false),
    ('SERVICE_BOOK', 'Service book', 10, 'PICKUP', true, false),
    ('FORM_28', 'Form 28 NOC (other state or when asked)', 11, 'TRANSFER', true, false),
    ('FORM_35', 'Form 35 (loan closed)', 12, 'TRANSFER', false, true),
    ('BANK_NOC', 'Bank NOC and foreclosure letter', 13, 'TRANSFER', false, true)
  ) as paper(code, label, sort_order, needed_for, optional, loan_only)
  where case_row.id = target_case_id
  on conflict (exchange_case_id, code) do nothing;
end;
$$;
revoke all on function app_private.ensure_exchange_papers(uuid) from public, anon, authenticated;

-- Papers still missing for a stage ('PICKUP' or 'TRANSFER'), as labels. Empty when complete.
create or replace function app_private.exchange_papers_missing(case_row public.exchange_cases, target_stage text)
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(item.label order by item.sort_order), '{}')
  from public.exchange_paper_items item
  where item.exchange_case_id = case_row.id
    and not item.optional and not item.received and not item.not_applicable
    and (not item.loan_only or coalesce(case_row.hypothecated, false))
    and (target_stage = 'TRANSFER' or item.needed_for = 'PICKUP');
$$;
revoke all on function app_private.exchange_papers_missing(public.exchange_cases, text) from public, anon, authenticated;

create or replace function app_private.log_exchange_event(
  target_case public.exchange_cases, target_event text, target_from text, target_to text,
  target_note text, target_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.exchange_case_events (organization_id, exchange_case_id, event, from_status, to_status,
    actor_id, note, metadata)
  values (target_case.organization_id, target_case.id, target_event, target_from, target_to,
    auth.uid(), target_note, coalesce(target_metadata, '{}'::jsonb));
  update public.exchange_cases set last_activity_at = now() where id = target_case.id;
end;
$$;
revoke all on function app_private.log_exchange_event(public.exchange_cases, text, text, text, text, jsonb) from public, anon, authenticated;

-- Exchange people (managers and executives) who can work a branch.
create or replace function app_private.exchange_desk_users(target_organization_id uuid, target_branch_id uuid, leads_only boolean default false)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select distinct profile_row.id
  from public.profiles profile_row
  join public.user_role_assignments assignment_row
    on assignment_row.user_id = profile_row.id and assignment_row.active
   and assignment_row.organization_id = target_organization_id
  join public.roles role_row on role_row.id = assignment_row.role_id
  where profile_row.organization_id = target_organization_id and profile_row.active
    and profile_row.deleted_at is null
    and role_row.role_key = any(case when leads_only then array['exchange_manager']
                                     else array['exchange_manager', 'exchange_executive'] end)
    and (assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
         or assignment_row.scope_branch_id = target_branch_id
         or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')));
$$;
revoke all on function app_private.exchange_desk_users(uuid, uuid, boolean) from public, anon, authenticated;

-- One notification per person per event (dedupe), never to the person who acted.
create or replace function app_private.notify_exchange(
  target_case public.exchange_cases, target_users uuid[], target_event text, target_title text,
  target_body text, target_stage text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type,
    resource_id, dedupe_key)
  select target_case.organization_id, person.id, 'exchange.' || target_event, target_title, target_body,
    'exchange_case', target_case.id, 'exchange:' || target_case.id || ':' || target_stage || ':' || person.id
  from (select distinct unnest(target_users) as id) as person
  join public.profiles profile_row on profile_row.id = person.id
  where person.id is not null and person.id is distinct from auth.uid()
    and profile_row.active and profile_row.deleted_at is null
    and profile_row.organization_id = target_case.organization_id
  on conflict do nothing;
end;
$$;
revoke all on function app_private.notify_exchange(public.exchange_cases, uuid[], text, text, text, text) from public, anon, authenticated;

-- "2019 Maruti Swift VXI · KA01AB1234": the old car, as people say it.
create or replace function app_private.exchange_vehicle_label(case_row public.exchange_cases)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select nullif(btrim(concat_ws(' ', vehicle_row.model_year::text, vehicle_row.brand, vehicle_row.model, vehicle_row.variant)), '')
  from public.customer_vehicles vehicle_row where vehicle_row.id = case_row.vehicle_id;
$$;
revoke all on function app_private.exchange_vehicle_label(public.exchange_cases) from public, anon, authenticated;

-- The open exchange a booking is counting on: accepted, old car not handed in yet.
-- Delivery counts its net value (price less the loan the dealer pays off) as money to come, and
-- will not hand over the new car until the old one is in.
create or replace function app_private.booking_exchange_pending(target_booking_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('case_id', case_row.id, 'case_number', case_row.case_number,
    'agreed', case_row.accepted_value,
    'loan_payoff', case when coalesce(case_row.hypothecated, false) then coalesce(case_row.loan_outstanding, 0) else 0 end,
    'net', greatest(coalesce(case_row.accepted_value, 0)
                    - case when coalesce(case_row.hypothecated, false) then coalesce(case_row.loan_outstanding, 0) else 0 end, 0))
  from public.exchange_cases case_row
  where case_row.booking_id = target_booking_id and case_row.deleted_at is null and case_row.status = 'ACCEPTED'
  order by case_row.updated_at desc limit 1;
$$;
revoke all on function app_private.booking_exchange_pending(uuid) from public, anon, authenticated;

do $$
declare
  organization uuid;
  target uuid;
begin
  for organization in select distinct organization_id from public.exchange_cases
                      union select id from public.organizations loop
    perform app_private.ensure_exchange_defaults(organization);
  end loop;
  for target in select id from public.exchange_cases
                where deleted_at is null and status in ('REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED') loop
    perform app_private.ensure_exchange_inspection(target);
    perform app_private.ensure_exchange_papers(target);
  end loop;
end;
$$;
