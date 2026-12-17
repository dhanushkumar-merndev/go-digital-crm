-- Accessories desk foundation (AGENTS.md §25 Accessories; owner plan 2026-12-17).
--
-- Accessories was a page inside Inventory: a catalogue, branch stock and a "to fit" list that
-- nothing filled, because no screen put accessories on a booking. This turns it into the desk a
-- dealership's accessories counter runs:
--
-- 1. accessories_manager: a new role beside accessories_executive. The Manager assigns work,
--    approves discounts above the Executive's limit, places supplier orders, approves a return
--    after fitting, and edits the catalogue, packs, prices and settings.
-- 2. accessories_settings: the Executive's discount limit, the QC checklist, reorder alerts and
--    how many days before delivery a fitting job is due.
-- 3. accessory_models (what an item fits; none = every model), accessory_packs and
--    accessory_pack_items (Essential / Premium kits per model with a pack price).
-- 4. accessory_fitment_jobs: one per booking (or per counter sale that needs fitting).
--    OPEN -> FITTING -> QC -> DONE, or CANCELLED. Whether an OPEN job is waiting (for the car,
--    for parts, for a Manager's approval) or ready is worked out when it is read, so it can never
--    go stale.
-- 5. accessory_suppliers, accessory_purchase_orders, accessory_purchase_order_lines:
--    DRAFT -> SUBMITTED -> PLACED -> PARTLY_RECEIVED -> RECEIVED, or CANCELLED.
-- 6. accessory_counter_sales, accessory_counter_sale_lines: sales to existing customers or
--    walk-ins. The bill number comes from the dealer's DMS; the CRM makes no GST invoice.
-- 7. accessory_events: the timeline of jobs, orders and sales.
-- 8. booking_accessories learns where a line came from (QUOTATION or DESK), its MRP, discount,
--    pack, job, Manager approval and a return after fitting. quotation_items learns the
--    accessory or pack a line was picked from.
-- New tables are read only through the Accessories RPCs (no direct grants).

select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ------------------------------------------------------------------ 1. role and permissions
do $patch$
declare
  definition text := pg_get_functiondef('public.provision_default_roles(uuid)'::regprocedure);
  role_anchor constant text :=
    '    (target_organization_id, ''Accessories Executive'', ''accessories_executive'', 400, true, false),';
begin
  if position('accessories_manager' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, role_anchor), 1) <> 2 then
    raise exception 'provision_default_roles anchor not found once';
  end if;
  execute replace(definition, role_anchor,
    '    (target_organization_id, ''Accessories Manager'', ''accessories_manager'', 450, true, false),'
    || chr(10) || role_anchor);
end;
$patch$;

-- The grants live in the role trigger, so new organisations and the backfill below agree.
-- Inventory no longer manages accessories (the desk does); it keeps the view.
create or replace function app_private.apply_default_accessories_permissions()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if new.organization_id is null or not new.system_role then
    return new;
  end if;
  insert into public.role_permissions (role_id, permission_id)
  select new.id, p.id
  from public.permissions p
  where (
    new.role_key in ('client_admin', 'system_administrator', 'accessories_manager', 'accessories_executive')
    and p.permission_key in ('accessories.view', 'accessories.manage')
  ) or (
    new.role_key in ('sales_consultant', 'team_manager', 'showroom_manager', 'gm_sales',
      'delivery_manager', 'delivery_executive', 'inventory_manager', 'inventory_executive')
    and p.permission_key = 'accessories.view'
  ) or (
    new.role_key in ('accessories_manager', 'accessories_executive')
    and p.permission_key in ('booking.view', 'customer.view', 'inventory.stock_check',
      'inventory.view', 'document.upload', 'document.download', 'report.view', 'report.export')
  )
  on conflict do nothing;
  return new;
end;
$$;

