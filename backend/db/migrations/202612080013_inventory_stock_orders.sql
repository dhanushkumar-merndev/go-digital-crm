-- Future stock (Step 3; AGENTS.md §54.7 §10): cars ordered from the OEM / supplier that have not
-- arrived yet, with what arrives when.
--
-- * stock_orders: branch, variant, colour, quantity, expected arrival, supplier, PO, invoice,
--   transporter, LR number; ORDERED -> DISPATCHED -> ARRIVED, or CANCELLED. An order can be for
--   one booking ("ordered for this customer"): then quantity is 1 and receiving the car allocates
--   it to that booking straight away.
-- * receive_stock_order: VINs in, AVAILABLE sales cars out (through create_stock_unit, so intake
--   movement and audit stay the same); partial arrivals are counted.
-- * Ordering for a booking notes it on the booking's request and moves it to In process.
-- * Vehicle Inventory (get_stock_unit_page) lists sales stock only and returns the hold reason.
-- Reads need inventory.view + branch; ordering and receiving need inventory.create; cancelling
-- an order is for the inventory lead (manager).

alter table public.stock_units
  add column if not exists stock_order_id uuid;

create table if not exists public.stock_orders (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  order_number text not null,
  variant_id uuid not null references public.vehicle_variants(id),
  color text check (color is null or char_length(color) between 1 and 60),
  quantity integer not null check (quantity between 1 and 50),
  received_quantity integer not null default 0 check (received_quantity >= 0),
  expected_at date not null,
  supplier text check (supplier is null or char_length(supplier) <= 120),
  po_number text check (po_number is null or char_length(po_number) <= 60),
  invoice_number text check (invoice_number is null or char_length(invoice_number) <= 60),
  transporter text check (transporter is null or char_length(transporter) <= 120),
  lr_number text check (lr_number is null or char_length(lr_number) <= 60),
  booking_id uuid references public.bookings(id),
  status text not null default 'ORDERED' check (status in ('ORDERED', 'DISPATCHED', 'ARRIVED', 'CANCELLED')),
  notes text check (notes is null or char_length(notes) <= 1000),
  ordered_by uuid references public.profiles(id),
  dispatched_at timestamptz,
  arrived_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles(id),
  cancel_reason text,
  version integer not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (received_quantity <= quantity),
  check (booking_id is null or quantity = 1),
  unique (organization_id, order_number)
);
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'stock_units_stock_order_fk') then
    alter table public.stock_units
      add constraint stock_units_stock_order_fk foreign key (stock_order_id) references public.stock_orders(id);
  end if;
end;
$$;
create unique index if not exists stock_orders_open_booking_idx
  on public.stock_orders (booking_id) where booking_id is not null and status in ('ORDERED', 'DISPATCHED');
create index if not exists stock_orders_queue_idx
  on public.stock_orders (organization_id, status, expected_at);
create index if not exists stock_orders_branch_idx
  on public.stock_orders (organization_id, branch_id, created_at desc);

alter table public.stock_orders enable row level security;
revoke all on table public.stock_orders from anon, authenticated;
grant select on table public.stock_orders to authenticated;
drop policy if exists stock_orders_read on public.stock_orders;
create policy stock_orders_read on public.stock_orders for select to authenticated
  using (app_private.has_permission(organization_id, 'inventory.view')
         and app_private.can_access_branch(organization_id, branch_id));

