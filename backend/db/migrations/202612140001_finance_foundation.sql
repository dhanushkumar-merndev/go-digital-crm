-- Finance desk foundation (AGENTS.md §25 Finance, §54.7 §16-20; owner plan 2026-12-14).
--
-- The old Finance case held four fields and a hand-moved status. This turns it into the loan
-- desk a dealership actually runs:
--
-- 1. finance_lenders: the banks / NBFCs / captive financiers the dealership works with, by
--    branch. finance_lender_payouts holds the payout % (the commission a lender pays the
--    dealer); only the Finance Manager reads it. finance_lender_schemes: rate offers per lender.
-- 2. finance_document_types: the document checklist per applicant type (Salaried,
--    Self-employed, Company, Co-applicant). Defaults are seeded per dealership on first use.
-- 3. finance_case_documents (unused until now, 0 rows) becomes the case's checklist: each
--    required document is MISSING -> RECEIVED (file) -> VERIFIED, or REJECTED with a reason.
--    seen_offline: the original was checked in person and no copy was kept.
-- 4. finance_applications: one case can be sent to several lenders. Each application is
--    SUBMITTED -> UNDER_REVIEW -> QUERY_RAISED -> APPROVED / REJECTED / WITHDRAWN.
-- 5. finance_cases gains the loan (amount, down payment, tenure, rate, EMI, fee), eligibility
--    (credit score, income, existing EMIs), co-applicant, the chosen offer, the bank's DO
--    (Delivery Order), disbursement, follow-up and close reason. Two new statuses:
--    QUERY_RAISED (a lender asked for something) and DO_RECEIVED (finance cleared for delivery).
--    finance_case_payouts holds the expected / received payout (Finance Manager only).
-- 6. finance_case_events: the case timeline.
--
-- New tables are read only through the finance RPCs (no direct grants), so payout figures never
-- reach a Finance Executive or a Sales Consultant even through the REST API.

-- ------------------------------------------------------------------ 1. lenders
create table if not exists public.finance_lenders (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  lender_type text not null default 'BANK' check (lender_type in ('BANK', 'NBFC', 'CAPTIVE', 'OTHER')),
  branch_ids uuid[],
  contact_name text check (contact_name is null or char_length(contact_name) <= 120),
  contact_phone text check (contact_phone is null or char_length(contact_phone) <= 20),
  contact_email text check (contact_email is null or char_length(contact_email) <= 160),
  notes text check (notes is null or char_length(notes) <= 1000),
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (organization_id, id)
);
create unique index if not exists finance_lenders_org_name_idx
  on public.finance_lenders (organization_id, lower(btrim(name))) where deleted_at is null;

create table if not exists public.finance_lender_payouts (
  lender_id uuid primary key references public.finance_lenders(id),
  organization_id uuid not null references public.organizations(id),
  payout_percent numeric(5, 2) not null default 0 check (payout_percent between 0 and 20),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);

create table if not exists public.finance_lender_schemes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  lender_id uuid not null references public.finance_lenders(id),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  interest_rate numeric(5, 2) check (interest_rate is null or interest_rate between 0 and 40),
  max_tenure_months integer check (max_tenure_months is null or max_tenure_months between 6 and 120),
  valid_until date,
  model_ids uuid[],
  notes text check (notes is null or char_length(notes) <= 500),
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists finance_lender_schemes_lender_idx
  on public.finance_lender_schemes (organization_id, lender_id) where active;

