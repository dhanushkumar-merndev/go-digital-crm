-- RTO desk foundation (AGENTS.md §25 RTO, §54.7 §26-30; owner plan 2026-12-16).
--
-- The old RTO case held a status moved by hand and one registration number. This turns it into
-- the registration desk a dealership runs under dealer-point registration (Vahan 4.0):
--
-- 1. rto_offices: the RTO offices the dealership registers at (state, code like KA-03, the
--    branches each serves).
-- 2. rto_settings: temporary-registration and choice-number validity, and when a case waiting on
--    Vahan or a plate needs attention.
-- 3. rto_fee_rates: road tax (% of the invoice value, by state, price band and fuel) and the fixed
--    fees (registration, smart card, number plate, temporary registration). Defaults are rough
--    figures for the demo states; the dealership edits them to its state's notice.
-- 4. rto_document_types: the papers per buyer (individual / company) and extra papers for a loan
--    (Form 34), BH series, a temporary registration and a choice number. One row can be filled from
--    the Insurance desk (the policy).
-- 5. rto_case_documents (unused until now, 0 rows) becomes the case's checklist.
-- 6. rto_case_payments: road tax and fees paid, one line each, with the Vahan receipt / e-challan.
-- 7. rto_cases gains registration type, office, buyer as on the invoice, invoice value and fuel,
--    car numbers, loan bank, choice number, amounts (quoted on the quotation, estimated, paid),
--    Vahan application and queries, temporary registration, number plate (HSRP) and RC card
--    steps, follow-up and close reason. Statuses become
--    DOCUMENTS -> SUBMITTED <-> QUERY_RAISED -> (TEMPORARY) -> REGISTERED -> COMPLETED, CANCELLED.
-- 8. rto_case_events: the timeline.
--
-- New tables are read only through the RTO RPCs (no direct grants), so the collected-vs-paid
-- figures reach only the RTO Manager.

-- ------------------------------------------------------------------ 1. offices
create table if not exists public.rto_offices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  state_code text not null check (state_code ~ '^[A-Z]{2}$'),
  code text not null check (code ~ '^[A-Z]{2}-?[0-9]{1,3}[A-Z]?$'),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  address text check (address is null or char_length(address) <= 400),
  contact_phone text check (contact_phone is null or char_length(contact_phone) <= 20),
  contact_email text check (contact_email is null or char_length(contact_email) <= 160),
  branch_ids uuid[] not null default '{}',
  notes text check (notes is null or char_length(notes) <= 1000),
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create unique index if not exists rto_offices_org_code_idx
  on public.rto_offices (organization_id, replace(code, '-', '')) where deleted_at is null;

-- ------------------------------------------------------------------ 2. settings
create table if not exists public.rto_settings (
  organization_id uuid primary key references public.organizations(id),
  tr_validity_days integer not null default 30 check (tr_validity_days between 7 and 180),
  choice_validity_days integer not null default 90 check (choice_validity_days between 7 and 365),
  vahan_alert_days integer not null default 3 check (vahan_alert_days between 1 and 30),
  plate_alert_days integer not null default 7 check (plate_alert_days between 1 and 60),
  version bigint not null default 1 check (version > 0),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------------ 3. fee rates
-- A ROAD_TAX row is a percent of the invoice value for one state (null = any state), price band
-- and fuel (null = any fuel). Other rows are a fixed amount per car.
create table if not exists public.rto_fee_rates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  fee_code text not null check (fee_code in ('ROAD_TAX', 'REGISTRATION', 'SMART_CARD', 'HSRP', 'TR', 'CESS', 'OTHER')),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  state_code text check (state_code is null or state_code ~ '^[A-Z]{2}$'),
  fuel text check (fuel is null or fuel in ('PETROL', 'DIESEL', 'CNG', 'ELECTRIC', 'HYBRID')),
  price_from numeric(14, 2) not null default 0 check (price_from >= 0),
  price_to numeric(14, 2) check (price_to is null or price_to > price_from),
  percent numeric(6, 3) check (percent is null or percent between 0 and 60),
  amount numeric(14, 2) check (amount is null or amount between 0 and 10000000),
  sort_order integer not null default 100,
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((fee_code = 'ROAD_TAX' and percent is not null) or (fee_code <> 'ROAD_TAX' and amount is not null))
);
create index if not exists rto_fee_rates_org_idx on public.rto_fee_rates (organization_id, fee_code, state_code);