-- ------------------------------------------------------------------ list
create or replace function public.get_stock_order_page(
  target_status text default 'OPEN',
  target_branch_id uuid default null,
  target_search text default null,
  page_number integer default 1,
  page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if target_status not in ('OPEN', 'ORDERED', 'DISPATCHED', 'LATE', 'ARRIVED', 'CANCELLED', 'ALL')
     or page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_ORDER_QUERY';
  end if;
  if target_branch_id is not null and not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  with accessible as materialized (
    select branch_row.id, branch_row.name from public.branches branch_row
    where branch_row.organization_id = organization and branch_row.deleted_at is null
      and app_private.can_access_branch(organization, branch_row.id)
  ), scoped as materialized (
    select order_row.*, accessible.name as branch_name,
      model_row.name || ' ' || variant_row.name as vehicle,
      order_row.status in ('ORDERED', 'DISPATCHED') as is_open,
      order_row.status in ('ORDERED', 'DISPATCHED') and order_row.expected_at < current_date as is_late
    from public.stock_orders order_row
    join accessible on accessible.id = order_row.branch_id
    join public.vehicle_variants variant_row on variant_row.id = order_row.variant_id
    join public.vehicle_models model_row on model_row.id = variant_row.model_id
    where order_row.organization_id = organization
      and (target_branch_id is null or order_row.branch_id = target_branch_id)
  ), filtered as materialized (
    select scoped.* from scoped
    left join public.bookings booking_row on booking_row.id = scoped.booking_id
    where (target_status = 'ALL'
           or (target_status = 'OPEN' and scoped.is_open)
           or (target_status = 'LATE' and scoped.is_late)
           or scoped.status = target_status)
      and (search_value is null
           or scoped.order_number ilike '%' || search_value || '%'
           or scoped.po_number ilike '%' || search_value || '%'
           or scoped.vehicle ilike '%' || search_value || '%'
           or scoped.supplier ilike '%' || search_value || '%'
           or booking_row.booking_number ilike '%' || search_value || '%')
  ), paged as (
    select * from filtered
    order by is_open desc, case when is_open then expected_at end asc, created_at desc, id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'kpis', jsonb_build_object(
      'open_orders', (select count(*) from scoped where is_open),
      'units_on_the_way', (select coalesce(sum(quantity - received_quantity), 0) from scoped where is_open),
      'dispatched', (select count(*) from scoped where status = 'DISPATCHED'),
      'due_this_week', (select count(*) from scoped where is_open and expected_at between current_date and current_date + 7),
      'late', (select count(*) from scoped where is_late),
      'for_bookings', (select count(*) from scoped where is_open and booking_id is not null),
      'arrived_this_month', (select coalesce(sum(received_quantity), 0) from scoped
                             where arrived_at >= date_trunc('month', now()))),
    'can_order', app_private.has_permission(organization, 'inventory.create'),
    'is_lead', app_private.is_inventory_lead(organization),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'order_number', paged.order_number, 'version', paged.version,
        'status', paged.status, 'is_late', paged.is_late,
        'branch_id', paged.branch_id, 'branch_name', paged.branch_name,
        'variant_id', paged.variant_id, 'vehicle', paged.vehicle, 'color', paged.color,
        'quantity', paged.quantity, 'received_quantity', paged.received_quantity,
        'expected_at', paged.expected_at, 'supplier', paged.supplier, 'po_number', paged.po_number,
        'invoice_number', paged.invoice_number, 'transporter', paged.transporter,
        'lr_number', paged.lr_number, 'notes', paged.notes, 'created_at', paged.created_at,
        'dispatched_at', paged.dispatched_at, 'arrived_at', paged.arrived_at,
        'cancel_reason', paged.cancel_reason,
        'ordered_by_name', (select full_name from public.profiles where id = paged.ordered_by),
        'booking', case when paged.booking_id is null then null else (
          select jsonb_build_object('id', booking_row.id, 'booking_number', booking_row.booking_number,
            'customer_name', customer_row.full_name, 'status', booking_row.status,
            'expected_delivery_date', booking_row.expected_delivery_date)
          from public.bookings booking_row
          left join public.customers customer_row on customer_row.id = booking_row.customer_id
          where booking_row.id = paged.booking_id) end,
        'received_vins', coalesce((select jsonb_agg(unit_row.vin order by unit_row.created_at)
                                   from public.stock_units unit_row where unit_row.stock_order_id = paged.id), '[]'::jsonb)
      ))
      from paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_stock_order_page(text, uuid, text, integer, integer) from public, anon;
grant execute on function public.get_stock_order_page(text, uuid, text, integer, integer) to authenticated;

