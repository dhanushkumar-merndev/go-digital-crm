-- Delivery desk foundation (AGENTS.md §25 Delivery, §54.7 §36-41; owner plan 2026-12-16).
--
-- The old delivery case held a status moved by hand, a fixed five-line checklist and a date. This
-- turns it into the handover desk a dealership runs:
--
-- 1. delivery_settings: slot length, the hours the delivery bays are open, how far ahead to book.
-- 2. delivery_bays: the bays (or delivery lounges) of each showroom.
-- 3. delivery_slots: a bay booked for a delivery. An exclusion constraint keeps one booking per
--    bay and time, so two customers are never given the same bay.
-- 4. delivery_case_events: the timeline.
-- 5. delivery_checklist_items gains codes, order and "not needed": the standard car-preparation
--    and documents lists.
-- 6. pdi_inspections gains the technician who checked the car.
-- 7. delivery_cases gains the promised date, handover record (odometer, fuel, keys, documents
--    handed, walk-around, photos, gate pass), the Delivery Manager's payment override, follow-up and
--    close reason. Statuses become WAITING -> PREPARING -> READY -> DELIVERED, CANCELLED; a booked
--    slot is not a status.
--
-- Readiness is computed, never stored: car allocated, loan cleared, insured, registered, paid,
-- accessories fitted, PDI passed, car prepared, documents ready (app_private.delivery_readiness).
-- New tables are read only through the Delivery RPCs (no direct grants).

create extension if not exists btree_gist with schema extensions;

-- ------------------------------------------------------------------ 1. settings
create table if not exists public.delivery_settings (
  organization_id uuid primary key references public.organizations(id),
  slot_minutes integer not null default 60 check (slot_minutes between 15 and 240),
  day_start time not null default '09:30',
  day_end time not null default '19:00',
  days_ahead integer not null default 45 check (days_ahead between 1 and 180),
  version bigint not null default 1 check (version > 0),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now(),
  check (day_end > day_start)
);

