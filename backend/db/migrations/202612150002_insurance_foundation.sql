-- Insurance desk foundation (AGENTS.md §25 Insurance, §54.7 §21-25; owner plan 2026-12-15).
--
-- The old Insurance case held an insurer name, a policy number and two dates, moved by hand.
-- This turns it into the motor insurance desk a dealership runs:
--
-- 1. insurance_insurers: the insurers the dealership sells, by branch. insurance_insurer_payouts
--    holds the payout % (the commission an insurer pays the dealer, on the OD premium); only the
--    Insurance Manager reads it.
-- 2. insurance_settings: third-party and own-damage terms for a new car and the renewal window.
--    Defaults 3 years TP + 1 year OD (sources disagree on 3 or 4 years TP; it is a setting).
-- 3. insurance_cover_options: the four sections of the IRDAI four-layer policy (from 15 Dec
--    2026: I third-party, II occupants, III personal accident, IV own damage) and the add-ons.
-- 4. insurance_document_types: KYC checklist per buyer (individual / company), plus the papers
--    for moving an NCB from the old car and for a customer's own policy.
-- 5. insurance_case_documents (unused until now, 0 rows) becomes the case's checklist.
-- 6. insurance_quotes: quotes from several insurers for one case (IDV, OD, TP, PA, add-ons, NCB,
--    discount, GST, total, valid till).
-- 7. insurance_cases gains buyer type, own-policy flag, chosen quote, covers, Customer Option
--    Form / CIS, KYC reference, NCB, premium split, payment, proposal, cover note, chassis and
--    engine, OD and TP end, hypothecation, policy file, follow-up and close reason. New statuses:
--    PROPOSAL_SUBMITTED and OWN_POLICY (customer's own policy, checked by the desk).
-- 8. insurance_endorsements, insurance_case_payouts (Manager only), insurance_case_events
--    (timeline), insurance_renewals (OD renewal a year on).
--
-- New tables are read only through the insurance RPCs (no direct grants), so payout figures
-- never reach an Insurance Executive or a Sales Consultant even through the REST API.

-- ------------------------------------------------------------------ 1. insurers
create table if not exists public.insurance_insurers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  insurer_type text not null default 'PRIVATE' check (insurer_type in ('PRIVATE', 'PUBLIC_SECTOR', 'OTHER')),
  branch_ids uuid[],
  addons_offered text[] not null default '{}',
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
create unique index if not exists insurance_insurers_org_name_idx
  on public.insurance_insurers (organization_id, lower(btrim(name))) where deleted_at is null;

create table if not exists public.insurance_insurer_payouts (
  insurer_id uuid primary key references public.insurance_insurers(id),
  organization_id uuid not null references public.organizations(id),
  payout_percent numeric(5, 2) not null default 0 check (payout_percent between 0 and 50),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------------ 2. settings
create table if not exists public.insurance_settings (
  organization_id uuid primary key references public.organizations(id),
  tp_term_years integer not null default 3 check (tp_term_years between 1 and 5),
  od_term_years integer not null default 1 check (od_term_years between 1 and 5),
  renewal_window_days integer not null default 60 check (renewal_window_days between 15 and 120),
  version bigint not null default 1 check (version > 0),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------------ 3. covers and add-ons
create table if not exists public.insurance_cover_options (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  code text not null check (code ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  kind text not null check (kind in ('SECTION', 'ADDON')),
  mandatory boolean not null default false,
  description text check (description is null or char_length(description) <= 500),
  sort_order integer not null default 100,
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, code)
);

-- ------------------------------------------------------------------ 4. document checklist types
create table if not exists public.insurance_document_types (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  doc_group text not null check (doc_group in ('INDIVIDUAL', 'COMPANY', 'NCB_TRANSFER', 'OWN_POLICY')),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  required boolean not null default true,
  sort_order integer not null default 100,
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists insurance_document_types_name_idx
  on public.insurance_document_types (organization_id, doc_group, lower(btrim(name)));

-- ------------------------------------------------------------------ 5. case documents
alter table public.insurance_case_documents
  alter column object_file_id drop not null,
  alter column status set default 'MISSING',
  add column if not exists document_type_id uuid references public.insurance_document_types(id),
  add column if not exists doc_group text not null default 'INDIVIDUAL',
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
  if not exists (select 1 from pg_constraint where conname = 'insurance_case_documents_shape_check') then
    alter table public.insurance_case_documents add constraint insurance_case_documents_shape_check check (
      status in ('MISSING', 'RECEIVED', 'VERIFIED', 'REJECTED')
      and doc_group in ('INDIVIDUAL', 'COMPANY', 'NCB_TRANSFER', 'OWN_POLICY')
      and char_length(btrim(document_type)) between 2 and 120
      and (reject_reason is null or char_length(reject_reason) <= 500)
      and version > 0
      and (status in ('MISSING', 'REJECTED') or object_file_id is not null or seen_offline)
    );
  end if;
end;
$$;
create unique index if not exists insurance_case_documents_slot_idx
  on public.insurance_case_documents (insurance_case_id, doc_group, lower(btrim(document_type)))
  where superseded_at is null;
create index if not exists insurance_case_documents_case_idx
  on public.insurance_case_documents (organization_id, insurance_case_id) where superseded_at is null;

-- ------------------------------------------------------------------ 6. quotes
create table if not exists public.insurance_quotes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  insurance_case_id uuid not null references public.insurance_cases(id),
  insurer_id uuid references public.insurance_insurers(id),
  insurer_name text not null check (char_length(btrim(insurer_name)) between 2 and 160),
  quote_reference text check (quote_reference is null or char_length(quote_reference) <= 80),
  idv numeric(14, 2) check (idv is null or idv between 0 and 1000000000),
  od_premium numeric(14, 2) not null default 0 check (od_premium between 0 and 100000000),
  tp_premium numeric(14, 2) not null default 0 check (tp_premium between 0 and 100000000),
  pa_premium numeric(14, 2) not null default 0 check (pa_premium between 0 and 100000000),
  addon_premium numeric(14, 2) not null default 0 check (addon_premium between 0 and 100000000),
  addons jsonb not null default '[]'::jsonb check (jsonb_typeof(addons) = 'array'),
  ncb_percent numeric(5, 2) not null default 0 check (ncb_percent between 0 and 65),
  discount_amount numeric(14, 2) not null default 0 check (discount_amount between 0 and 100000000),
  gst_amount numeric(14, 2) not null default 0 check (gst_amount between 0 and 100000000),
  total_premium numeric(14, 2) not null check (total_premium between 0 and 100000000),
  valid_until date,
  status text not null default 'ACTIVE' check (status in ('ACTIVE', 'CHOSEN', 'WITHDRAWN')),
  shared_at timestamptz,
  version bigint not null default 1 check (version > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists insurance_quotes_case_idx
  on public.insurance_quotes (organization_id, insurance_case_id);
create index if not exists insurance_quotes_insurer_idx
  on public.insurance_quotes (organization_id, insurer_id, status);

-- ------------------------------------------------------------------ 7. case columns
alter table public.insurance_cases
  add column if not exists buyer_type text not null default 'INDIVIDUAL',
  add column if not exists own_policy boolean not null default false,
  add column if not exists insurer_id uuid references public.insurance_insurers(id),
  add column if not exists quoted_premium numeric(14, 2),
  add column if not exists chosen_quote_id uuid references public.insurance_quotes(id),
  add column if not exists covers text[] not null default '{}',
  add column if not exists option_form_at timestamptz,
  add column if not exists option_form_file_id uuid references public.object_files(id),
  add column if not exists cis_given_at timestamptz,
  add column if not exists kyc_reference text,
  add column if not exists ncb_percent numeric(5, 2),
  add column if not exists ncb_source text not null default 'NONE',
  add column if not exists previous_insurer text,
  add column if not exists previous_policy_number text,
  add column if not exists idv numeric(14, 2),
  add column if not exists od_premium numeric(14, 2),
  add column if not exists tp_premium numeric(14, 2),
  add column if not exists pa_premium numeric(14, 2),
  add column if not exists addon_premium numeric(14, 2),
  add column if not exists gst_amount numeric(14, 2),
  add column if not exists total_premium numeric(14, 2),
  add column if not exists premium_paid_amount numeric(14, 2),
  add column if not exists premium_payment_mode text,
  add column if not exists premium_payment_reference text,
  add column if not exists premium_paid_at date,
  add column if not exists proposal_number text,
  add column if not exists proposal_submitted_at timestamptz,
  add column if not exists cover_note_number text,
  add column if not exists chassis_number text,
  add column if not exists engine_number text,
  add column if not exists od_end date,
  add column if not exists tp_end date,
  add column if not exists hypothecation_bank text,
  add column if not exists hypothecation_on_policy boolean not null default false,
  add column if not exists policy_file_id uuid references public.object_files(id),
  add column if not exists issued_at timestamptz,
  add column if not exists close_reason text,
  add column if not exists closed_at timestamptz,
  add column if not exists closed_by uuid references public.profiles(id),
  add column if not exists next_followup_at timestamptz,
  add column if not exists followup_note text,
  add column if not exists documents_requested_at timestamptz,
  add column if not exists claimed_at timestamptz,
  add column if not exists last_activity_at timestamptz;

alter table public.insurance_cases drop constraint if exists insurance_cases_workflow_check;
alter table public.insurance_cases add constraint insurance_cases_workflow_check check (
  version > 0
  and priority in ('LOW', 'NORMAL', 'HIGH', 'URGENT')
  and status in ('QUOTE_PENDING', 'QUOTE_SHARED', 'CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED',
                 'POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')
  and (insurer is null or char_length(btrim(insurer)) between 2 and 160)
  and (policy_number is null or char_length(btrim(policy_number)) between 2 and 120)
  and (policy_end is null or policy_start is null or policy_end >= policy_start)
  and (notes is null or char_length(btrim(notes)) <= 4000)
);
alter table public.insurance_cases drop constraint if exists insurance_cases_policy_check;
alter table public.insurance_cases add constraint insurance_cases_policy_check check (
  buyer_type in ('INDIVIDUAL', 'COMPANY')
  and ncb_source in ('NONE', 'EXCHANGE', 'OLD_CAR')
  and (ncb_percent is null or ncb_percent between 0 and 65)
  and (premium_payment_mode is null or premium_payment_mode in ('DEALER_COLLECTED', 'CUSTOMER_DIRECT', 'FINANCE_FUNDED'))
  and (quoted_premium is null or quoted_premium between 0 and 100000000)
  and (idv is null or idv between 0 and 1000000000)
  and (od_premium is null or od_premium between 0 and 100000000)
  and (tp_premium is null or tp_premium between 0 and 100000000)
  and (pa_premium is null or pa_premium between 0 and 100000000)
  and (addon_premium is null or addon_premium between 0 and 100000000)
  and (gst_amount is null or gst_amount between 0 and 100000000)
  and (total_premium is null or total_premium between 0 and 100000000)
  and (premium_paid_amount is null or premium_paid_amount between 0 and 100000000)
  and (kyc_reference is null or char_length(kyc_reference) <= 80)
  and (previous_insurer is null or char_length(previous_insurer) <= 160)
  and (previous_policy_number is null or char_length(previous_policy_number) <= 120)
  and (premium_payment_reference is null or char_length(premium_payment_reference) <= 120)
  and (proposal_number is null or char_length(proposal_number) <= 80)
  and (cover_note_number is null or char_length(cover_note_number) <= 80)
  and (chassis_number is null or char_length(chassis_number) <= 40)
  and (engine_number is null or char_length(engine_number) <= 40)
  and (hypothecation_bank is null or char_length(hypothecation_bank) <= 160)
  and (od_end is null or policy_start is null or od_end >= policy_start)
  and (tp_end is null or policy_start is null or tp_end >= policy_start)
  and (close_reason is null or char_length(close_reason) <= 500)
  and (followup_note is null or char_length(followup_note) <= 500)
);
create index if not exists insurance_cases_followup_idx
  on public.insurance_cases (organization_id, next_followup_at)
  where deleted_at is null and next_followup_at is not null;
create index if not exists insurance_cases_od_end_idx
  on public.insurance_cases (organization_id, od_end)
  where deleted_at is null and od_end is not null;

-- ------------------------------------------------------------------ 8. endorsements, payout, timeline, renewals
create table if not exists public.insurance_endorsements (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  insurance_case_id uuid not null references public.insurance_cases(id),
  endorsement_type text not null check (endorsement_type in ('HYPOTHECATION', 'NAME', 'ADDRESS', 'CHASSIS_ENGINE', 'OTHER')),
  details text check (details is null or char_length(details) <= 1000),
  status text not null default 'REQUESTED' check (status in ('REQUESTED', 'DONE', 'CANCELLED')),
  endorsement_number text check (endorsement_number is null or char_length(endorsement_number) <= 80),
  file_id uuid references public.object_files(id),
  requested_by uuid references public.profiles(id),
  requested_at timestamptz not null default now(),
  completed_by uuid references public.profiles(id),
  completed_at timestamptz,
  version bigint not null default 1 check (version > 0),
  updated_at timestamptz not null default now()
);
create index if not exists insurance_endorsements_case_idx
  on public.insurance_endorsements (organization_id, insurance_case_id);

create table if not exists public.insurance_case_payouts (
  insurance_case_id uuid primary key references public.insurance_cases(id),
  organization_id uuid not null references public.organizations(id),
  payout_percent numeric(5, 2) check (payout_percent is null or payout_percent between 0 and 50),
  payout_expected numeric(14, 2) check (payout_expected is null or payout_expected >= 0),
  payout_received numeric(14, 2) check (payout_received is null or payout_received >= 0),
  payout_received_at date,
  payout_reference text check (payout_reference is null or char_length(payout_reference) <= 120),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);

create table if not exists public.insurance_case_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  insurance_case_id uuid not null references public.insurance_cases(id),
  event text not null check (char_length(event) between 2 and 60),
  from_status text,
  to_status text,
  actor_id uuid references public.profiles(id),
  note text check (note is null or char_length(note) <= 2000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists insurance_case_events_case_idx
  on public.insurance_case_events (insurance_case_id, created_at);
create index if not exists insurance_case_events_org_idx
  on public.insurance_case_events (organization_id, created_at desc);

-- One row per policy year that came up for renewal (keyed by the OD end it renews).
create table if not exists public.insurance_renewals (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  insurance_case_id uuid not null references public.insurance_cases(id),
  due_date date not null,
  status text not null default 'DUE' check (status in ('DUE', 'CONTACTED', 'QUOTED', 'RENEWED', 'LOST')),
  contacted_at timestamptz,
  quoted_insurer text check (quoted_insurer is null or char_length(quoted_insurer) <= 160),
  quoted_premium numeric(14, 2) check (quoted_premium is null or quoted_premium between 0 and 100000000),
  renewed_insurer text check (renewed_insurer is null or char_length(renewed_insurer) <= 160),
  renewed_policy_number text check (renewed_policy_number is null or char_length(renewed_policy_number) <= 120),
  renewed_premium numeric(14, 2) check (renewed_premium is null or renewed_premium between 0 and 100000000),
  renewed_od_end date,
  renewed_at timestamptz,
  lost_reason text check (lost_reason is null or char_length(lost_reason) <= 500),
  next_followup_at timestamptz,
  followup_note text check (followup_note is null or char_length(followup_note) <= 500),
  actor_id uuid references public.profiles(id),
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (insurance_case_id, due_date)
);
create index if not exists insurance_renewals_org_idx
  on public.insurance_renewals (organization_id, status, due_date);

-- ------------------------------------------------------------------ access
do $$
declare
  table_name text;
begin
  foreach table_name in array array['insurance_insurers', 'insurance_insurer_payouts', 'insurance_settings',
    'insurance_cover_options', 'insurance_document_types', 'insurance_quotes', 'insurance_endorsements',
    'insurance_case_payouts', 'insurance_case_events', 'insurance_renewals']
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
revoke all on table public.insurance_case_documents from anon, authenticated;

-- ------------------------------------------------------------------ helpers
-- Insurance Manager-level people assign, see payout and edit insurers.
create or replace function app_private.is_insurance_lead(target_organization_id uuid)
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
      and role_row.role_key in ('insurance_manager', 'client_admin', 'system_administrator')
  );
$$;
revoke all on function app_private.is_insurance_lead(uuid) from public, anon, authenticated;

-- Same test for a named user (the report worker runs without a session).
create or replace function app_private.insurance_user_is_lead(target_organization_id uuid, target_user_id uuid)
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
      and role_row.role_key in ('insurance_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.insurance_user_is_lead(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.insurance_actor_org(target_permission text)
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
    raise exception using errcode = '42501', message = 'INSURANCE_PERMISSION_REQUIRED';
  end if;
  return organization;
end;
$$;
revoke all on function app_private.insurance_actor_org(text) from public, anon, authenticated;

-- Defaults written once per dealership the first time Insurance needs them.
create or replace function app_private.ensure_insurance_defaults(target_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.insurance_settings (organization_id) values (target_organization_id)
  on conflict do nothing;

  if not exists (select 1 from public.insurance_cover_options where organization_id = target_organization_id) then
    insert into public.insurance_cover_options (organization_id, code, name, kind, mandatory, description, sort_order)
    select target_organization_id, defaults.code, defaults.name, defaults.kind, defaults.mandatory,
      defaults.description, defaults.sort_order
    from (values
      ('SECTION_TP', 'Section I: Third-party liability', 'SECTION', true,
       'Required by law: injury, death or property damage to others.', 10),
      ('SECTION_OCCUPANTS', 'Section II: Legal liability to occupants', 'SECTION', false,
       'Liability towards passengers in the car.', 20),
      ('SECTION_PA', 'Section III: Personal accident (owner-driver)', 'SECTION', false,
       'Accident cover for the owner-driver; skip only if the customer already has one.', 30),
      ('SECTION_OD', 'Section IV: Own damage', 'SECTION', false,
       'Damage to or loss of the customer''s own car.', 40),
      ('ZERO_DEP', 'Zero depreciation', 'ADDON', false, null, 110),
      ('ENGINE_PROTECT', 'Engine protection', 'ADDON', false, null, 120),
      ('RETURN_TO_INVOICE', 'Return to invoice', 'ADDON', false, null, 130),
      ('ROADSIDE_ASSIST', 'Roadside assistance', 'ADDON', false, null, 140),
      ('CONSUMABLES', 'Consumables', 'ADDON', false, null, 150),
      ('KEY_REPLACEMENT', 'Key replacement', 'ADDON', false, null, 160),
      ('TYRE_PROTECT', 'Tyre protection', 'ADDON', false, null, 170),
      ('NCB_PROTECT', 'NCB protection', 'ADDON', false, null, 180),
      ('PERSONAL_BELONGINGS', 'Personal belongings', 'ADDON', false, null, 190)
    ) as defaults(code, name, kind, mandatory, description, sort_order)
    on conflict do nothing;
  end if;

  if not exists (select 1 from public.insurance_document_types where organization_id = target_organization_id) then
    insert into public.insurance_document_types (organization_id, doc_group, name, required, sort_order)
    select target_organization_id, defaults.doc_group, defaults.name, defaults.required, defaults.sort_order
    from (values
      ('INDIVIDUAL', 'PAN card or Form 60', true, 10), ('INDIVIDUAL', 'Aadhaar card', true, 20),
      ('INDIVIDUAL', 'Address proof', true, 30), ('INDIVIDUAL', 'Passport-size photo', false, 40),
      ('INDIVIDUAL', 'Signed Customer Option Form', true, 50),
      ('INDIVIDUAL', 'Sale invoice / Form 21', true, 60),
      ('COMPANY', 'Company PAN', true, 10), ('COMPANY', 'GST certificate', true, 20),
      ('COMPANY', 'Certificate of incorporation / partnership deed', true, 30),
      ('COMPANY', 'Authorised signatory KYC (PAN + Aadhaar)', true, 40),
      ('COMPANY', 'Authority letter / board resolution', false, 50),
      ('COMPANY', 'Signed Customer Option Form', true, 60),
      ('COMPANY', 'Sale invoice / Form 21', true, 70),
      ('NCB_TRANSFER', 'Previous policy copy', true, 10),
      ('NCB_TRANSFER', 'NCB certificate / retention letter', true, 20),
      ('NCB_TRANSFER', 'Old car RC or sale proof', true, 30),
      ('OWN_POLICY', 'Policy copy', true, 10),
      ('OWN_POLICY', 'Premium receipt', false, 20)
    ) as defaults(doc_group, name, required, sort_order)
    on conflict do nothing;
  end if;
end;
$$;
revoke all on function app_private.ensure_insurance_defaults(uuid) from public, anon, authenticated;

-- Brings a case's checklist in line with its buyer type, NCB transfer and own-policy flag.
-- Slots that no longer apply and were never filled are retired (kept, marked superseded).
create or replace function app_private.sync_insurance_case_checklist(target_case_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.insurance_cases%rowtype;
  groups text[];
begin
  select * into case_row from public.insurance_cases where id = target_case_id;
  if not found then
    return;
  end if;
  perform app_private.ensure_insurance_defaults(case_row.organization_id);
  -- A customer's own policy needs only its own papers; otherwise the buyer's KYC, plus the NCB
  -- papers when a no-claim bonus moves from the old car.
  groups := case when case_row.own_policy then array['OWN_POLICY']
                  else array[case_row.buyer_type]
                       || case when case_row.ncb_source <> 'NONE' then array['NCB_TRANSFER'] else '{}'::text[] end
            end;

  update public.insurance_case_documents document_row
  set superseded_at = now(), updated_at = now()
  where document_row.insurance_case_id = case_row.id and document_row.superseded_at is null
    and document_row.status = 'MISSING' and document_row.object_file_id is null
    and document_row.document_type_id is not null
    and not exists (
      select 1 from public.insurance_document_types type_row
      where type_row.id = document_row.document_type_id and type_row.active
        and type_row.doc_group = any(groups));

  insert into public.insurance_case_documents (organization_id, insurance_case_id, document_type,
    document_type_id, doc_group, required, sort_order, status)
  select case_row.organization_id, case_row.id, type_row.name, type_row.id, type_row.doc_group,
    type_row.required, type_row.sort_order, 'MISSING'
  from public.insurance_document_types type_row
  where type_row.organization_id = case_row.organization_id and type_row.active
    and type_row.doc_group = any(groups)
    and not exists (
      select 1 from public.insurance_case_documents existing_row
      where existing_row.insurance_case_id = case_row.id and existing_row.superseded_at is null
        and existing_row.doc_group = type_row.doc_group
        and lower(btrim(existing_row.document_type)) = lower(btrim(type_row.name)))
  on conflict do nothing;
end;
$$;
revoke all on function app_private.sync_insurance_case_checklist(uuid) from public, anon, authenticated;

create or replace function app_private.log_insurance_event(
  target_case public.insurance_cases, target_event text, target_from text, target_to text,
  target_note text, target_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.insurance_case_events (organization_id, insurance_case_id, event, from_status, to_status,
    actor_id, note, metadata)
  values (target_case.organization_id, target_case.id, target_event, target_from, target_to,
    auth.uid(), target_note, coalesce(target_metadata, '{}'::jsonb));
  update public.insurance_cases set last_activity_at = now() where id = target_case.id;
end;
$$;
revoke all on function app_private.log_insurance_event(public.insurance_cases, text, text, text, text, jsonb) from public, anon, authenticated;

-- Insurance people (managers and executives) who can work a branch.
create or replace function app_private.insurance_desk_users(target_organization_id uuid, target_branch_id uuid, leads_only boolean default false)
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
    and role_row.role_key = any(case when leads_only then array['insurance_manager']
                                     else array['insurance_manager', 'insurance_executive'] end)
    and (assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
         or assignment_row.scope_branch_id = target_branch_id
         or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')));
$$;
revoke all on function app_private.insurance_desk_users(uuid, uuid, boolean) from public, anon, authenticated;

-- One notification per person per event (dedupe), never to the person who acted.
create or replace function app_private.notify_insurance(
  target_case public.insurance_cases, target_users uuid[], target_event text, target_title text,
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
  select target_case.organization_id, person.id, 'insurance.' || target_event, target_title, target_body,
    'insurance_case', target_case.id, 'insurance:' || target_case.id || ':' || target_stage || ':' || person.id
  from unnest(target_users) as person(id)
  join public.profiles profile_row on profile_row.id = person.id
  where person.id is not null and person.id is distinct from auth.uid()
    and profile_row.active and profile_row.deleted_at is null
    and profile_row.organization_id = target_case.organization_id
  on conflict do nothing;
end;
$$;
revoke all on function app_private.notify_insurance(public.insurance_cases, uuid[], text, text, text, text) from public, anon, authenticated;

-- Insured: the dealer's policy is issued, or the customer's own policy was checked
-- (owner decision 2026-12-15). RTO and Delivery read this; they block on it in their own passes.
create or replace function app_private.booking_insured(target_booking_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.insurance_cases case_row
                 where case_row.booking_id = target_booking_id and case_row.deleted_at is null
                   and case_row.status in ('POLICY_ISSUED', 'OWN_POLICY'));
$$;
revoke all on function app_private.booking_insured(uuid) from public, anon, authenticated;