insert into public.roles (organization_id, name, role_key, authority_level, system_role, mfa_required)
select o.id, 'Accessories Manager', 'accessories_manager', 450, true, false
from public.organizations o
where exists (select 1 from public.roles r where r.organization_id = o.id and r.role_key = 'accessories_executive')
on conflict (organization_id, role_key) do nothing;

-- Existing roles: the same grants as the trigger.
insert into public.role_permissions (role_id, permission_id)
select r.id, p.id
from public.roles r
join public.permissions p on (
  r.role_key in ('client_admin', 'system_administrator', 'accessories_manager', 'accessories_executive')
  and p.permission_key in ('accessories.view', 'accessories.manage')
) or (
  r.role_key in ('sales_consultant', 'team_manager', 'showroom_manager', 'gm_sales',
    'delivery_manager', 'delivery_executive', 'inventory_manager', 'inventory_executive')
  and p.permission_key = 'accessories.view'
) or (
  r.role_key in ('accessories_manager', 'accessories_executive')
  and p.permission_key in ('booking.view', 'customer.view', 'inventory.stock_check',
    'inventory.view', 'document.upload', 'document.download', 'report.view', 'report.export')
)
where r.system_role
on conflict do nothing;

delete from public.role_permissions rp
using public.roles r, public.permissions p
where rp.role_id = r.id and rp.permission_id = p.id and r.system_role
  and r.role_key in ('inventory_manager', 'inventory_executive')
  and p.permission_key = 'accessories.manage';

-- ------------------------------------------------------------------ 2. settings
create table if not exists public.accessories_settings (
  organization_id uuid primary key references public.organizations(id),
  executive_discount_limit_pct numeric(5,2) not null default 10 check (executive_discount_limit_pct between 0 and 100),
  qc_items text[] not null default array[
    'No scratches or dents from fitting',
    'Wiring is neat and hidden',
    'Every fitted item works',
    'Car cleaned after fitting',
    'Customer''s old items handed back (mats, boxes)'
  ],
  reorder_alerts boolean not null default true,
  due_days_before_delivery integer not null default 1 check (due_days_before_delivery between 0 and 30),
  version bigint not null default 1 check (version > 0),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now(),
  check (cardinality(qc_items) between 1 and 15)
);

-- ------------------------------------------------------------------ 3. catalogue: cost, HSN, fits, packs
alter table public.accessories
  add column if not exists cost_price numeric(12,2),
  add column if not exists hsn_code text,
  add column if not exists description text;
alter table public.accessories drop constraint if exists accessories_desk_check;
alter table public.accessories add constraint accessories_desk_check check (
  (cost_price is null or cost_price >= 0)
  and (hsn_code is null or hsn_code ~ '^[0-9]{4,8}$')
  and (description is null or char_length(description) <= 500));

create table if not exists public.accessory_models (
  organization_id uuid not null references public.organizations(id),
  accessory_id uuid not null references public.accessories(id),
  model_id uuid not null references public.vehicle_models(id),
  created_at timestamptz not null default now(),
  primary key (accessory_id, model_id)
);
create index if not exists accessory_models_model_idx on public.accessory_models (organization_id, model_id);

create table if not exists public.accessory_packs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  model_id uuid not null references public.vehicle_models(id),
  name text not null check (char_length(btrim(name)) between 2 and 80),
  price numeric(12,2) not null check (price >= 0),
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create unique index if not exists accessory_packs_name_idx
  on public.accessory_packs (organization_id, model_id, lower(btrim(name))) where deleted_at is null;

create table if not exists public.accessory_pack_items (
  organization_id uuid not null references public.organizations(id),
  pack_id uuid not null references public.accessory_packs(id),
  accessory_id uuid not null references public.accessories(id),
  quantity integer not null default 1 check (quantity between 1 and 20),
  primary key (pack_id, accessory_id)
);