-- ------------------------------------------------------------------ 4. document checklist types
create table if not exists public.rto_document_types (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  doc_group text not null check (doc_group in ('INDIVIDUAL', 'COMPANY', 'LOAN', 'BH', 'TEMPORARY', 'CHOICE_NUMBER')),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  auto_source text check (auto_source is null or auto_source in ('INSURANCE')),
  required boolean not null default true,
  sort_order integer not null default 100,
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists rto_document_types_name_idx
  on public.rto_document_types (organization_id, doc_group, lower(btrim(name)));

-- ------------------------------------------------------------------ 5. case documents
alter table public.rto_case_documents
  alter column object_file_id drop not null,
  alter column status set default 'MISSING',
  add column if not exists document_type_id uuid references public.rto_document_types(id),
  add column if not exists doc_group text not null default 'INDIVIDUAL',
  add column if not exists auto_source text,
  add column if not exists required boolean not null default true,
  add column if not exists sort_order integer not null default 100,
  add column if not exists note text,
  add column if not exists reject_reason text,
  add column if not exists uploaded_by uuid references public.profiles(id),
  add column if not exists uploaded_at timestamptz,
  add column if not exists verified_by uuid references public.profiles(id),
  add column if not exists verified_at timestamptz,
  add column if not exists superseded_at timestamptz,
  add column if not exists seen_offline boolean not null default false,
  add column if not exists version bigint not null default 1,
  add column if not exists updated_at timestamptz not null default now();

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'rto_case_documents_shape_check') then
    alter table public.rto_case_documents add constraint rto_case_documents_shape_check check (
      status in ('MISSING', 'RECEIVED', 'VERIFIED', 'REJECTED')
      and doc_group in ('INDIVIDUAL', 'COMPANY', 'LOAN', 'BH', 'TEMPORARY', 'CHOICE_NUMBER')
      and (auto_source is null or auto_source in ('INSURANCE'))
      and char_length(btrim(document_type)) between 2 and 120
      and (note is null or char_length(note) <= 500)
      and (reject_reason is null or char_length(reject_reason) <= 500)
      and version > 0
      and (status in ('MISSING', 'REJECTED') or object_file_id is not null or seen_offline)
    );
  end if;
end;
$$;
create unique index if not exists rto_case_documents_slot_idx
  on public.rto_case_documents (rto_case_id, doc_group, lower(btrim(document_type)))
  where superseded_at is null;
create index if not exists rto_case_documents_case_idx
  on public.rto_case_documents (organization_id, rto_case_id) where superseded_at is null;

-- ------------------------------------------------------------------ 6. case columns and statuses
alter table public.rto_cases
  add column if not exists registration_type text not null default 'PERMANENT',
  add column if not exists buyer_type text not null default 'INDIVIDUAL',
  add column if not exists rto_office_id uuid references public.rto_offices(id),
  add column if not exists buyer_name text,
  add column if not exists buyer_address text,
  add column if not exists invoice_value numeric(14, 2),
  add column if not exists fuel text,
  add column if not exists chassis_number text,
  add column if not exists engine_number text,
  add column if not exists hypothecation_bank text,
  add column if not exists choice_number text,
  add column if not exists choice_fee numeric(14, 2),
  add column if not exists choice_valid_until date,
  add column if not exists quoted_amount numeric(14, 2),
  add column if not exists estimated_amount numeric(14, 2),
  add column if not exists paid_amount numeric(14, 2) not null default 0,
  add column if not exists tax_paid_at timestamptz,
  add column if not exists application_number text,
  add column if not exists query_count integer not null default 0,
  add column if not exists query_reason text,
  add column if not exists query_raised_at timestamptz,
  add column if not exists tr_number text,
  add column if not exists tr_issued_at timestamptz,
  add column if not exists tr_valid_until date,
  add column if not exists registered_at timestamptz,
  add column if not exists plate_vendor text,
  add column if not exists plate_order_number text,
  add column if not exists plate_ordered_at timestamptz,
  add column if not exists plate_received_at timestamptz,
  add column if not exists plate_fitted_at timestamptz,
  add column if not exists plate_photo_file_id uuid references public.object_files(id),
  add column if not exists plate_fitment_uploaded_at timestamptz,
  add column if not exists rc_dispatched_at timestamptz,
  add column if not exists rc_tracking text,
  add column if not exists rc_sent_direct boolean not null default false,
  add column if not exists rc_received_at timestamptz,
  add column if not exists rc_handed_at timestamptz,
  add column if not exists rc_handed_to text,
  add column if not exists rc_ack_file_id uuid references public.object_files(id),
  add column if not exists close_reason text,
  add column if not exists closed_at timestamptz,
  add column if not exists closed_by uuid references public.profiles(id),
  add column if not exists next_followup_at timestamptz,
  add column if not exists followup_note text,
  add column if not exists claimed_at timestamptz,
  add column if not exists last_activity_at timestamptz;