-- ------------------------------------------------------------------ 2. bays
create table if not exists public.delivery_bays (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  name text not null check (char_length(btrim(name)) between 2 and 60),
  active boolean not null default true,
  sort_order integer not null default 0,
  version bigint not null default 1 check (version > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create unique index if not exists delivery_bays_name_idx
  on public.delivery_bays (organization_id, branch_id, lower(btrim(name))) where deleted_at is null;
create index if not exists delivery_bays_branch_idx
  on public.delivery_bays (organization_id, branch_id, sort_order) where deleted_at is null;

-- ------------------------------------------------------------------ 3. case columns and statuses
alter table public.delivery_cases
  add column if not exists promised_date date,
  add column if not exists claimed_at timestamptz,
  add column if not exists ready_at timestamptz,
  add column if not exists payment_override_at timestamptz,
  add column if not exists payment_override_by uuid references public.profiles(id),
  add column if not exists payment_override_reason text,
  add column if not exists odometer_km integer,
  add column if not exists fuel_level text,
  add column if not exists keys_handed smallint,
  add column if not exists walkaround_done boolean not null default false,
  add column if not exists app_setup_done boolean not null default false,
  add column if not exists first_service_due date,
  add column if not exists received_by_name text,
  add column if not exists handed_documents text[] not null default '{}',
  add column if not exists photo_file_ids uuid[] not null default '{}',
  add column if not exists gate_pass_number text,
  add column if not exists delivered_by uuid references public.profiles(id),
  add column if not exists reschedule_count integer not null default 0,
  add column if not exists close_reason text,
  add column if not exists closed_at timestamptz,
  add column if not exists closed_by uuid references public.profiles(id),
  add column if not exists next_followup_at timestamptz,
  add column if not exists followup_note text,
  add column if not exists last_activity_at timestamptz;

alter table public.delivery_cases drop constraint if exists delivery_cases_workflow_check;
do $$
declare
  constraint_name text;
begin
  -- The old unnamed status check.
  for constraint_name in
    select conname from pg_constraint
    where conrelid = 'public.delivery_cases'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) like '%CHECKLIST_PENDING%'
  loop
    execute format('alter table public.delivery_cases drop constraint %I', constraint_name);
  end loop;
end;
$$;
-- READY/SCHEDULED are re-checked in part 2 once readiness exists. The car and booking already
-- match these statuses, so the car trigger stays out of the remap.
alter table public.delivery_cases disable trigger delivery_cases_sync_car;
update public.delivery_cases set status = 'WAITING' where status = 'PLANNING';
update public.delivery_cases set status = 'PREPARING' where status = 'CHECKLIST_PENDING';
update public.delivery_cases set status = 'READY' where status = 'SCHEDULED';
update public.delivery_cases
set promised_date = coalesce(promised_date, booking_row.expected_delivery_date),
    last_activity_at = coalesce(last_activity_at, delivery_cases.updated_at),
    delivered_by = case when delivery_cases.status = 'DELIVERED' then coalesce(delivered_by, delivery_cases.assigned_user_id) end,
    close_reason = case when delivery_cases.status = 'CANCELLED' then coalesce(close_reason, 'Closed before the Delivery desk') end,
    closed_at = case when delivery_cases.status = 'CANCELLED' then coalesce(closed_at, delivery_cases.updated_at) end
from public.bookings booking_row
where booking_row.id = delivery_cases.booking_id;
-- The remap queued the deferred cache trigger; run it now so the table can be altered again.
set constraints all immediate;
alter table public.delivery_cases enable trigger delivery_cases_sync_car;
alter table public.delivery_cases add constraint delivery_cases_workflow_check check (
  version > 0
  and priority in ('LOW', 'NORMAL', 'HIGH', 'URGENT')
  and status in ('WAITING', 'PREPARING', 'READY', 'DELIVERED', 'CANCELLED')
  and (notes is null or char_length(btrim(notes)) <= 4000)
);
alter table public.delivery_cases alter column status set default 'WAITING';
alter table public.delivery_cases drop constraint if exists delivery_cases_desk_check;
alter table public.delivery_cases add constraint delivery_cases_desk_check check (
  (fuel_level is null or fuel_level in ('RESERVE', 'QUARTER', 'HALF', 'THREE_QUARTER', 'FULL'))
  and (odometer_km is null or odometer_km between 0 and 5000)
  and (keys_handed is null or keys_handed between 0 and 4)
  and (received_by_name is null or char_length(received_by_name) <= 160)
  and (payment_override_reason is null or char_length(payment_override_reason) between 3 and 500)
  and (gate_pass_number is null or char_length(gate_pass_number) between 4 and 40)
  and cardinality(handed_documents) <= 40
  and cardinality(photo_file_ids) <= 12
  and reschedule_count between 0 and 1000
  and (close_reason is null or char_length(close_reason) <= 500)
  and (followup_note is null or char_length(followup_note) <= 500)
);
create unique index if not exists delivery_cases_gate_pass_idx
  on public.delivery_cases (organization_id, gate_pass_number) where gate_pass_number is not null;
create index if not exists delivery_cases_followup_idx
  on public.delivery_cases (organization_id, next_followup_at)
  where deleted_at is null and next_followup_at is not null;
create index if not exists delivery_cases_promised_idx
  on public.delivery_cases (organization_id, promised_date)
  where deleted_at is null and status in ('WAITING', 'PREPARING', 'READY');

-- ------------------------------------------------------------------ 4. slots
create table if not exists public.delivery_slots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  delivery_case_id uuid not null references public.delivery_cases(id),
  bay_id uuid not null references public.delivery_bays(id),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'BOOKED' check (status in ('BOOKED', 'MOVED', 'CANCELLED', 'USED')),
  customer_informed_at timestamptz,
  informed_channel text check (informed_channel is null or informed_channel in ('CALL', 'WHATSAPP', 'SMS', 'EMAIL', 'IN_PERSON')),
  informed_by uuid references public.profiles(id),
  note text check (note is null or char_length(note) <= 500),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  closed_by uuid references public.profiles(id),
  close_reason text check (close_reason is null or char_length(close_reason) <= 300),
  check (ends_at > starts_at and ends_at <= starts_at + interval '8 hours'),
  constraint delivery_slots_no_overlap exclude using gist (
    bay_id with =, tstzrange(starts_at, ends_at, '[)') with &&
  ) where (status = 'BOOKED')
);
create unique index if not exists delivery_slots_one_booked_idx
  on public.delivery_slots (delivery_case_id) where status = 'BOOKED';
create index if not exists delivery_slots_day_idx
  on public.delivery_slots (organization_id, branch_id, starts_at) where status in ('BOOKED', 'USED');