-- ------------------------------------------------------------------ create
create or replace function public.create_stock_order(
  target_branch_id uuid,
  target_variant_id uuid,
  target_color text,
  target_quantity integer,
  target_expected_at date,
  target_supplier text default null,
  target_po_number text default null,
  target_booking_id uuid default null,
  target_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.create');
  booking_row public.bookings%rowtype;
  order_row public.stock_orders%rowtype;
  branch_variant uuid;
  next_number text;
  request_row public.inventory_requests%rowtype;
begin
  if target_branch_id is null or not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  select id into branch_variant from public.vehicle_variants
  where id = target_variant_id and organization_id = organization and active;
  if branch_variant is null then
    raise exception using errcode = '22023', message = 'ORDER_VARIANT_INVALID';
  end if;
  if target_expected_at is null or target_expected_at < current_date - 1 or target_expected_at > current_date + 365 then
    raise exception using errcode = '22023', message = 'ORDER_EXPECTED_DATE_INVALID';
  end if;
  if target_booking_id is not null then
    select * into booking_row from public.bookings
    where id = target_booking_id and organization_id = organization and deleted_at is null for update;
    if not found or booking_row.status not in ('CONFIRMED', 'AWAITING_ALLOCATION')
       or booking_row.cancel_requested_at is not null then
      raise exception using errcode = '23514', message = 'ORDER_BOOKING_NOT_WAITING';
    end if;
    if booking_row.branch_id <> target_branch_id then
      raise exception using errcode = '23514', message = 'ORDER_BOOKING_BRANCH_MISMATCH';
    end if;
    if exists (select 1 from public.stock_orders where booking_id = booking_row.id and status in ('ORDERED', 'DISPATCHED')) then
      raise exception using errcode = 'PT409', message = 'ORDER_ALREADY_PLACED_FOR_BOOKING';
    end if;
    if target_quantity <> 1 then
      raise exception using errcode = '22023', message = 'ORDER_BOOKING_QUANTITY_ONE';
    end if;
  end if;
  if target_quantity is null or target_quantity not between 1 and 50 then
    raise exception using errcode = '22023', message = 'ORDER_QUANTITY_INVALID';
  end if;

  perform pg_advisory_xact_lock(hashtext('stock_order_number:' || organization::text));
  select 'PO-' || to_char(now(), 'YYMM') || '-' || lpad((count(*) + 1)::text, 4, '0') into next_number
  from public.stock_orders
  where organization_id = organization and order_number like 'PO-' || to_char(now(), 'YYMM') || '-%';

  insert into public.stock_orders (organization_id, branch_id, order_number, variant_id, color, quantity,
    expected_at, supplier, po_number, booking_id, notes, ordered_by)
  values (organization, target_branch_id, next_number, target_variant_id,
    nullif(btrim(coalesce(target_color, '')), ''), target_quantity, target_expected_at,
    nullif(btrim(coalesce(target_supplier, '')), ''), nullif(btrim(coalesce(target_po_number, '')), ''),
    target_booking_id, nullif(btrim(coalesce(target_notes, '')), ''), auth.uid())
  returning * into order_row;

  if target_booking_id is not null then
    select * into request_row from public.inventory_requests
    where booking_id = target_booking_id and kind = 'BOOKING_CAR' and status in ('PENDING', 'IN_PROCESS')
    for update;
    if found then
      update public.inventory_requests
      set status = 'IN_PROCESS', claimed_by = coalesce(claimed_by, auth.uid()),
          claimed_at = coalesce(claimed_at, now()), due_at = coalesce(due_at, target_expected_at::timestamptz),
          version = version + 1, updated_at = now()
      where id = request_row.id;
      insert into public.inventory_request_events (organization_id, request_id, event, from_status, to_status, actor_id, note)
      values (organization, request_row.id, 'ordered', request_row.status, 'IN_PROCESS', auth.uid(),
        'Car ordered (' || next_number || '), expected ' || to_char(target_expected_at, 'DD Mon YYYY'));
    end if;
  end if;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'stock_order.created', 'stock_order', order_row.id::text, target_branch_id,
    jsonb_build_object('order_number', next_number, 'variant_id', target_variant_id, 'quantity', target_quantity,
      'expected_at', target_expected_at, 'booking_id', target_booking_id));
  return jsonb_build_object('id', order_row.id, 'order_number', next_number, 'version', order_row.version);