-- ------------------------------------------------------------------ 4. numbers
create table if not exists public.accessory_number_counters (
  organization_id uuid not null references public.organizations(id),
  kind text not null check (kind in ('JOB', 'ORDER', 'SALE')),
  last_value integer not null default 0,
  primary key (organization_id, kind)
);

create or replace function app_private.next_accessory_number(target_organization_id uuid, target_kind text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_value integer;
begin
  insert into public.accessory_number_counters (organization_id, kind, last_value)
  values (target_organization_id, target_kind, 1)
  on conflict (organization_id, kind) do update set last_value = public.accessory_number_counters.last_value + 1
  returning last_value into next_value;
  return case target_kind when 'JOB' then 'AF-' when 'ORDER' then 'PO-' else 'CS-' end
    || lpad(next_value::text, 5, '0');
end;
$$;
revoke all on function app_private.next_accessory_number(uuid, text) from public, anon, authenticated;

-- ------------------------------------------------------------------ 5. suppliers and orders
create table if not exists public.accessory_suppliers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  gstin text check (gstin is null or gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$'),
  contact_name text check (contact_name is null or char_length(contact_name) <= 120),
  phone text check (phone is null or char_length(phone) <= 20),
  email text check (email is null or char_length(email) <= 200),
  lead_days integer not null default 7 check (lead_days between 0 and 120),
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create unique index if not exists accessory_suppliers_name_idx
  on public.accessory_suppliers (organization_id, lower(btrim(name))) where deleted_at is null;

create table if not exists public.accessory_purchase_orders (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  supplier_id uuid not null references public.accessory_suppliers(id),
  po_number text not null,
  status text not null default 'DRAFT'
    check (status in ('DRAFT', 'SUBMITTED', 'PLACED', 'PARTLY_RECEIVED', 'RECEIVED', 'CANCELLED')),
  expected_on date,
  note text check (note is null or char_length(note) <= 1000),
  total_amount numeric(14,2) not null default 0 check (total_amount >= 0),
  created_by uuid references public.profiles(id),
  submitted_at timestamptz,
  submitted_by uuid references public.profiles(id),
  placed_at timestamptz,
  placed_by uuid references public.profiles(id),
  received_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles(id),
  cancel_reason text check (cancel_reason is null or char_length(cancel_reason) <= 500),
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, po_number)
);
create index if not exists accessory_purchase_orders_list_idx
  on public.accessory_purchase_orders (organization_id, branch_id, status, created_at desc);

create table if not exists public.accessory_purchase_order_lines (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  purchase_order_id uuid not null references public.accessory_purchase_orders(id),
  accessory_id uuid not null references public.accessories(id),
  quantity integer not null check (quantity between 1 and 10000),
  unit_cost numeric(12,2) not null check (unit_cost >= 0),
  received_quantity integer not null default 0 check (received_quantity >= 0),
  check (received_quantity <= quantity),
  unique (purchase_order_id, accessory_id)
);

-- ------------------------------------------------------------------ 6. counter sales
create table if not exists public.accessory_counter_sales (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  sale_number text not null,
  customer_id uuid references public.customers(id),
  walk_in_name text check (walk_in_name is null or char_length(btrim(walk_in_name)) between 2 and 120),
  walk_in_phone text check (walk_in_phone is null or walk_in_phone ~ '^[0-9]{10}$'),
  status text not null default 'COMPLETED' check (status in ('PENDING_APPROVAL', 'COMPLETED', 'CANCELLED')),
  mrp_total numeric(14,2) not null default 0 check (mrp_total >= 0),
  discount numeric(14,2) not null default 0 check (discount >= 0),
  total numeric(14,2) not null default 0 check (total >= 0),
  payment_mode text not null check (payment_mode in ('CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'OTHER')),
  payment_reference text check (payment_reference is null or char_length(payment_reference) <= 80),
  dms_bill_number text check (dms_bill_number is null or char_length(dms_bill_number) <= 40),
  needs_fitting boolean not null default false,
  fitting_on date,
  note text check (note is null or char_length(note) <= 1000),
  sold_by uuid references public.profiles(id),
  sold_at timestamptz not null default now(),
  approved_by uuid references public.profiles(id),
  approved_at timestamptz,
  cancelled_by uuid references public.profiles(id),
  cancelled_at timestamptz,
  cancel_reason text check (cancel_reason is null or char_length(cancel_reason) <= 500),
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, sale_number),
  check (customer_id is not null or (walk_in_name is not null and walk_in_phone is not null))
);
create index if not exists accessory_counter_sales_list_idx
  on public.accessory_counter_sales (organization_id, branch_id, sold_at desc);
create index if not exists accessory_counter_sales_customer_idx
  on public.accessory_counter_sales (organization_id, customer_id) where customer_id is not null;

create table if not exists public.accessory_counter_sale_lines (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  counter_sale_id uuid not null references public.accessory_counter_sales(id),
  accessory_id uuid not null references public.accessories(id),
  quantity integer not null check (quantity between 1 and 100),
  mrp numeric(12,2) not null check (mrp >= 0),
  unit_price numeric(12,2) not null check (unit_price >= 0),
  unique (counter_sale_id, accessory_id)
);

-- ------------------------------------------------------------------ 7. fitting jobs
create table if not exists public.accessory_fitment_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  job_number text not null,
  booking_id uuid references public.bookings(id),
  counter_sale_id uuid references public.accessory_counter_sales(id),
  customer_id uuid references public.customers(id),
  stage text not null default 'OPEN' check (stage in ('OPEN', 'FITTING', 'QC', 'DONE', 'CANCELLED')),
  due_on date,
  assigned_user_id uuid references public.profiles(id),
  claimed_at timestamptz,
  fitter_name text check (fitter_name is null or char_length(btrim(fitter_name)) between 2 and 80),
  started_at timestamptz,
  fitted_at timestamptz,
  qc_results jsonb not null default '{}'::jsonb,
  qc_note text check (qc_note is null or char_length(qc_note) <= 1000),
  qc_fail_count integer not null default 0 check (qc_fail_count >= 0),
  qc_by uuid references public.profiles(id),
  qc_passed_at timestamptz,
  before_photo_ids uuid[] not null default '{}',
  after_photo_ids uuid[] not null default '{}',
  sales_note text check (sales_note is null or char_length(sales_note) <= 1000),
  completed_at timestamptz,
  cancelled_at timestamptz,
  close_reason text check (close_reason is null or char_length(close_reason) <= 500),
  last_activity_at timestamptz not null default now(),
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, job_number),
  check ((booking_id is not null) <> (counter_sale_id is not null)),
  check (cardinality(before_photo_ids) <= 12 and cardinality(after_photo_ids) <= 12)
);
create unique index if not exists accessory_fitment_jobs_booking_idx
  on public.accessory_fitment_jobs (booking_id) where booking_id is not null;