-- ------------------------------------------------------------------ 2. document checklist types
create table if not exists public.finance_document_types (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  applicant_type text not null check (applicant_type in ('SALARIED', 'SELF_EMPLOYED', 'COMPANY', 'CO_APPLICANT')),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  required boolean not null default true,
  sort_order integer not null default 100,
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists finance_document_types_name_idx
  on public.finance_document_types (organization_id, applicant_type, lower(btrim(name)));

-- ------------------------------------------------------------------ 3. case documents
alter table public.finance_case_documents
  alter column object_file_id drop not null,
  alter column status set default 'MISSING',
  add column if not exists document_type_id uuid references public.finance_document_types(id),
  add column if not exists applicant_role text not null default 'APPLICANT',
  add column if not exists required boolean not null default true,
  add column if not exists sort_order integer not null default 100,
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
  if not exists (select 1 from pg_constraint where conname = 'finance_case_documents_shape_check') then
    alter table public.finance_case_documents add constraint finance_case_documents_shape_check check (
      status in ('MISSING', 'RECEIVED', 'VERIFIED', 'REJECTED')
      and applicant_role in ('APPLICANT', 'CO_APPLICANT')
      and char_length(btrim(document_type)) between 2 and 120
      and (reject_reason is null or char_length(reject_reason) <= 500)
      and version > 0
      and (status in ('MISSING', 'REJECTED') or object_file_id is not null or seen_offline)
    );
  end if;
end;
$$;
create unique index if not exists finance_case_documents_slot_idx
  on public.finance_case_documents (finance_case_id, applicant_role, lower(btrim(document_type)))
  where superseded_at is null;
create index if not exists finance_case_documents_case_idx
  on public.finance_case_documents (organization_id, finance_case_id) where superseded_at is null;

-- ------------------------------------------------------------------ 4. applications
create table if not exists public.finance_applications (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  finance_case_id uuid not null references public.finance_cases(id),
  lender_id uuid references public.finance_lenders(id),
  lender_name text not null check (char_length(btrim(lender_name)) between 2 and 160),
  customer_own_bank boolean not null default false,
  scheme_id uuid references public.finance_lender_schemes(id),
  application_number text check (application_number is null or char_length(application_number) <= 80),
  status text not null default 'SUBMITTED'
    check (status in ('SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED', 'APPROVED', 'REJECTED', 'WITHDRAWN')),
  requested_amount numeric(14, 2) check (requested_amount is null or requested_amount between 0 and 1000000000),
  sanctioned_amount numeric(14, 2) check (sanctioned_amount is null or sanctioned_amount between 0 and 1000000000),
  interest_rate numeric(5, 2) check (interest_rate is null or interest_rate between 0 and 40),
  tenure_months integer check (tenure_months is null or tenure_months between 6 and 120),
  emi numeric(14, 2) check (emi is null or emi >= 0),
  processing_fee numeric(14, 2) check (processing_fee is null or processing_fee >= 0),
  query_text text check (query_text is null or char_length(query_text) <= 1000),
  query_raised_at timestamptz,
  query_resolved_at timestamptz,
  rejection_reason text check (rejection_reason is null or char_length(rejection_reason) <= 500),
  submitted_at timestamptz not null default now(),
  decided_at timestamptz,
  version bigint not null default 1 check (version > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists finance_applications_case_idx
  on public.finance_applications (organization_id, finance_case_id);
create index if not exists finance_applications_lender_idx
  on public.finance_applications (organization_id, lender_id, status);

-- ------------------------------------------------------------------ 5. case columns
alter table public.finance_cases
  add column if not exists applicant_type text not null default 'SALARIED',
  add column if not exists has_co_applicant boolean not null default false,
  add column if not exists co_applicant_name text,
  add column if not exists co_applicant_relation text,
  add column if not exists credit_score integer,
  add column if not exists monthly_income numeric(14, 2),
  add column if not exists existing_emi numeric(14, 2),
  add column if not exists employer_name text,
  add column if not exists on_road_price numeric(14, 2),
  add column if not exists loan_amount numeric(14, 2),
  add column if not exists down_payment numeric(14, 2),
  add column if not exists tenure_months integer,
  add column if not exists interest_rate numeric(5, 2),
  add column if not exists emi numeric(14, 2),
  add column if not exists processing_fee numeric(14, 2),
  add column if not exists chosen_application_id uuid references public.finance_applications(id),
  add column if not exists do_number text,
  add column if not exists do_amount numeric(14, 2),
  add column if not exists do_date date,
  add column if not exists do_file_id uuid references public.object_files(id),
  add column if not exists hypothecation_bank text,
  add column if not exists disbursed_amount numeric(14, 2),
  add column if not exists disbursement_utr text,
  add column if not exists disbursement_payment_id uuid references public.booking_payments(id),
  add column if not exists close_reason text,
  add column if not exists closed_at timestamptz,
  add column if not exists closed_by uuid references public.profiles(id),
  add column if not exists next_followup_at timestamptz,
  add column if not exists followup_note text,
  add column if not exists documents_requested_at timestamptz,
  add column if not exists claimed_at timestamptz,
  add column if not exists last_activity_at timestamptz;

alter table public.finance_cases drop constraint if exists finance_cases_workflow_check;
alter table public.finance_cases add constraint finance_cases_workflow_check check (
  version > 0
  and priority in ('LOW', 'NORMAL', 'HIGH', 'URGENT')
  and status in ('DOCUMENTS_PENDING', 'APPLICATION_SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED',
                 'APPROVED', 'DO_RECEIVED', 'DISBURSED', 'REJECTED', 'CANCELLED')
  and (lender is null or char_length(btrim(lender)) between 2 and 160)
  and (application_reference is null or char_length(btrim(application_reference)) between 2 and 120)
  and (approved_amount is null or approved_amount between 0 and 10000000000)
  and (notes is null or char_length(btrim(notes)) <= 4000)
);
alter table public.finance_cases drop constraint if exists finance_cases_loan_check;
alter table public.finance_cases add constraint finance_cases_loan_check check (
  applicant_type in ('SALARIED', 'SELF_EMPLOYED', 'COMPANY')
  and (credit_score is null or credit_score between 300 and 900)
  and (monthly_income is null or monthly_income between 0 and 1000000000)
  and (existing_emi is null or existing_emi between 0 and 1000000000)
  and (on_road_price is null or on_road_price between 0 and 1000000000)
  and (loan_amount is null or loan_amount between 0 and 1000000000)
  and (down_payment is null or down_payment between 0 and 1000000000)
  and (tenure_months is null or tenure_months between 6 and 120)
  and (interest_rate is null or interest_rate between 0 and 40)
  and (emi is null or emi >= 0)
  and (processing_fee is null or processing_fee >= 0)
  and (do_amount is null or do_amount between 0 and 1000000000)
  and (disbursed_amount is null or disbursed_amount between 0 and 1000000000)
  and (co_applicant_name is null or char_length(co_applicant_name) <= 120)
  and (co_applicant_relation is null or char_length(co_applicant_relation) <= 60)
  and (employer_name is null or char_length(employer_name) <= 160)
  and (do_number is null or char_length(do_number) <= 80)
  and (hypothecation_bank is null or char_length(hypothecation_bank) <= 160)
  and (disbursement_utr is null or char_length(disbursement_utr) <= 80)
  and (close_reason is null or char_length(close_reason) <= 500)
  and (followup_note is null or char_length(followup_note) <= 500)
);
create index if not exists finance_cases_followup_idx
  on public.finance_cases (organization_id, next_followup_at)
  where deleted_at is null and next_followup_at is not null;

create table if not exists public.finance_case_payouts (
  finance_case_id uuid primary key references public.finance_cases(id),
  organization_id uuid not null references public.organizations(id),
  payout_percent numeric(5, 2) check (payout_percent is null or payout_percent between 0 and 20),
  payout_expected numeric(14, 2) check (payout_expected is null or payout_expected >= 0),
  payout_received numeric(14, 2) check (payout_received is null or payout_received >= 0),
  payout_received_at date,
  payout_reference text check (payout_reference is null or char_length(payout_reference) <= 120),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------------ 6. timeline
create table if not exists public.finance_case_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  finance_case_id uuid not null references public.finance_cases(id),
  event text not null check (char_length(event) between 2 and 60),
  from_status text,
  to_status text,
  actor_id uuid references public.profiles(id),
  note text check (note is null or char_length(note) <= 2000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists finance_case_events_case_idx
  on public.finance_case_events (finance_case_id, created_at);
create index if not exists finance_case_events_org_idx
  on public.finance_case_events (organization_id, created_at desc);

-- ------------------------------------------------------------------ access
do $$
declare
  table_name text;
begin
  foreach table_name in array array['finance_lenders', 'finance_lender_payouts', 'finance_lender_schemes',
    'finance_document_types', 'finance_applications', 'finance_case_payouts', 'finance_case_events']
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
-- The checklist was never read directly; keep it RPC-only like the rest.
revoke all on table public.finance_case_documents from anon, authenticated;

-- ------------------------------------------------------------------ helpers
-- Finance Manager-level people assign, see payout and edit lenders.
create or replace function app_private.is_finance_lead(target_organization_id uuid)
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
      and role_row.role_key in ('finance_manager', 'client_admin', 'system_administrator')
  );
$$;
revoke all on function app_private.is_finance_lead(uuid) from public, anon, authenticated;

create or replace function app_private.finance_actor_org(target_permission text)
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
    raise exception using errcode = '42501', message = 'FINANCE_PERMISSION_REQUIRED';
  end if;
  return organization;
end;
$$;
revoke all on function app_private.finance_actor_org(text) from public, anon, authenticated;

-- Default checklists, written once per dealership the first time Finance needs them.
create or replace function app_private.ensure_finance_document_types(target_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.finance_document_types where organization_id = target_organization_id) then
    return;
  end if;
  insert into public.finance_document_types (organization_id, applicant_type, name, required, sort_order)
  select target_organization_id, defaults.applicant_type, defaults.name, defaults.required, defaults.sort_order
  from (values
    ('SALARIED', 'PAN card', true, 10), ('SALARIED', 'Aadhaar card', true, 20),
    ('SALARIED', 'Address proof', true, 30), ('SALARIED', 'Passport-size photo', true, 40),
    ('SALARIED', 'Salary slips (last 3 months)', true, 50),
    ('SALARIED', 'Bank statement (last 6 months)', true, 60),
    ('SALARIED', 'Form 16 / ITR (last 2 years)', false, 70),
    ('SALARIED', 'Employee ID card', false, 80),
    ('SELF_EMPLOYED', 'PAN card', true, 10), ('SELF_EMPLOYED', 'Aadhaar card', true, 20),
    ('SELF_EMPLOYED', 'Address proof', true, 30), ('SELF_EMPLOYED', 'Passport-size photo', true, 40),
    ('SELF_EMPLOYED', 'ITR with computation (last 2 years)', true, 50),
    ('SELF_EMPLOYED', 'Bank statement (last 12 months)', true, 60),
    ('SELF_EMPLOYED', 'Business proof (GST / Udyam / shop licence)', true, 70),
    ('SELF_EMPLOYED', 'Office address proof', false, 80),
    ('COMPANY', 'Company PAN', true, 10), ('COMPANY', 'GST certificate', true, 20),
    ('COMPANY', 'Certificate of incorporation / partnership deed', true, 30),
    ('COMPANY', 'MOA & AOA', false, 40), ('COMPANY', 'Board resolution', true, 50),
    ('COMPANY', 'Audited financials (last 2 years)', true, 60),
    ('COMPANY', 'Bank statement (last 12 months)', true, 70),
    ('COMPANY', 'Authorised signatory KYC (PAN + Aadhaar)', true, 80),
    ('COMPANY', 'Office address proof', false, 90),
    ('CO_APPLICANT', 'PAN card', true, 10), ('CO_APPLICANT', 'Aadhaar card', true, 20),
    ('CO_APPLICANT', 'Address proof', true, 30), ('CO_APPLICANT', 'Passport-size photo', true, 40),
    ('CO_APPLICANT', 'Income proof', false, 50)
  ) as defaults(applicant_type, name, required, sort_order)
  on conflict do nothing;
end;
$$;
revoke all on function app_private.ensure_finance_document_types(uuid) from public, anon, authenticated;

-- Brings a case's checklist in line with its applicant type and co-applicant. Slots that no
-- longer apply and were never filled are retired (kept, marked superseded), never deleted.
create or replace function app_private.sync_finance_case_checklist(target_case_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.finance_cases%rowtype;
begin
  select * into case_row from public.finance_cases where id = target_case_id;
  if not found then
    return;
  end if;
  perform app_private.ensure_finance_document_types(case_row.organization_id);

  update public.finance_case_documents document_row
  set superseded_at = now(), updated_at = now()
  where document_row.finance_case_id = case_row.id and document_row.superseded_at is null
    and document_row.status = 'MISSING' and document_row.object_file_id is null
    and document_row.document_type_id is not null
    and not exists (
      select 1 from public.finance_document_types type_row
      where type_row.id = document_row.document_type_id and type_row.active
        and ((document_row.applicant_role = 'APPLICANT' and type_row.applicant_type = case_row.applicant_type)
             or (document_row.applicant_role = 'CO_APPLICANT' and type_row.applicant_type = 'CO_APPLICANT'
                 and case_row.has_co_applicant)));

  insert into public.finance_case_documents (organization_id, finance_case_id, document_type,
    document_type_id, applicant_role, required, sort_order, status)
  select case_row.organization_id, case_row.id, type_row.name, type_row.id,
    case when type_row.applicant_type = 'CO_APPLICANT' then 'CO_APPLICANT' else 'APPLICANT' end,
    type_row.required, type_row.sort_order, 'MISSING'
  from public.finance_document_types type_row
  where type_row.organization_id = case_row.organization_id and type_row.active
    and (type_row.applicant_type = case_row.applicant_type
         or (type_row.applicant_type = 'CO_APPLICANT' and case_row.has_co_applicant))
    and not exists (
      select 1 from public.finance_case_documents existing_row
      where existing_row.finance_case_id = case_row.id and existing_row.superseded_at is null
        and existing_row.applicant_role = case when type_row.applicant_type = 'CO_APPLICANT' then 'CO_APPLICANT' else 'APPLICANT' end
        and lower(btrim(existing_row.document_type)) = lower(btrim(type_row.name)))
  on conflict do nothing;
end;
$$;
revoke all on function app_private.sync_finance_case_checklist(uuid) from public, anon, authenticated;

create or replace function app_private.log_finance_event(
  target_case public.finance_cases, target_event text, target_from text, target_to text,
  target_note text, target_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.finance_case_events (organization_id, finance_case_id, event, from_status, to_status,
    actor_id, note, metadata)
  values (target_case.organization_id, target_case.id, target_event, target_from, target_to,
    auth.uid(), target_note, coalesce(target_metadata, '{}'::jsonb));
  update public.finance_cases set last_activity_at = now() where id = target_case.id;
end;
$$;
revoke all on function app_private.log_finance_event(public.finance_cases, text, text, text, text, jsonb) from public, anon, authenticated;

-- Finance people (managers and executives) who can work a branch.
create or replace function app_private.finance_desk_users(target_organization_id uuid, target_branch_id uuid, leads_only boolean default false)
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
    and role_row.role_key = any(case when leads_only then array['finance_manager']
                                     else array['finance_manager', 'finance_executive'] end)
    and (assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
         or assignment_row.scope_branch_id = target_branch_id
         or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')));
$$;
revoke all on function app_private.finance_desk_users(uuid, uuid, boolean) from public, anon, authenticated;

-- One notification per person per event (dedupe), never to the person who acted.
create or replace function app_private.notify_finance(
  target_case public.finance_cases, target_users uuid[], target_event text, target_title text,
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
  select target_case.organization_id, person.id, 'finance.' || target_event, target_title, target_body,
    'finance_case', target_case.id, 'finance:' || target_case.id || ':' || target_stage || ':' || person.id
  from unnest(target_users) as person(id)
  join public.profiles profile_row on profile_row.id = person.id
  where person.id is not null and person.id is distinct from auth.uid()
    and profile_row.active and profile_row.deleted_at is null
    and profile_row.organization_id = target_case.organization_id
  on conflict do nothing;
end;
$$;
revoke all on function app_private.notify_finance(public.finance_cases, uuid[], text, text, text, text) from public, anon, authenticated;

-- Finance is cleared for delivery when no loan is needed, or the bank's DO is in
-- (owner decision 2026-12-14), or the loan is already disbursed.
create or replace function app_private.booking_finance_cleared(target_booking_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when not coalesce(booking_row.finance_required, false) then true
    else exists (select 1 from public.finance_cases case_row
                 where case_row.booking_id = booking_row.id and case_row.deleted_at is null
                   and case_row.status in ('DO_RECEIVED', 'DISBURSED'))
  end
  from public.bookings booking_row where booking_row.id = target_booking_id;
$$;
revoke all on function app_private.booking_finance_cleared(uuid) from public, anon, authenticated;

-- EMI for a reducing-balance loan; null when the inputs are incomplete.
create or replace function app_private.finance_emi(principal numeric, annual_rate numeric, months integer)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case
    when principal is null or principal <= 0 or months is null or months <= 0 or annual_rate is null then null
    when annual_rate = 0 then round(principal / months, 2)
    else round(principal * (annual_rate / 1200) * power(1 + annual_rate / 1200, months)
               / (power(1 + annual_rate / 1200, months) - 1), 2)
  end;
$$;