end;
$$;
revoke all on function public.create_stock_order(uuid, uuid, text, integer, date, text, text, uuid, text) from public, anon;
grant execute on function public.create_stock_order(uuid, uuid, text, integer, date, text, text, uuid, text) to authenticated;

-- ------------------------------------------------------------------ dispatch / edit / cancel
create or replace function public.update_stock_order(
  target_order_id uuid,
  expected_version integer,
  target_action text,
  target_expected_at date default null,
  target_transporter text default null,
  target_lr_number text default null,
  target_invoice_number text default null,
  target_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.create');
  order_row public.stock_orders%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  request_id uuid;
  event_note text;
begin
  if target_action not in ('DISPATCH', 'RESCHEDULE', 'CANCEL') then
    raise exception using errcode = '22023', message = 'INVALID_ORDER_ACTION';
  end if;
  select * into order_row from public.stock_orders
  where id = target_order_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, order_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'STOCK_ORDER_NOT_FOUND';
  end if;
  if order_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'STOCK_ORDER_VERSION_CONFLICT';
  end if;
  if order_row.status not in ('ORDERED', 'DISPATCHED') then
    raise exception using errcode = '23514', message = 'STOCK_ORDER_CLOSED';
  end if;
  if target_expected_at is not null and (target_expected_at < current_date - 1 or target_expected_at > current_date + 365) then
    raise exception using errcode = '22023', message = 'ORDER_EXPECTED_DATE_INVALID';
  end if;

  if target_action = 'DISPATCH' then
    update public.stock_orders
    set status = 'DISPATCHED', dispatched_at = coalesce(dispatched_at, now()),
        expected_at = coalesce(target_expected_at, expected_at),
        transporter = coalesce(nullif(btrim(coalesce(target_transporter, '')), ''), transporter),
        lr_number = coalesce(nullif(btrim(coalesce(target_lr_number, '')), ''), lr_number),
        invoice_number = coalesce(nullif(btrim(coalesce(target_invoice_number, '')), ''), invoice_number),
        version = version + 1, updated_at = now()
    where id = order_row.id returning * into order_row;
    event_note := 'Car dispatched (' || order_row.order_number || '), expected '
      || to_char(order_row.expected_at, 'DD Mon YYYY');
  elsif target_action = 'RESCHEDULE' then
    if target_expected_at is null then
      raise exception using errcode = '22023', message = 'ORDER_EXPECTED_DATE_INVALID';
    end if;
    update public.stock_orders
    set expected_at = target_expected_at, version = version + 1, updated_at = now(),
        notes = case when reason is null then notes
                     else left(coalesce(notes || E'\n', '') || 'Rescheduled: ' || reason, 1000) end
    where id = order_row.id returning * into order_row;
    event_note := 'Arrival moved to ' || to_char(target_expected_at, 'DD Mon YYYY')
      || coalesce(' (' || reason || ')', '');
  else
    if not app_private.is_inventory_lead(organization) then
      raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
    end if;
    if reason is null or char_length(reason) < 5 then
      raise exception using errcode = '22023', message = 'ORDER_CANCEL_REASON_REQUIRED';
    end if;
    update public.stock_orders
    set status = 'CANCELLED', cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = reason,
        version = version + 1, updated_at = now()
    where id = order_row.id returning * into order_row;
    event_note := 'Order ' || order_row.order_number || ' cancelled: ' || reason;
  end if;

  if order_row.booking_id is not null then
    select id into request_id from public.inventory_requests
    where booking_id = order_row.booking_id and kind = 'BOOKING_CAR' and status in ('PENDING', 'IN_PROCESS');
    if request_id is not null then
      update public.inventory_requests
      set due_at = case when target_action = 'CANCEL' then due_at else order_row.expected_at::timestamptz end,
          version = version + 1, updated_at = now()
      where id = request_id;
      insert into public.inventory_request_events (organization_id, request_id, event, actor_id, note)
      values (organization, request_id, 'note', auth.uid(), event_note);
    end if;
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'stock_order.' || lower(target_action), 'stock_order', order_row.id::text,
    order_row.branch_id, jsonb_build_object('order_number', order_row.order_number, 'expected_at', order_row.expected_at,
      'reason', reason, 'lr_number', order_row.lr_number));
  return jsonb_build_object('id', order_row.id, 'status', order_row.status, 'version', order_row.version);