alter table public.rto_cases drop constraint if exists rto_cases_workflow_check;
update public.rto_cases set status = 'DOCUMENTS' where status in ('NEW', 'DOCUMENTS_PENDING');
update public.rto_cases set status = 'SUBMITTED' where status = 'IN_PROCESS';
-- The remap queued the deferred cache trigger; run it now so the table can be altered again.
set constraints all immediate;
alter table public.rto_cases add constraint rto_cases_workflow_check check (
  version > 0
  and priority in ('LOW', 'NORMAL', 'HIGH', 'URGENT')
  and status in ('DOCUMENTS', 'SUBMITTED', 'QUERY_RAISED', 'TEMPORARY', 'REGISTERED', 'COMPLETED', 'CANCELLED')
  and (registration_number is null or char_length(btrim(registration_number)) between 4 and 24)
  and (completed_at is null or submitted_at is null or completed_at >= submitted_at)
  and (notes is null or char_length(btrim(notes)) <= 4000)
);
alter table public.rto_cases alter column status set default 'DOCUMENTS';
alter table public.rto_cases drop constraint if exists rto_cases_desk_check;
alter table public.rto_cases add constraint rto_cases_desk_check check (
  registration_type in ('PERMANENT', 'TEMPORARY', 'BH')
  and buyer_type in ('INDIVIDUAL', 'COMPANY')
  and (fuel is null or fuel in ('PETROL', 'DIESEL', 'CNG', 'ELECTRIC', 'HYBRID'))
  and (buyer_name is null or char_length(buyer_name) <= 160)
  and (buyer_address is null or char_length(buyer_address) <= 400)
  and (invoice_value is null or invoice_value between 0 and 1000000000)
  and (chassis_number is null or char_length(chassis_number) <= 40)
  and (engine_number is null or char_length(engine_number) <= 40)
  and (hypothecation_bank is null or char_length(hypothecation_bank) <= 160)
  and (choice_number is null or char_length(choice_number) between 1 and 24)
  and (choice_fee is null or choice_fee between 0 and 100000000)
  and (quoted_amount is null or quoted_amount between 0 and 100000000)
  and (estimated_amount is null or estimated_amount between 0 and 100000000)
  and paid_amount between 0 and 100000000
  and (application_number is null or char_length(application_number) between 3 and 60)
  and query_count between 0 and 100
  and (query_reason is null or char_length(query_reason) <= 500)
  and (tr_number is null or char_length(tr_number) between 4 and 30)
  and (plate_vendor is null or char_length(plate_vendor) <= 120)
  and (plate_order_number is null or char_length(plate_order_number) <= 80)
  and (rc_tracking is null or char_length(rc_tracking) <= 120)
  and (rc_handed_to is null or char_length(rc_handed_to) <= 160)
  and (close_reason is null or char_length(close_reason) <= 500)
  and (followup_note is null or char_length(followup_note) <= 500)
);
create index if not exists rto_cases_followup_idx
  on public.rto_cases (organization_id, next_followup_at)
  where deleted_at is null and next_followup_at is not null;
create index if not exists rto_cases_registration_idx
  on public.rto_cases (organization_id, upper(replace(registration_number, ' ', '')))
  where deleted_at is null and registration_number is not null;