-- ------------------------------------------------------------------ 5. checklist
alter table public.delivery_checklist_items
  add column if not exists item_code text,
  add column if not exists sort_order integer not null default 0,
  add column if not exists optional boolean not null default false,
  add column if not exists not_applicable boolean not null default false,
  add column if not exists retired_at timestamptz;
create unique index if not exists delivery_checklist_items_code_idx
  on public.delivery_checklist_items (delivery_id, item_code) where item_code is not null and retired_at is null;
create index if not exists delivery_checklist_items_case_idx
  on public.delivery_checklist_items (organization_id, delivery_id) where retired_at is null;

-- ------------------------------------------------------------------ 6. PDI
alter table public.pdi_inspections
  add column if not exists technician_name text check (technician_name is null or char_length(btrim(technician_name)) between 2 and 120),
  add column if not exists completed_by uuid references public.profiles(id);

-- ------------------------------------------------------------------ 7. timeline
create table if not exists public.delivery_case_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  delivery_case_id uuid not null references public.delivery_cases(id),
  event text not null check (char_length(event) between 2 and 60),
  from_status text,
  to_status text,
  actor_id uuid references public.profiles(id),
  note text check (note is null or char_length(note) <= 2000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists delivery_case_events_case_idx on public.delivery_case_events (delivery_case_id, created_at);
create index if not exists delivery_case_events_org_idx on public.delivery_case_events (organization_id, created_at desc);

-- ------------------------------------------------------------------ access
do $$
declare
  table_name text;
begin
  foreach table_name in array array['delivery_settings', 'delivery_bays', 'delivery_slots', 'delivery_case_events']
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

-- ------------------------------------------------------------------ helpers
-- Delivery Manager-level people assign, override payment and edit bays and settings.
create or replace function app_private.is_delivery_lead(target_organization_id uuid)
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
      and role_row.role_key in ('delivery_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.is_delivery_lead(uuid) from public, anon, authenticated;

-- Same test for a named user (the report worker runs without a session).
create or replace function app_private.delivery_user_is_lead(target_organization_id uuid, target_user_id uuid)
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
      and role_row.role_key in ('delivery_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.delivery_user_is_lead(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.delivery_actor_org(target_permission text)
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
    raise exception using errcode = '42501', message = 'DELIVERY_PERMISSION_REQUIRED';
  end if;
  return organization;
end;
$$;
revoke all on function app_private.delivery_actor_org(text) from public, anon, authenticated;

-- Defaults written once per dealership: settings and two bays per showroom.
create or replace function app_private.ensure_delivery_defaults(target_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.delivery_settings (organization_id) values (target_organization_id)
  on conflict (organization_id) do nothing;
  insert into public.delivery_bays (organization_id, branch_id, name, sort_order)
  select branch_row.organization_id, branch_row.id, bay.name, bay.sort_order
  from public.branches branch_row
  cross join (values ('Delivery bay 1', 1), ('Delivery bay 2', 2)) as bay(name, sort_order)
  where branch_row.organization_id = target_organization_id and branch_row.deleted_at is null
    and not exists (select 1 from public.delivery_bays bay_row
                    where bay_row.organization_id = branch_row.organization_id
                      and bay_row.branch_id = branch_row.id);
end;
$$;
revoke all on function app_private.ensure_delivery_defaults(uuid) from public, anon, authenticated;

-- The standard car-preparation and documents lists. Adds what a case is missing; never removes.
create or replace function app_private.ensure_delivery_checklist(target_case_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.delivery_checklist_items (organization_id, delivery_id, category, item, item_code,
    sort_order, optional)
  select case_row.organization_id, case_row.id, item.category, item.label, item.code, item.sort_order, item.optional
  from public.delivery_cases case_row
  cross join (values
    ('PREPARATION', 'CAR_TO_YARD', 'Car moved to the delivery yard', 1, false),
    ('PREPARATION', 'WASH', 'Washed and polished', 2, false),
    ('PREPARATION', 'INTERIOR', 'Interior cleaned, seat covers and films removed', 3, false),
    ('PREPARATION', 'FUEL', 'Fuel filled or battery charged', 4, false),
    ('PREPARATION', 'PLATES', 'Number plates or temporary registration sticker fitted', 5, false),
    ('PREPARATION', 'ACCESSORIES_ON_CAR', 'Accessories checked on the car', 6, true),
    ('PREPARATION', 'TOOL_KIT', 'Tool kit, spare wheel and floor mats in the car', 7, false),
    ('DOCUMENTS', 'INVOICE', 'Tax invoice', 11, false),
    ('DOCUMENTS', 'INSURANCE_POLICY', 'Insurance policy', 12, false),
    ('DOCUMENTS', 'RC_OR_TR', 'RC or temporary registration', 13, false),
    ('DOCUMENTS', 'FORM_22', 'Form 22 (roadworthiness certificate)', 14, false),
    ('DOCUMENTS', 'WARRANTY_BOOK', 'Warranty and service book', 15, false),
    ('DOCUMENTS', 'OWNERS_MANUAL', 'Owner''s manual', 16, false),
    ('DOCUMENTS', 'ACCESSORIES_INVOICE', 'Accessories invoice', 17, true),
    ('DOCUMENTS', 'EW_RSA', 'Extended warranty / roadside assistance card', 18, true),
    ('DOCUMENTS', 'FASTAG', 'FASTag', 19, true),
    ('DOCUMENTS', 'SECOND_KEY', 'Second key', 20, false)
  ) as item(category, code, label, sort_order, optional)
  where case_row.id = target_case_id
    and not exists (select 1 from public.delivery_checklist_items existing
                    where existing.delivery_id = case_row.id and existing.item_code = item.code
                      and existing.retired_at is null);
end;
$$;
revoke all on function app_private.ensure_delivery_checklist(uuid) from public, anon, authenticated;

-- The standard multi-point PDI, created once per case (same points as the old PDI dialog).
create or replace function app_private.ensure_delivery_pdi(target_case_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.delivery_cases%rowtype;
  inspection uuid;
begin
  select * into case_row from public.delivery_cases where id = target_case_id;
  select id into inspection from public.pdi_inspections
  where organization_id = case_row.organization_id and delivery_id = case_row.id;
  if inspection is not null then
    return inspection;
  end if;
  insert into public.pdi_inspections (organization_id, delivery_id, booking_id, inspector_id, status)
  values (case_row.organization_id, case_row.id, case_row.booking_id, auth.uid(), 'PENDING')
  returning id into inspection;
  insert into public.pdi_checklist_items (organization_id, inspection_id, category, item_name)
  select case_row.organization_id, inspection, point.category, point.item_name
  from (values
    ('EXTERIOR', 'Body panel alignment & gap tolerances'),
    ('EXTERIOR', 'Paint finish & clear coat inspection'),
    ('EXTERIOR', 'Windshield, rear glass & door windows'),
    ('EXTERIOR', 'Headlamps, tail lights, indicators & hazard lights'),
    ('EXTERIOR', 'Door latches, bonnet & boot lid seals'),
    ('INTERIOR', 'Dashboard, steering & console switches'),
    ('INTERIOR', 'Touchscreen infotainment & audio speakers'),
    ('INTERIOR', 'Seat adjustments, headrests & upholstery'),
    ('INTERIOR', 'Seat belts, pretensioners & child safety locks'),
    ('INTERIOR', 'AC & climate control cooling & blower modes'),
    ('MECHANICAL', 'Engine oil level & dipstick check'),
    ('MECHANICAL', 'Coolant, brake fluid & washer reservoir levels'),
    ('MECHANICAL', 'Battery terminal tightness & health check'),
    ('MECHANICAL', 'Brake pedal feel & handbrake holding bite'),
    ('MECHANICAL', 'Engine idle sound & exhaust emission check'),
    ('ELECTRICAL', 'Dual horn & windshield wiper/washer blades'),
    ('ELECTRICAL', 'Reverse parking camera & ultrasonic sensors'),
    ('ELECTRICAL', 'All 4 power windows & ORVM power fold'),
    ('ELECTRICAL', 'Cabin lights, USB ports & 12V sockets'),
    ('WHEELS_TYRES', 'Tyre pressure (incl. spare) & wheel nut torque'),
    ('WHEELS_TYRES', 'Tyre tread, sidewalls & wheel rims')
  ) as point(category, item_name);
  return inspection;
end;
$$;
revoke all on function app_private.ensure_delivery_pdi(uuid) from public, anon, authenticated;

create or replace function app_private.log_delivery_event(
  target_case public.delivery_cases, target_event text, target_from text, target_to text,
  target_note text, target_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.delivery_case_events (organization_id, delivery_case_id, event, from_status, to_status,
    actor_id, note, metadata)
  values (target_case.organization_id, target_case.id, target_event, target_from, target_to,
    auth.uid(), target_note, coalesce(target_metadata, '{}'::jsonb));
  update public.delivery_cases set last_activity_at = now() where id = target_case.id;
end;
$$;
revoke all on function app_private.log_delivery_event(public.delivery_cases, text, text, text, text, jsonb) from public, anon, authenticated;

-- Delivery people (managers and executives) who can work a branch.
create or replace function app_private.delivery_desk_users(target_organization_id uuid, target_branch_id uuid, leads_only boolean default false)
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
    and role_row.role_key = any(case when leads_only then array['delivery_manager']
                                     else array['delivery_manager', 'delivery_executive'] end)
    and (assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
         or assignment_row.scope_branch_id = target_branch_id
         or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')));
$$;
revoke all on function app_private.delivery_desk_users(uuid, uuid, boolean) from public, anon, authenticated;

-- Customer Relationship people who look after a branch (told when a car is delivered).
create or replace function app_private.customer_care_users(target_organization_id uuid, target_branch_id uuid)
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
    and role_row.role_key in ('customer_relationship_manager', 'customer_relationship_executive')
    and (assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
         or assignment_row.scope_branch_id = target_branch_id
         or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')));
$$;
revoke all on function app_private.customer_care_users(uuid, uuid) from public, anon, authenticated;

-- One notification per person per event (dedupe), never to the person who acted.
create or replace function app_private.notify_delivery(
  target_case public.delivery_cases, target_users uuid[], target_event text, target_title text,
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
  select target_case.organization_id, person.id, 'delivery.' || target_event, target_title, target_body,
    'delivery_case', target_case.id, 'delivery:' || target_case.id || ':' || target_stage || ':' || person.id
  from (select distinct unnest(target_users) as id) as person
  join public.profiles profile_row on profile_row.id = person.id
  where person.id is not null and person.id is distinct from auth.uid()
    and profile_row.active and profile_row.deleted_at is null
    and profile_row.organization_id = target_case.organization_id
  on conflict do nothing;
end;
$$;
revoke all on function app_private.notify_delivery(public.delivery_cases, uuid[], text, text, text, text) from public, anon, authenticated;

-- Money for one booking: what is payable, paid, still due, and how much of it the bank's DO
-- covers (DO received, not yet disbursed into the booking). Covered when nothing is due beyond the
-- pending DO, or when the Delivery Manager overrode it on the case.
create or replace function app_private.delivery_payment_position(case_row public.delivery_cases)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  booking_row public.bookings%rowtype;
  summary jsonb;
  do_pending numeric := 0;
  balance numeric;
begin
  select * into booking_row from public.bookings where id = case_row.booking_id;
  if not found then
    return jsonb_build_object('payable', 0, 'paid', 0, 'balance', 0, 'do_pending', 0, 'due_now', 0,
      'covered', true, 'overridden', false);
  end if;
  summary := app_private.booking_payment_summary(booking_row);
  balance := (summary->>'balance')::numeric;
  select coalesce(sum(coalesce(finance_row.do_amount, finance_row.approved_amount, finance_row.loan_amount, 0)), 0)
    into do_pending
  from public.finance_cases finance_row
  where finance_row.organization_id = booking_row.organization_id and finance_row.booking_id = booking_row.id
    and finance_row.deleted_at is null and finance_row.status = 'DO_RECEIVED';
  do_pending := least(do_pending, balance);
  return jsonb_build_object(
    'payable', (summary->>'payable')::numeric,
    'paid', (summary->>'paid')::numeric,
    'balance', balance,
    'do_pending', do_pending,
    'due_now', greatest(balance - do_pending, 0),
    'covered', balance - do_pending <= 0 or case_row.payment_override_at is not null,
    'overridden', case_row.payment_override_at is not null and balance - do_pending > 0,
    'override_reason', case_row.payment_override_reason,
    'override_at', case_row.payment_override_at
  );
end;
$$;
revoke all on function app_private.delivery_payment_position(public.delivery_cases) from public, anon, authenticated;

-- What stands between this car and its handover, one line per department.
-- Returns {lines: [{key, label, ok, detail, department}], ready, blocked_by: [key], payment}.
create or replace function app_private.delivery_readiness(case_row public.delivery_cases)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  booking_row public.bookings%rowtype;
  car jsonb;
  finance_status text;
  insurance_row record;
  rto_row record;
  payment jsonb;
  accessories_open integer;
  accessories_total integer;
  pdi_row public.pdi_inspections%rowtype;
  pdi_failed integer;
  prep_total integer;
  prep_done integer;
  docs_total integer;
  docs_done integer;
  exchange_row record;
  lines jsonb := '[]'::jsonb;
  ok boolean;
begin
  select * into booking_row from public.bookings where id = case_row.booking_id;
  car := app_private.insurance_booking_car(case_row.booking_id);
  lines := lines || jsonb_build_object('key', 'CAR', 'label', 'Car allocated', 'department', 'Inventory',
    'ok', car is not null,
    'detail', case when car is null then 'No car allocated yet'
                   else concat_ws(' · ', nullif(car->>'chassis_number', ''), nullif(car->>'color', '')) end);

  select finance_row.status into finance_status from public.finance_cases finance_row
  where finance_row.organization_id = case_row.organization_id and finance_row.booking_id = case_row.booking_id
    and finance_row.deleted_at is null;
  ok := coalesce(app_private.booking_finance_cleared(case_row.booking_id), true);
  lines := lines || jsonb_build_object('key', 'FINANCE', 'label', 'Loan cleared', 'department', 'Finance',
    'ok', ok,
    'detail', case when not coalesce(booking_row.finance_required, false) then 'No loan'
                   when ok then case when finance_status = 'DISBURSED' then 'Disbursed' else 'Bank DO received' end
                   when finance_status is null then 'Loan case not opened'
                   else 'Loan ' || lower(replace(finance_status, '_', ' ')) end);

  select insurance.status, insurance.policy_number into insurance_row from public.insurance_cases insurance
  where insurance.organization_id = case_row.organization_id and insurance.booking_id = case_row.booking_id
    and insurance.deleted_at is null;
  ok := app_private.booking_insured(case_row.booking_id);
  lines := lines || jsonb_build_object('key', 'INSURANCE', 'label', 'Insured', 'department', 'Insurance',
    'ok', ok,
    'detail', case when ok then coalesce('Policy ' || insurance_row.policy_number, 'Policy issued')
                   when insurance_row.status is null then 'Insurance case not opened'
                   else 'Insurance ' || lower(replace(insurance_row.status, '_', ' ')) end);

  select rto.status, rto.registration_number, rto.tr_number, rto.tr_valid_until into rto_row
  from public.rto_cases rto
  where rto.organization_id = case_row.organization_id and rto.booking_id = case_row.booking_id
    and rto.deleted_at is null;
  ok := app_private.booking_rto_cleared(case_row.booking_id);
  lines := lines || jsonb_build_object('key', 'REGISTRATION', 'label', 'Registered', 'department', 'RTO',
    'ok', ok,
    'detail', case when rto_row.registration_number is not null then rto_row.registration_number
                   when ok then 'Temporary ' || rto_row.tr_number || ' till ' || to_char(rto_row.tr_valid_until, 'DD Mon')
                   when rto_row.status is null then 'RTO case not opened'
                   when rto_row.status = 'QUERY_RAISED' then 'RTO query raised'
                   when rto_row.status = 'SUBMITTED' then 'On Vahan, number awaited'
                   else 'RTO papers being collected' end);

  payment := app_private.delivery_payment_position(case_row);
  lines := lines || jsonb_build_object('key', 'PAYMENT', 'label', 'Payment covered', 'department', 'Sales',
    'ok', (payment->>'covered')::boolean,
    'detail', case when (payment->>'overridden')::boolean then 'Allowed by Delivery Manager'
                   when (payment->>'due_now')::numeric > 0 then 'Balance due ₹' || to_char((payment->>'due_now')::numeric, 'FM99,99,99,990')
                   when (payment->>'do_pending')::numeric > 0 then 'Bank DO covers the balance'
                   else 'Fully paid' end);

  select count(*) filter (where accessory.status in ('ORDERED', 'ALLOCATED')), count(*) filter (where accessory.status <> 'CANCELLED')
    into accessories_open, accessories_total
  from public.booking_accessories accessory
  where accessory.organization_id = case_row.organization_id and accessory.booking_id = case_row.booking_id
    and accessory.cancelled_at is null;
  lines := lines || jsonb_build_object('key', 'ACCESSORIES', 'label', 'Accessories fitted', 'department', 'Accessories',
    'ok', accessories_open = 0,
    'detail', case when accessories_total = 0 then 'None ordered'
                   else (accessories_total - accessories_open) || ' of ' || accessories_total || ' fitted' end);

  select * into pdi_row from public.pdi_inspections
  where organization_id = case_row.organization_id and delivery_id = case_row.id;
  select count(*) into pdi_failed from public.pdi_checklist_items
  where pdi_row.id is not null and inspection_id = pdi_row.id and status = 'FAILED';
  lines := lines || jsonb_build_object('key', 'PDI', 'label', 'PDI passed', 'department', 'Delivery',
    'ok', coalesce(pdi_row.status = 'PASSED', false),
    'detail', case when pdi_row.id is null then 'Not started'
                   when pdi_row.status = 'PASSED' then 'Passed' || coalesce(' · ' || pdi_row.technician_name, '')
                   when pdi_failed > 0 then pdi_failed || ' defect' || case when pdi_failed > 1 then 's' else '' end || ' to fix'
                   else 'In progress' end);

  select count(*) filter (where item.category = 'PREPARATION'),
         count(*) filter (where item.category = 'PREPARATION' and (item.completed or item.not_applicable)),
         count(*) filter (where item.category <> 'PREPARATION'),
         count(*) filter (where item.category <> 'PREPARATION' and (item.completed or item.not_applicable))
    into prep_total, prep_done, docs_total, docs_done
  -- Optional items (accessories checked, accessories invoice) never hold the car back.
  from public.delivery_checklist_items item
  where item.organization_id = case_row.organization_id and item.delivery_id = case_row.id and item.retired_at is null
    and not item.optional;
  lines := lines || jsonb_build_object('key', 'PREPARATION', 'label', 'Car prepared', 'department', 'Delivery',
    'ok', prep_total > 0 and prep_done = prep_total,
    'detail', prep_done || ' of ' || prep_total || ' done');
  lines := lines || jsonb_build_object('key', 'DOCUMENTS', 'label', 'Documents ready', 'department', 'Delivery',
    'ok', docs_total > 0 and docs_done = docs_total,
    'detail', docs_done || ' of ' || docs_total || ' ready');

  -- Not a gate: the old car the customer hands in, once Exchange accepted it.
  select exchange.status, exchange.accepted_value into exchange_row from public.exchange_cases exchange
  where exchange.organization_id = case_row.organization_id and exchange.booking_id = case_row.booking_id
    and exchange.deleted_at is null and exchange.status = 'ACCEPTED'
  order by exchange.updated_at desc limit 1;

  return jsonb_build_object(
    'lines', lines,
    'ready', not exists (select 1 from jsonb_array_elements(lines) line where not (line->>'ok')::boolean),
    'blocked_by', coalesce((select jsonb_agg(line->>'key') from jsonb_array_elements(lines) line
                            where not (line->>'ok')::boolean), '[]'::jsonb),
    'payment', payment,
    'exchange_to_collect', exchange_row.status is not null,
    'exchange_value', exchange_row.accepted_value
  );
end;
$$;
revoke all on function app_private.delivery_readiness(public.delivery_cases) from public, anon, authenticated;

-- Gate pass number: GP-<branch code>-<yyyymm>-<seq>, one series per branch per month.
create or replace function app_private.next_delivery_gate_pass(case_row public.delivery_cases)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  prefix text;
  next_seq integer;
begin
  select 'GP-' || upper(coalesce(nullif(regexp_replace(branch_row.code, '[^A-Za-z0-9]', '', 'g'), ''), 'BR'))
         || '-' || to_char(now() at time zone 'Asia/Kolkata', 'YYYYMM') || '-'
    into prefix
  from public.branches branch_row where branch_row.id = case_row.branch_id;
  prefix := coalesce(prefix, 'GP-BR-' || to_char(now(), 'YYYYMM') || '-');
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(case_row.organization_id::text || prefix, 0));
  select coalesce(max(substring(gate_pass_number from char_length(prefix) + 1)::integer), 0) + 1 into next_seq
  from public.delivery_cases
  where organization_id = case_row.organization_id and gate_pass_number like prefix || '%'
    and substring(gate_pass_number from char_length(prefix) + 1) ~ '^[0-9]+$';
  return prefix || lpad(next_seq::text, 3, '0');
end;
$$;
revoke all on function app_private.next_delivery_gate_pass(public.delivery_cases) from public, anon, authenticated;