end;
$$;
revoke all on function public.update_stock_order(uuid, integer, text, date, text, text, text, text) from public, anon;
grant execute on function public.update_stock_order(uuid, integer, text, date, text, text, text, text) to authenticated;

-- ------------------------------------------------------------------ receive
-- target_units: [{"vin": "...", "chassis_number": "...", "engine_number": "...", "color": "..."}]
create or replace function public.receive_stock_order(
  target_order_id uuid,
  expected_version integer,
  target_units jsonb,
  target_received_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.create');
  order_row public.stock_orders%rowtype;
  unit jsonb;
  created jsonb;
  unit_ids uuid[] := '{}';
  allocated_vin text;
  booking_row public.bookings%rowtype;
  arrival timestamptz := coalesce(target_received_at, now());
  count_in integer;
begin
  select * into order_row from public.stock_orders
  where id = target_order_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, order_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'STOCK_ORDER_NOT_FOUND';
  end if;
  if order_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'STOCK_ORDER_VERSION_CONFLICT';
  end if;
  if order_row.status not in ('ORDERED', 'DISPATCHED') then
    raise exception using errcode = '23514', message = 'STOCK_ORDER_CLOSED';
  end if;
  if jsonb_typeof(target_units) <> 'array' then
    raise exception using errcode = '22023', message = 'ORDER_UNITS_REQUIRED';
  end if;
  count_in := jsonb_array_length(target_units);
  if count_in < 1 or order_row.received_quantity + count_in > order_row.quantity then
    raise exception using errcode = '22023', message = 'ORDER_UNITS_COUNT_INVALID';
  end if;

  for unit in select * from jsonb_array_elements(target_units)
  loop
    created := public.create_stock_unit(organization, order_row.branch_id, order_row.variant_id,
      unit ->> 'vin', coalesce(nullif(unit ->> 'chassis_number', ''), unit ->> 'vin'),
      nullif(unit ->> 'engine_number', ''), coalesce(nullif(unit ->> 'color', ''), order_row.color),
      'AVAILABLE', arrival, gen_random_uuid());
    unit_ids := unit_ids || (created ->> 'stock_unit_id')::uuid;
  end loop;
  update public.stock_units set stock_order_id = order_row.id where id = any(unit_ids);

  update public.stock_orders
  set received_quantity = received_quantity + count_in,
      status = case when received_quantity + count_in >= quantity then 'ARRIVED' else status end,
      arrived_at = case when received_quantity + count_in >= quantity then now() else arrived_at end,
      version = version + 1, updated_at = now()
  where id = order_row.id returning * into order_row;

  -- A car ordered for a customer goes to that customer as soon as it arrives.
  if order_row.booking_id is not null and app_private.has_permission(organization, 'inventory.allocate') then
    select * into booking_row from public.bookings where id = order_row.booking_id;
    if booking_row.status in ('CONFIRMED', 'AWAITING_ALLOCATION') and booking_row.cancel_requested_at is null
       and booking_row.deleted_at is null
       and not exists (select 1 from public.stock_allocations
                       where booking_id = booking_row.id and status in ('RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY')) then
      perform public.allocate_stock_unit(unit_ids[1], (select version from public.stock_units where id = unit_ids[1]),
        booking_row.id, 'ALLOCATED', null, null, gen_random_uuid());
      select vin into allocated_vin from public.stock_units where id = unit_ids[1];
    end if;
  end if;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'stock_order.received', 'stock_order', order_row.id::text, order_row.branch_id,
    jsonb_build_object('order_number', order_row.order_number, 'units', count_in,
      'received_quantity', order_row.received_quantity, 'allocated_vin', allocated_vin));
  return jsonb_build_object('id', order_row.id, 'status', order_row.status, 'version', order_row.version,
    'received_quantity', order_row.received_quantity, 'unit_ids', to_jsonb(unit_ids),
    'allocated_vin', allocated_vin, 'booking_id', order_row.booking_id);