-- ------------------------------------------------------------------ 7. payments
create table if not exists public.rto_case_payments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  rto_case_id uuid not null references public.rto_cases(id),
  fee_code text not null check (fee_code in ('ROAD_TAX', 'REGISTRATION', 'SMART_CARD', 'HSRP', 'TR', 'CHOICE_NUMBER', 'CESS', 'OTHER')),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  amount numeric(14, 2) not null check (amount between 0 and 100000000),
  paid_on date not null,
  payment_mode text not null default 'ONLINE' check (payment_mode in ('ONLINE', 'DD', 'CASH', 'OTHER')),
  reference text check (reference is null or char_length(reference) <= 120),
  receipt_file_id uuid references public.object_files(id),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  voided_at timestamptz,
  voided_by uuid references public.profiles(id),
  void_reason text check (void_reason is null or char_length(void_reason) <= 300)
);
create index if not exists rto_case_payments_case_idx
  on public.rto_case_payments (organization_id, rto_case_id) where voided_at is null;
create index if not exists rto_case_payments_org_idx
  on public.rto_case_payments (organization_id, paid_on) where voided_at is null;

-- ------------------------------------------------------------------ 8. timeline
create table if not exists public.rto_case_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  rto_case_id uuid not null references public.rto_cases(id),
  event text not null check (char_length(event) between 2 and 60),
  from_status text,
  to_status text,
  actor_id uuid references public.profiles(id),
  note text check (note is null or char_length(note) <= 2000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists rto_case_events_case_idx on public.rto_case_events (rto_case_id, created_at);
create index if not exists rto_case_events_org_idx on public.rto_case_events (organization_id, created_at desc);

-- ------------------------------------------------------------------ access
do $$
declare
  table_name text;
begin
  foreach table_name in array array['rto_offices', 'rto_settings', 'rto_fee_rates', 'rto_document_types',
    'rto_case_payments', 'rto_case_events']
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
revoke all on table public.rto_case_documents from anon, authenticated;

-- ------------------------------------------------------------------ helpers
-- RTO Manager-level people assign, see collected vs paid and edit offices, checklist and rates.
create or replace function app_private.is_rto_lead(target_organization_id uuid)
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
      and role_row.role_key in ('rto_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.is_rto_lead(uuid) from public, anon, authenticated;

-- Same test for a named user (the report worker runs without a session).
create or replace function app_private.rto_user_is_lead(target_organization_id uuid, target_user_id uuid)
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
      and role_row.role_key in ('rto_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.rto_user_is_lead(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.rto_actor_org(target_permission text)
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
    raise exception using errcode = '42501', message = 'RTO_PERMISSION_REQUIRED';
  end if;
  return organization;
end;
$$;
revoke all on function app_private.rto_actor_org(text) from public, anon, authenticated;

-- Defaults written once per dealership the first time RTO needs them.
create or replace function app_private.ensure_rto_defaults(target_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.rto_settings (organization_id) values (target_organization_id) on conflict do nothing;

  if not exists (select 1 from public.rto_document_types where organization_id = target_organization_id) then
    insert into public.rto_document_types (organization_id, doc_group, name, auto_source, required, sort_order)
    select target_organization_id, d.doc_group, d.name, d.auto_source, d.required, d.sort_order
    from (values
      ('INDIVIDUAL', 'Form 20 (signed by the buyer)', null, true, 10),
      ('INDIVIDUAL', 'Form 21 sale certificate', null, true, 20),
      ('INDIVIDUAL', 'Form 22 roadworthiness certificate', null, true, 30),
      ('INDIVIDUAL', 'Sale invoice', null, true, 40),
      ('INDIVIDUAL', 'Insurance policy', 'INSURANCE', true, 50),
      ('INDIVIDUAL', 'PAN card or Form 60', null, true, 60),
      ('INDIVIDUAL', 'Aadhaar / ID proof', null, true, 70),
      ('INDIVIDUAL', 'Address proof', null, true, 80),
      ('INDIVIDUAL', 'Passport-size photo and signature', null, false, 90),
      ('COMPANY', 'Form 20 (signed by the authorised signatory)', null, true, 10),
      ('COMPANY', 'Form 21 sale certificate', null, true, 20),
      ('COMPANY', 'Form 22 roadworthiness certificate', null, true, 30),
      ('COMPANY', 'Sale invoice', null, true, 40),
      ('COMPANY', 'Insurance policy', 'INSURANCE', true, 50),
      ('COMPANY', 'Company PAN', null, true, 60),
      ('COMPANY', 'GST certificate', null, true, 70),
      ('COMPANY', 'Certificate of incorporation / partnership deed', null, true, 80),
      ('COMPANY', 'Authority letter / board resolution', null, true, 90),
      ('COMPANY', 'Company address proof', null, true, 100),
      ('LOAN', 'Form 34 hypothecation (signed by buyer and bank)', null, true, 10),
      ('BH', 'Employer working certificate (BH series)', null, true, 10),
      ('BH', 'Employee ID card', null, true, 20),
      ('TEMPORARY', 'Temporary registration application', null, true, 10),
      ('TEMPORARY', 'Address proof in the other state', null, false, 20),
      ('CHOICE_NUMBER', 'Choice number allotment letter', null, true, 10),
      ('CHOICE_NUMBER', 'Choice number fee receipt', null, false, 20)
    ) as d(doc_group, name, auto_source, required, sort_order)
    on conflict do nothing;
  end if;

  if not exists (select 1 from public.rto_fee_rates where organization_id = target_organization_id) then
    -- Rough rates for the demo states and fixed fees for every state; edit to the state notice.
    insert into public.rto_fee_rates (organization_id, fee_code, name, state_code, fuel, price_from, price_to, percent, amount, sort_order)
    select target_organization_id, r.fee_code, r.name, r.state_code, r.fuel, r.price_from, r.price_to, r.percent, r.amount, r.sort_order
    from (values
      ('ROAD_TAX', 'Road tax up to ₹5 lakh', 'KA', null::text, 0::numeric, 500000::numeric, 13::numeric, null::numeric, 10),
      ('ROAD_TAX', 'Road tax ₹5–10 lakh', 'KA', null, 500000, 1000000, 14, null, 11),
      ('ROAD_TAX', 'Road tax ₹10–20 lakh', 'KA', null, 1000000, 2000000, 17, null, 12),
      ('ROAD_TAX', 'Road tax above ₹20 lakh', 'KA', null, 2000000, null, 18, null, 13),
      ('ROAD_TAX', 'Road tax, electric', 'KA', 'ELECTRIC', 0, null, 0, null, 14),
      ('ROAD_TAX', 'Road tax up to ₹10 lakh, petrol', 'MH', 'PETROL', 0, 1000000, 11, null, 20),
      ('ROAD_TAX', 'Road tax ₹10–20 lakh, petrol', 'MH', 'PETROL', 1000000, 2000000, 12, null, 21),
      ('ROAD_TAX', 'Road tax above ₹20 lakh, petrol', 'MH', 'PETROL', 2000000, null, 13, null, 22),
      ('ROAD_TAX', 'Road tax up to ₹10 lakh, diesel', 'MH', 'DIESEL', 0, 1000000, 13, null, 23),
      ('ROAD_TAX', 'Road tax ₹10–20 lakh, diesel', 'MH', 'DIESEL', 1000000, 2000000, 14, null, 24),
      ('ROAD_TAX', 'Road tax above ₹20 lakh, diesel', 'MH', 'DIESEL', 2000000, null, 15, null, 25),
      ('ROAD_TAX', 'Road tax, CNG', 'MH', 'CNG', 0, null, 7, null, 26),
      ('ROAD_TAX', 'Road tax, electric', 'MH', 'ELECTRIC', 0, null, 0, null, 27),
      ('ROAD_TAX', 'Road tax up to ₹10 lakh', 'TN', null, 0, 1000000, 12, null, 30),
      ('ROAD_TAX', 'Road tax above ₹10 lakh', 'TN', null, 1000000, null, 15, null, 31),
      ('ROAD_TAX', 'Road tax, electric', 'TN', 'ELECTRIC', 0, null, 0, null, 32),
      ('ROAD_TAX', 'Road tax up to ₹5 lakh', 'TS', null, 0, 500000, 13, null, 40),
      ('ROAD_TAX', 'Road tax ₹5–10 lakh', 'TS', null, 500000, 1000000, 14, null, 41),
      ('ROAD_TAX', 'Road tax ₹10–20 lakh', 'TS', null, 1000000, 2000000, 17, null, 42),
      ('ROAD_TAX', 'Road tax above ₹20 lakh', 'TS', null, 2000000, null, 18, null, 43),
      ('ROAD_TAX', 'Road tax, electric', 'TS', 'ELECTRIC', 0, null, 0, null, 44),
      ('ROAD_TAX', 'Road tax (any other state)', null, null, 0, null, 12, null, 90),
      ('REGISTRATION', 'Registration fee', null, null, 0, null, null, 600, 100),
      ('SMART_CARD', 'RC smart card fee', null, null, 0, null, null, 200, 110),
      ('HSRP', 'Number plate (HSRP)', null, null, 0, null, null, 650, 120),
      ('TR', 'Temporary registration fee', null, null, 0, null, null, 200, 130)
    ) as r(fee_code, name, state_code, fuel, price_from, price_to, percent, amount, sort_order);
  end if;
end;
$$;
revoke all on function app_private.ensure_rto_defaults(uuid) from public, anon, authenticated;

-- The bank financing the car (Form 34), once Finance has a loan approved.
-- Same source as the Insurance desk uses for the policy.
create or replace function app_private.rto_loan_bank(target_booking_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.insurance_loan_bank(target_booking_id);
$$;
revoke all on function app_private.rto_loan_bank(uuid) from public, anon, authenticated;

-- Brings a case's checklist in line with its buyer, loan, registration type and choice number,
-- and fills the policy row from the Insurance desk. Slots that no longer apply and were never
-- filled are retired (kept, marked superseded).
create or replace function app_private.sync_rto_case_checklist(target_case_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.rto_cases%rowtype;
  groups text[];
  policy_number text;
begin
  select * into case_row from public.rto_cases where id = target_case_id;
  if not found then
    return;
  end if;
  perform app_private.ensure_rto_defaults(case_row.organization_id);
  groups := array[case_row.buyer_type]
    || case when coalesce(case_row.hypothecation_bank, app_private.rto_loan_bank(case_row.booking_id)) is not null
            then array['LOAN'] else '{}'::text[] end
    || case when case_row.registration_type = 'BH' then array['BH'] else '{}'::text[] end
    || case when case_row.registration_type = 'TEMPORARY' then array['TEMPORARY'] else '{}'::text[] end
    || case when case_row.choice_number is not null then array['CHOICE_NUMBER'] else '{}'::text[] end;

  update public.rto_case_documents document_row
  set superseded_at = now(), updated_at = now()
  where document_row.rto_case_id = case_row.id and document_row.superseded_at is null
    and document_row.status = 'MISSING' and document_row.object_file_id is null
    and document_row.document_type_id is not null
    and not exists (
      select 1 from public.rto_document_types type_row
      where type_row.id = document_row.document_type_id and type_row.active
        and type_row.doc_group = any(groups));

  insert into public.rto_case_documents (organization_id, rto_case_id, document_type, document_type_id,
    doc_group, auto_source, required, sort_order, status)
  select case_row.organization_id, case_row.id, type_row.name, type_row.id, type_row.doc_group,
    type_row.auto_source, type_row.required, type_row.sort_order, 'MISSING'
  from public.rto_document_types type_row
  where type_row.organization_id = case_row.organization_id and type_row.active
    and type_row.doc_group = any(groups)
    and not exists (
      select 1 from public.rto_case_documents existing_row
      where existing_row.rto_case_id = case_row.id and existing_row.superseded_at is null
        and existing_row.doc_group = type_row.doc_group
        and lower(btrim(existing_row.document_type)) = lower(btrim(type_row.name)))
  on conflict do nothing;

  -- The policy row is ticked from the Insurance desk once the car is insured.
  if app_private.booking_insured(case_row.booking_id) then
    select coalesce(insurance_row.policy_number, 'customer''s own policy') into policy_number
    from public.insurance_cases insurance_row
    where insurance_row.booking_id = case_row.booking_id and insurance_row.deleted_at is null;
    update public.rto_case_documents
    set status = 'VERIFIED', seen_offline = true, verified_at = now(),
        note = 'From the Insurance desk: policy ' || policy_number, reject_reason = null,
        version = version + 1, updated_at = now()
    where rto_case_id = case_row.id and superseded_at is null and auto_source = 'INSURANCE'
      and status <> 'VERIFIED';
  end if;
end;
$$;
revoke all on function app_private.sync_rto_case_checklist(uuid) from public, anon, authenticated;

create or replace function app_private.log_rto_event(
  target_case public.rto_cases, target_event text, target_from text, target_to text,
  target_note text, target_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.rto_case_events (organization_id, rto_case_id, event, from_status, to_status,
    actor_id, note, metadata)
  values (target_case.organization_id, target_case.id, target_event, target_from, target_to,
    auth.uid(), target_note, coalesce(target_metadata, '{}'::jsonb));
  update public.rto_cases set last_activity_at = now() where id = target_case.id;
end;
$$;
revoke all on function app_private.log_rto_event(public.rto_cases, text, text, text, text, jsonb) from public, anon, authenticated;

-- RTO people (managers and executives) who can work a branch.
create or replace function app_private.rto_desk_users(target_organization_id uuid, target_branch_id uuid, leads_only boolean default false)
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
    and role_row.role_key = any(case when leads_only then array['rto_manager']
                                     else array['rto_manager', 'rto_executive'] end)
    and (assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
         or assignment_row.scope_branch_id = target_branch_id
         or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')));
$$;
revoke all on function app_private.rto_desk_users(uuid, uuid, boolean) from public, anon, authenticated;

-- One notification per person per event (dedupe), never to the person who acted.
create or replace function app_private.notify_rto(
  target_case public.rto_cases, target_users uuid[], target_event text, target_title text,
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
  select target_case.organization_id, person.id, 'rto.' || target_event, target_title, target_body,
    'rto_case', target_case.id, 'rto:' || target_case.id || ':' || target_stage || ':' || person.id
  from unnest(target_users) as person(id)
  join public.profiles profile_row on profile_row.id = person.id
  where person.id is not null and person.id is distinct from auth.uid()
    and profile_row.active and profile_row.deleted_at is null
    and profile_row.organization_id = target_case.organization_id
  on conflict do nothing;
end;
$$;
revoke all on function app_private.notify_rto(public.rto_cases, uuid[], text, text, text, text) from public, anon, authenticated;

-- Cleared for delivery: a permanent number is allotted, or a temporary registration is still
-- valid (owner decision 2026-12-16). Number plate and RC card may follow the delivery.
create or replace function app_private.booking_rto_cleared(target_booking_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.rto_cases case_row
                 where case_row.booking_id = target_booking_id and case_row.deleted_at is null
                   and (case_row.status in ('REGISTERED', 'COMPLETED')
                        or (case_row.status = 'TEMPORARY' and case_row.tr_number is not null
                            and case_row.tr_valid_until >= current_date)));
$$;
revoke all on function app_private.booking_rto_cleared(uuid) from public, anon, authenticated;

-- What the customer paid for registration on the booking's quotation ("RTO / registration").
create or replace function app_private.booking_quoted_rto(target_booking public.bookings)
returns numeric
language sql
stable
security definer
set search_path = ''
as $$
  select nullif(sum(item_row.unit_price * item_row.quantity + coalesce(item_row.adjustment, 0)), 0)
  from public.quotation_items item_row
  where item_row.quotation_id = target_booking.quotation_id and item_row.deleted_at is null
    and (item_row.item_type = 'RTO'
         or (item_row.item_type = 'OTHER' and (item_row.description ilike '%rto%' or item_row.description ilike '%registration%')));
$$;
revoke all on function app_private.booking_quoted_rto(public.bookings) from public, anon, authenticated;

-- The office a branch registers at: the first active office listing the branch.
create or replace function app_private.rto_office_for_branch(target_organization_id uuid, target_branch_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select office_row.id from public.rto_offices office_row
  where office_row.organization_id = target_organization_id and office_row.deleted_at is null
    and office_row.active and target_branch_id = any(office_row.branch_ids)
  order by office_row.created_at
  limit 1;
$$;
revoke all on function app_private.rto_office_for_branch(uuid, uuid) from public, anon, authenticated;

-- Fuel of the booked variant, from its specifications.
create or replace function app_private.rto_variant_fuel(target_variant_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when lower(variant_row.specifications->>'fuel') in ('electric', 'ev') then 'ELECTRIC'
    when lower(variant_row.specifications->>'fuel') like '%hybrid%' then 'HYBRID'
    when lower(variant_row.specifications->>'fuel') = 'diesel' then 'DIESEL'
    when lower(variant_row.specifications->>'fuel') = 'cng' then 'CNG'
    when lower(variant_row.specifications->>'fuel') = 'petrol' then 'PETROL'
    when variant_row.specifications ? 'battery_capacity' or variant_row.specifications ? 'battery_kwh' then 'ELECTRIC'
  end
  from public.vehicle_variants variant_row where variant_row.id = target_variant_id;
$$;
revoke all on function app_private.rto_variant_fuel(uuid) from public, anon, authenticated;

-- Road tax and fees for a case from its office's state, invoice value and fuel.
-- Returns {lines: [{fee_code, name, amount, percent?}], total}.
create or replace function app_private.rto_fee_estimate(case_row public.rto_cases)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  state text;
  lines jsonb := '[]'::jsonb;
  tax_rate public.rto_fee_rates%rowtype;
  fee_row public.rto_fee_rates%rowtype;
  total numeric := 0;
  amount numeric;
begin
  select office_row.state_code into state from public.rto_offices office_row where office_row.id = case_row.rto_office_id;
  if case_row.invoice_value is not null then
    -- The most specific road-tax row: this state over any state, this fuel over any fuel.
    select * into tax_rate from public.rto_fee_rates rate_row
    where rate_row.organization_id = case_row.organization_id and rate_row.active and rate_row.fee_code = 'ROAD_TAX'
      and (rate_row.state_code is null or rate_row.state_code = state)
      and (rate_row.fuel is null or rate_row.fuel = case_row.fuel)
      and case_row.invoice_value >= rate_row.price_from
      and (rate_row.price_to is null or case_row.invoice_value < rate_row.price_to)
    order by (rate_row.state_code is not null) desc, (rate_row.fuel is not null) desc, rate_row.sort_order
    limit 1;
    if found then
      -- BH series pays two years of tax up front instead of the one-time charge.
      amount := round(case_row.invoice_value * tax_rate.percent / 100
                      * case when case_row.registration_type = 'BH' then 2.0 / 15 else 1 end);
      lines := lines || jsonb_build_object('fee_code', 'ROAD_TAX', 'name', tax_rate.name, 'percent', tax_rate.percent,
        'amount', amount);
      total := total + amount;
    end if;
  end if;
  for fee_row in
    select distinct on (rate_row.fee_code) rate_row.* from public.rto_fee_rates rate_row
    where rate_row.organization_id = case_row.organization_id and rate_row.active and rate_row.fee_code <> 'ROAD_TAX'
      and (rate_row.state_code is null or rate_row.state_code = state)
      and (rate_row.fee_code <> 'TR' or case_row.registration_type = 'TEMPORARY')
    order by rate_row.fee_code, (rate_row.state_code is not null) desc, rate_row.sort_order
  loop
    lines := lines || jsonb_build_object('fee_code', fee_row.fee_code, 'name', fee_row.name, 'amount', fee_row.amount);
    total := total + fee_row.amount;
  end loop;
  if case_row.choice_fee is not null and case_row.choice_fee > 0 then
    lines := lines || jsonb_build_object('fee_code', 'CHOICE_NUMBER', 'name', 'Choice number fee', 'amount', case_row.choice_fee);
    total := total + case_row.choice_fee;
  end if;
  return jsonb_build_object('lines', lines, 'total', total, 'state_code', state);
end;
$$;
revoke all on function app_private.rto_fee_estimate(public.rto_cases) from public, anon, authenticated;

-- A registration number as Vahan writes it: KA03MX1234, or BH series 26BH1234AA. Spaces and
-- dashes are dropped; null when it does not look like one.
create or replace function app_private.rto_normalize_number(target text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when normalized ~ '^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{1,4}$' or normalized ~ '^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$'
      then normalized end
  from (select upper(regexp_replace(coalesce(target, ''), '[\s\-.]', '', 'g')) as normalized) value_row;
$$;
revoke all on function app_private.rto_normalize_number(text) from public, anon, authenticated;