create unique index if not exists accessory_fitment_jobs_sale_idx
  on public.accessory_fitment_jobs (counter_sale_id) where counter_sale_id is not null;
create index if not exists accessory_fitment_jobs_list_idx
  on public.accessory_fitment_jobs (organization_id, branch_id, stage, due_on);
create index if not exists accessory_fitment_jobs_assignee_idx
  on public.accessory_fitment_jobs (organization_id, assigned_user_id, stage);

-- ------------------------------------------------------------------ 8. booking accessory lines
alter table public.booking_accessories
  add column if not exists source text not null default 'QUOTATION',
  add column if not exists pack_id uuid references public.accessory_packs(id),
  add column if not exists mrp numeric(12,2),
  add column if not exists discount numeric(12,2) not null default 0,
  add column if not exists job_id uuid references public.accessory_fitment_jobs(id),
  add column if not exists approval_status text not null default 'NOT_NEEDED',
  add column if not exists approved_by uuid references public.profiles(id),
  add column if not exists approved_at timestamptz,
  add column if not exists added_by uuid references public.profiles(id),
  add column if not exists note text,
  add column if not exists quotation_item_id uuid references public.quotation_items(id),
  add column if not exists return_requested_at timestamptz,
  add column if not exists return_requested_by uuid references public.profiles(id),
  add column if not exists return_reason text,
  add column if not exists returned_at timestamptz,
  add column if not exists returned_by uuid references public.profiles(id);