end;
$$;
revoke all on function public.receive_stock_order(uuid, integer, jsonb, timestamptz) from public, anon;
grant execute on function public.receive_stock_order(uuid, integer, jsonb, timestamptz) to authenticated;

-- A booking cancelled while its car is on order: the order stays (the car can still be stocked)
-- but is no longer for that customer.
create or replace function app_private.detach_order_from_closed_booking()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'CANCELLED' and old.status is distinct from 'CANCELLED' then
    update public.stock_orders
    set booking_id = null,
        notes = left(coalesce(notes || E'\n', '') || 'Booking ' || new.booking_number
                     || ' cancelled; car will join free stock.', 1000),
        version = version + 1, updated_at = now()
    where booking_id = new.id and status in ('ORDERED', 'DISPATCHED');
  end if;
  return new;
end;
$$;
revoke all on function app_private.detach_order_from_closed_booking() from public, anon, authenticated;
drop trigger if exists bookings_detach_stock_order on public.bookings;
create trigger bookings_detach_stock_order
  after update of status on public.bookings
  for each row execute function app_private.detach_order_from_closed_booking();

-- ------------------------------------------------------------------ patches
do $patch$
declare
  definition text;
begin
  -- Vehicle Inventory is sales stock; the fleet has its own page. Also return the hold reason.
  definition := pg_get_functiondef('public.get_stock_unit_page(text, integer, integer, text, uuid, text, text)'::regprocedure);
  if position('stock_row.stock_class = ''SALE''' in definition) = 0 then
    if position($o$      and stock_row.branch_id = any(accessible_branch_ids)
  ), filtered_units$o$ in definition) = 0
       or position($o$      stock_row.photo_object_file_id
    from public.stock_units stock_row$o$ in definition) = 0
       or position($o$          'photo_object_file_id', page_row.photo_object_file_id
        ) order by$o$ in definition) = 0 then
      raise exception 'get_stock_unit_page anchor not found: sales-only rule not applied';
    end if;
    definition := replace(definition, $o$      and stock_row.branch_id = any(accessible_branch_ids)
  ), filtered_units$o$, $n$      and stock_row.branch_id = any(accessible_branch_ids)
      and stock_row.stock_class = 'SALE'
  ), filtered_units$n$);
    definition := replace(definition, $o$      stock_row.photo_object_file_id
    from public.stock_units stock_row$o$, $n$      stock_row.photo_object_file_id,
      stock_row.hold_reason,
      stock_row.stock_order_id
    from public.stock_units stock_row$n$);
    definition := replace(definition, $o$          'photo_object_file_id', page_row.photo_object_file_id
        ) order by$o$, $n$          'photo_object_file_id', page_row.photo_object_file_id,
          'hold_reason', page_row.hold_reason,
          'stock_order_id', page_row.stock_order_id
        ) order by$n$);
    execute definition;
  end if;

  -- The request queue shows the open order for a booking (what arrives when).
  definition := pg_get_functiondef('public.get_inventory_request_page(text, text, text, uuid, text, integer, integer)'::regprocedure);
  if position('''stock_order'',' in definition) = 0 then
    if position($o$        'outcome_note', paged.outcome_note, 'closed_at', paged.closed_at,$o$ in definition) = 0 then
      raise exception 'get_inventory_request_page anchor not found: stock order not applied';
    end if;
    execute replace(definition, $o$        'outcome_note', paged.outcome_note, 'closed_at', paged.closed_at,$o$,
      $n$        'outcome_note', paged.outcome_note, 'closed_at', paged.closed_at,
        'stock_order', (select jsonb_build_object('id', order_row.id, 'order_number', order_row.order_number,
            'status', order_row.status, 'expected_at', order_row.expected_at)
          from public.stock_orders order_row
          where paged.booking_id is not null and order_row.booking_id = paged.booking_id
            and order_row.status in ('ORDERED', 'DISPATCHED') limit 1),$n$);
  end if;
end;
$patch$;