alter table public.booking_accessories drop constraint if exists booking_accessories_desk_check;
alter table public.booking_accessories add constraint booking_accessories_desk_check check (
  source in ('QUOTATION', 'DESK')
  and approval_status in ('NOT_NEEDED', 'PENDING', 'APPROVED', 'DECLINED')
  and discount >= 0
  and (mrp is null or mrp >= 0)
  and (note is null or char_length(note) <= 500)
  and (return_reason is null or char_length(return_reason) <= 500));
create index if not exists booking_accessories_booking_idx on public.booking_accessories (organization_id, booking_id);
create index if not exists booking_accessories_job_idx on public.booking_accessories (job_id);

alter table public.quotation_items
  add column if not exists accessory_id uuid references public.accessories(id),
  add column if not exists accessory_pack_id uuid references public.accessory_packs(id);
alter table public.quotation_items drop constraint if exists quotation_items_accessory_check;
alter table public.quotation_items add constraint quotation_items_accessory_check check (
  (accessory_id is null and accessory_pack_id is null)
  or (item_type = 'ACCESSORY' and (accessory_id is null) <> (accessory_pack_id is null)));

-- ------------------------------------------------------------------ 9. stock movements
alter table public.accessory_stock_movements drop constraint if exists accessory_stock_movements_movement_type_check;
alter table public.accessory_stock_movements add constraint accessory_stock_movements_movement_type_check
  check (movement_type in ('RECEIVED', 'FITTED', 'RETURNED', 'ADJUSTED', 'SOLD'));
alter table public.accessory_stock_movements
  add column if not exists counter_sale_line_id uuid references public.accessory_counter_sale_lines(id),
  add column if not exists purchase_order_line_id uuid references public.accessory_purchase_order_lines(id);

-- ------------------------------------------------------------------ 10. timeline
create table if not exists public.accessory_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  job_id uuid references public.accessory_fitment_jobs(id),
  purchase_order_id uuid references public.accessory_purchase_orders(id),
  counter_sale_id uuid references public.accessory_counter_sales(id),
  event text not null check (char_length(event) <= 60),
  actor_id uuid references public.profiles(id),
  note text check (note is null or char_length(note) <= 1000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists accessory_events_job_idx on public.accessory_events (job_id, created_at desc);
create index if not exists accessory_events_order_idx on public.accessory_events (purchase_order_id, created_at desc);
create index if not exists accessory_events_sale_idx on public.accessory_events (counter_sale_id, created_at desc);
create index if not exists accessory_events_org_idx on public.accessory_events (organization_id, created_at desc);

-- New tables: RLS on, read only through the RPCs.
do $rls$
declare
  table_name text;
begin
  foreach table_name in array array['accessories_settings', 'accessory_models', 'accessory_packs',
    'accessory_pack_items', 'accessory_number_counters', 'accessory_suppliers', 'accessory_purchase_orders',
    'accessory_purchase_order_lines', 'accessory_counter_sales', 'accessory_counter_sale_lines',
    'accessory_fitment_jobs', 'accessory_events'] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on table public.%I from anon, authenticated', table_name);
  end loop;
end;
$rls$;

-- ------------------------------------------------------------------ 11. helpers
-- Manager-level people: assign, approve above the limit, place orders, approve returns, settings.
create or replace function app_private.accessories_user_is_lead(target_organization_id uuid, target_user_id uuid)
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
      and role_row.role_key in ('accessories_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.accessories_user_is_lead(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.is_accessories_lead(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.accessories_user_is_lead(target_organization_id, auth.uid());
$$;
revoke all on function app_private.is_accessories_lead(uuid) from public, anon, authenticated;

-- People who work the desk itself (not Sales or Delivery reading a card).
create or replace function app_private.is_accessories_desk(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.is_accessories_lead(target_organization_id) or exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.user_id = auth.uid() and assignment_row.active
      and assignment_row.organization_id = target_organization_id
      and role_row.role_key = 'accessories_executive');
$$;
revoke all on function app_private.is_accessories_desk(uuid) from public, anon, authenticated;

-- The caller's organisation, after the permission check. Desk work also needs a desk role.
create or replace function app_private.accessories_actor_org(target_permission text, desk_only boolean default true)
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
  if organization is null or not app_private.has_permission(organization, target_permission)
     or (desk_only and not app_private.is_accessories_desk(organization)) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_PERMISSION_REQUIRED';
  end if;
  return organization;
end;
$$;
revoke all on function app_private.accessories_actor_org(text, boolean) from public, anon, authenticated;

create or replace function app_private.ensure_accessories_defaults(target_organization_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.accessories_settings (organization_id) values (target_organization_id)
  on conflict (organization_id) do nothing;
$$;
revoke all on function app_private.ensure_accessories_defaults(uuid) from public, anon, authenticated;

-- Accessories people (Managers and Executives) who can work a branch.
create or replace function app_private.accessories_desk_users(target_organization_id uuid, target_branch_id uuid,
  leads_only boolean default false)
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
    and role_row.role_key = any(case when leads_only then array['accessories_manager']
                                     else array['accessories_manager', 'accessories_executive'] end)
    and (target_branch_id is null
         or assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
         or assignment_row.scope_branch_id = target_branch_id
         or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')));
$$;
revoke all on function app_private.accessories_desk_users(uuid, uuid, boolean) from public, anon, authenticated;

-- One notification per person per event (dedupe), never to the person who acted.
create or replace function app_private.notify_accessories(
  target_organization_id uuid, target_users uuid[], target_event text, target_title text, target_body text,
  target_resource_type text, target_resource_id uuid, target_stage text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type,
    resource_id, dedupe_key)
  select target_organization_id, person.id, 'accessories.' || target_event, target_title, target_body,
    target_resource_type, target_resource_id,
    'accessories:' || target_resource_id || ':' || target_stage || ':' || person.id
  from (select distinct unnest(target_users) as id) as person
  join public.profiles profile_row on profile_row.id = person.id
  where person.id is not null and person.id is distinct from auth.uid()
    and profile_row.active and profile_row.deleted_at is null
    and profile_row.organization_id = target_organization_id
  on conflict do nothing;
end;
$$;
revoke all on function app_private.notify_accessories(uuid, uuid[], text, text, text, text, uuid, text) from public, anon, authenticated;

create or replace function app_private.log_accessory_event(
  target_organization_id uuid, target_job_id uuid, target_order_id uuid, target_sale_id uuid,
  target_event text, target_note text, target_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.accessory_events (organization_id, job_id, purchase_order_id, counter_sale_id, event,
    actor_id, note, metadata)
  values (target_organization_id, target_job_id, target_order_id, target_sale_id, target_event, auth.uid(),
    nullif(btrim(coalesce(target_note, '')), ''), coalesce(target_metadata, '{}'::jsonb));
  if target_job_id is not null then
    update public.accessory_fitment_jobs set last_activity_at = now() where id = target_job_id;
  end if;
end;
$$;
revoke all on function app_private.log_accessory_event(uuid, uuid, uuid, uuid, text, text, jsonb) from public, anon, authenticated;

-- Units of an item free to reserve in a branch: stock less what open jobs have reserved.
create or replace function app_private.accessory_available(target_accessory_id uuid, target_branch_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select stock_row.quantity from public.accessory_branch_stock stock_row
                   where stock_row.accessory_id = target_accessory_id and stock_row.branch_id = target_branch_id), 0)
       - coalesce((select sum(item_row.quantity) from public.booking_accessories item_row
                   join public.bookings booking_row on booking_row.id = item_row.booking_id
                   where item_row.accessory_id = target_accessory_id and item_row.status = 'ALLOCATED'
                     and booking_row.branch_id = target_branch_id), 0)::integer;
$$;
revoke all on function app_private.accessory_available(uuid, uuid) from public, anon, authenticated;

-- What an OPEN job is waiting for, in order. Empty means ready to fit.
--   APPROVAL  an item added at the desk waits for the Manager
--   CAR       no car allocated to the booking yet
--   PARTS     an item is not reserved from stock yet
create or replace function app_private.accessory_job_blockers(job_row public.accessory_fitment_jobs)
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
  select case when job_row.booking_id is null then '{}'::text[] else array_remove(array[
    case when exists (select 1 from public.booking_accessories item_row
                      where item_row.job_id = job_row.id and item_row.status <> 'CANCELLED'
                        and item_row.approval_status = 'PENDING') then 'APPROVAL' end,
    case when app_private.insurance_booking_car(job_row.booking_id) is null then 'CAR' end,
    case when exists (select 1 from public.booking_accessories item_row
                      where item_row.job_id = job_row.id and item_row.status = 'ORDERED'
                        and item_row.approval_status in ('NOT_NEEDED', 'APPROVED')) then 'PARTS' end
  ], null) end;
$$;
revoke all on function app_private.accessory_job_blockers(public.accessory_fitment_jobs) from public, anon, authenticated;

-- The stage people see: an OPEN job reads as WAITING or READY.
create or replace function app_private.accessory_job_view_stage(job_row public.accessory_fitment_jobs)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case when job_row.stage <> 'OPEN' then job_row.stage
              when cardinality(app_private.accessory_job_blockers(job_row)) > 0 then 'WAITING'
              else 'READY' end;
$$;
revoke all on function app_private.accessory_job_view_stage(public.accessory_fitment_jobs) from public, anon, authenticated;

-- Items still on a booking's job (not cancelled, not declined).
create or replace function app_private.accessory_job_item_counts(target_job_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'total', count(*) filter (where item_row.status <> 'CANCELLED'),
    'fitted', count(*) filter (where item_row.status = 'FITTED'),
    'reserved', count(*) filter (where item_row.status = 'ALLOCATED'),
    'ordered', count(*) filter (where item_row.status = 'ORDERED' and item_row.approval_status <> 'PENDING'),
    'pending_approval', count(*) filter (where item_row.status = 'ORDERED' and item_row.approval_status = 'PENDING'),
    'value', coalesce(sum(item_row.unit_price * item_row.quantity) filter (where item_row.status <> 'CANCELLED'), 0))
  from public.booking_accessories item_row
  where item_row.job_id = target_job_id;
$$;
revoke all on function app_private.accessory_job_item_counts(uuid) from public, anon, authenticated;

-- Delivery's "Accessories fitted" line for a booking: ok when nothing is on the booking or the
-- fitting job is done; otherwise what it is waiting for.
create or replace function app_private.accessory_delivery_gate(target_booking_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  job_row public.accessory_fitment_jobs%rowtype;
  counts jsonb;
  blockers text[];
  open_items integer;
  total_items integer;
begin
  select count(*) filter (where item_row.status <> 'CANCELLED'),
         count(*) filter (where item_row.status in ('ORDERED', 'ALLOCATED'))
    into total_items, open_items
  from public.booking_accessories item_row
  where item_row.booking_id = target_booking_id;
  if coalesce(total_items, 0) = 0 then
    return jsonb_build_object('ok', true, 'detail', 'None ordered');
  end if;
  select * into job_row from public.accessory_fitment_jobs where booking_id = target_booking_id;
  if not found then
    return jsonb_build_object('ok', open_items = 0,
      'detail', (total_items - open_items) || ' of ' || total_items || ' fitted');
  end if;
  counts := app_private.accessory_job_item_counts(job_row.id);
  if job_row.stage = 'DONE' and open_items = 0 then
    return jsonb_build_object('ok', true, 'detail', total_items || ' fitted · ' || job_row.job_number,
      'job_id', job_row.id);
  end if;
  blockers := app_private.accessory_job_blockers(job_row);
  return jsonb_build_object('ok', false, 'job_id', job_row.id,
    'detail', case
      when job_row.stage = 'FITTING' then 'Being fitted · ' || job_row.job_number
      when job_row.stage = 'QC' then 'Quality check · ' || job_row.job_number
      when job_row.stage = 'DONE' then 'New items to fit · ' || job_row.job_number
      when 'APPROVAL' = any(blockers) then 'Waiting for the Accessories Manager · ' || job_row.job_number
      when 'CAR' = any(blockers) then 'Waiting for the car · ' || job_row.job_number
      when 'PARTS' = any(blockers) then 'Waiting for parts · ' || job_row.job_number
      else 'Ready to fit · ' || job_row.job_number end);
end;
$$;
revoke all on function app_private.accessory_delivery_gate(uuid) from public, anon, authenticated;

-- Items the desk added to a booking after it was made, at the price agreed: the customer owes
-- these on top of the quotation total. Pending and declined lines are not owed.
create or replace function app_private.booking_accessory_addons(target_booking_id uuid)
returns numeric
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(sum(item_row.unit_price * item_row.quantity), 0)::numeric(14,2)
  from public.booking_accessories item_row
  where item_row.booking_id = target_booking_id and item_row.source = 'DESK'
    and item_row.status <> 'CANCELLED' and item_row.approval_status in ('NOT_NEEDED', 'APPROVED');
$$;
revoke all on function app_private.booking_accessory_addons(uuid) from public, anon, authenticated;

-- Moves a branch's stock and records why. Positive adds, negative takes out; never below zero.
create or replace function app_private.move_accessory_stock(
  target_organization_id uuid, target_accessory_id uuid, target_branch_id uuid, target_type text,
  target_change integer, target_reason text, target_booking_accessory_id uuid default null,
  target_sale_line_id uuid default null, target_order_line_id uuid default null
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  stock_row public.accessory_branch_stock%rowtype;
  new_quantity integer;
begin
  stock_row := app_private.lock_accessory_branch_stock(target_organization_id, target_accessory_id, target_branch_id);
  new_quantity := stock_row.quantity + target_change;
  if new_quantity < 0 then
    raise exception using errcode = '22023', message = 'ACCESSORY_NOT_ENOUGH_STOCK';
  end if;
  update public.accessory_branch_stock set quantity = new_quantity, version = version + 1, updated_at = now()
  where accessory_id = target_accessory_id and branch_id = target_branch_id;
  insert into public.accessory_stock_movements (organization_id, accessory_id, branch_id, movement_type,
    quantity_change, quantity_after, booking_accessory_id, counter_sale_line_id, purchase_order_line_id, reason, actor_id)
  values (target_organization_id, target_accessory_id, target_branch_id, target_type, target_change, new_quantity,
    target_booking_accessory_id, target_sale_line_id, target_order_line_id, left(target_reason, 500), auth.uid());
  return new_quantity;
end;
$$;
revoke all on function app_private.move_accessory_stock(uuid, uuid, uuid, text, integer, text, uuid, uuid, uuid) from public, anon, authenticated;

-- Defaults for every organisation.
do $$
declare
  organization uuid;
begin
  for organization in select id from public.organizations loop
    perform app_private.ensure_accessories_defaults(organization);
  end loop;
end;
$$;
