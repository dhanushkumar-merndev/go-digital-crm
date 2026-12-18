-- Free accessories per showroom (owner decision 2026-12-18).
--
-- The Accessories Manager marks a catalogue item free or paid for all showrooms (head office),
-- for selected showrooms or for one, with an optional "free until" date. A setting made for a
-- showroom wins over the all-showrooms one; an expired date stops counting by itself. Free means
-- the customer pays nothing for that item on the quotation and the booking: the list price is
-- kept for reference, stock still moves and the cost is still recorded. Counter sales and packs
-- keep their own prices.
--
-- 1. accessory_free_settings and app_private.accessory_free_state.
-- 2. set_accessory_free (Accessories Manager only). "All showrooms" from someone who sees every
--    showroom is head office's default (it covers showrooms opened later); from a manager with
--    one or some showrooms it is saved for each of theirs, never wider than their own scope.
-- 3. get_accessory_free_settings for the catalogue dialog.
-- 4. quotation_items.free_offer and booking_accessories.free_offer.
-- 5. save_quotation prices a free item at nothing and keeps it out of the discount to approve.
-- 6. A booking copies the free mark; an item the desk adds after booking is free the same way.
-- 7. Reads: picker, catalogue page, fitting job lines and quotation lines carry the mark.

select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ------------------------------------------------------------------ 1. settings
create table if not exists public.accessory_free_settings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  accessory_id uuid not null references public.accessories(id),
  -- null: every showroom (head office default); a branch: that showroom only.
  branch_id uuid references public.branches(id),
  is_free boolean not null,
  free_until date,
  reason text check (reason is null or char_length(reason) <= 200),
  set_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by uuid references auth.users(id),
  constraint accessory_free_until_only_when_free check (free_until is null or is_free)
);
create unique index if not exists accessory_free_settings_one_per_scope
  on public.accessory_free_settings (accessory_id, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where deleted_at is null;
create index if not exists accessory_free_settings_org_idx
  on public.accessory_free_settings (organization_id, accessory_id) where deleted_at is null;
alter table public.accessory_free_settings enable row level security;
alter table public.accessory_free_settings force row level security;
revoke all on table public.accessory_free_settings from anon, authenticated;

-- What a customer at this showroom pays for this item on this day: {free, free_until, source}.
-- source is BRANCH when the showroom's own setting decided it, ALL for head office, null when
-- nothing is set (paid).
create or replace function app_private.accessory_free_state(target_organization_id uuid,
  target_accessory_id uuid, target_branch_id uuid, target_day date default null)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with day_value as (
    select coalesce(target_day, (now() at time zone 'Asia/Kolkata')::date) as day
  ), live as (
    select setting_row.* from public.accessory_free_settings setting_row, day_value
    where setting_row.organization_id = target_organization_id
      and setting_row.accessory_id = target_accessory_id
      and setting_row.deleted_at is null
      and (setting_row.free_until is null or setting_row.free_until >= day_value.day)
      and (setting_row.branch_id is null
           or (target_branch_id is not null and setting_row.branch_id = target_branch_id))
  )
  select coalesce((
    select jsonb_build_object('free', live.is_free, 'free_until', live.free_until,
      'source', case when live.branch_id is null then 'ALL' else 'BRANCH' end)
    from live order by (live.branch_id is null) limit 1),
    jsonb_build_object('free', false, 'free_until', null, 'source', null));
$$;
revoke all on function app_private.accessory_free_state(uuid, uuid, uuid, date) from public, anon, authenticated;

create or replace function app_private.accessory_is_free(target_organization_id uuid,
  target_accessory_id uuid, target_branch_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((app_private.accessory_free_state(target_organization_id, target_accessory_id,
    target_branch_id)->>'free')::boolean, false);
$$;
revoke all on function app_private.accessory_is_free(uuid, uuid, uuid) from public, anon, authenticated;

-- ------------------------------------------------------------------ 2. set
-- target_is_free null clears the setting for those showrooms (they follow head office again).
-- target_scope: ALL (no branches), SELECTED (one or more), ONE (exactly one).
create or replace function public.set_accessory_free(target_accessory_id uuid, target_is_free boolean,
  target_scope text, target_branch_ids uuid[] default '{}', target_free_until date default null,
  target_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.manage');
  scope_value text := upper(btrim(coalesce(target_scope, '')));
  branches uuid[] := coalesce(target_branch_ids, '{}');
  reason_value text := nullif(btrim(coalesce(target_reason, '')), '');
  today date := (now() at time zone 'Asia/Kolkata')::date;
  accessory_row public.accessories%rowtype;
  scope_branch uuid;
  head_office boolean;
  changed integer := 0;
begin
  if not app_private.is_accessories_lead(organization) then
    raise exception using errcode = '42501', message = 'ACCESSORIES_LEAD_REQUIRED';
  end if;
  if scope_value not in ('ALL', 'SELECTED', 'ONE')
     or (scope_value = 'ALL' and cardinality(branches) > 0)
     or (scope_value = 'SELECTED' and cardinality(branches) not between 1 and 200)
     or (scope_value = 'ONE' and cardinality(branches) <> 1)
     or cardinality(branches) <> (select count(distinct branch) from unnest(branches) branch)
     or char_length(coalesce(reason_value, '')) > 200
     or (target_free_until is not null and (target_is_free is distinct from true or target_free_until < today
                                            or target_free_until > today + 730)) then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_FREE';
  end if;
  select * into accessory_row from public.accessories
  where id = target_accessory_id and organization_id = organization;
  if not found then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_NOT_FOUND';
  end if;
  -- Head office's default reaches every showroom, so only someone who sees them all sets it;
  -- anyone else's "all" means each showroom they manage.
  head_office := scope_value = 'ALL' and app_private.has_organization_wide_scope(organization);
  if scope_value = 'ALL' and not head_office then
    select coalesce(array_agg(branch_row.id order by branch_row.name), '{}') into branches
    from public.branches branch_row
    where branch_row.organization_id = organization and branch_row.active
      and app_private.can_access_branch(organization, branch_row.id);
    if cardinality(branches) = 0 then
      raise exception using errcode = '42501', message = 'BRANCH_SCOPE_DENIED';
    end if;
  end if;
  if exists (select 1 from unnest(branches) branch
             where not exists (select 1 from public.branches branch_row
                               where branch_row.id = branch and branch_row.organization_id = organization)
                or not app_private.can_access_branch(organization, branch)) then
    raise exception using errcode = '42501', message = 'BRANCH_SCOPE_DENIED';
  end if;

  for scope_branch in
    select null::uuid where head_office
    union all
    select branch from unnest(branches) branch where not head_office
  loop
    if target_is_free is null then
      update public.accessory_free_settings
      set deleted_at = now(), deleted_by = auth.uid(), updated_at = now()
      where accessory_id = accessory_row.id and deleted_at is null
        and branch_id is not distinct from scope_branch;
    else
      update public.accessory_free_settings
      set is_free = target_is_free, free_until = target_free_until, reason = reason_value,
          set_by = auth.uid(), updated_at = now()
      where accessory_id = accessory_row.id and deleted_at is null
        and branch_id is not distinct from scope_branch;
      if not found then
        insert into public.accessory_free_settings (organization_id, accessory_id, branch_id, is_free,
          free_until, reason, set_by)
        values (organization, accessory_row.id, scope_branch, target_is_free, target_free_until, reason_value,
          auth.uid());
      end if;
    end if;
    changed := changed + 1;
  end loop;

  perform app_private.accessory_audit(organization, null,
    case when target_is_free is null then 'accessory.free_cleared'
         when target_is_free then 'accessory.free_set' else 'accessory.paid_set' end,
    'accessory', accessory_row.id,
    jsonb_build_object('scope', scope_value, 'head_office', head_office, 'branch_ids', to_jsonb(branches), 'free_until', target_free_until,
      'reason', reason_value, 'showrooms', changed));
  return public.get_accessory_free_settings(accessory_row.id);
end;
$$;
revoke all on function public.set_accessory_free(uuid, boolean, text, uuid[], date, text) from public, anon;
grant execute on function public.set_accessory_free(uuid, boolean, text, uuid[], date, text) to authenticated;

-- ------------------------------------------------------------------ 3. read
-- Head office's setting, each showroom's own setting the caller can see, and what each of the
-- caller's showrooms pays today.
create or replace function public.get_accessory_free_settings(target_accessory_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.view', false);
  accessory_row public.accessories%rowtype;
begin
  select * into accessory_row from public.accessories
  where id = target_accessory_id and organization_id = organization;
  if not found then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'accessory_id', accessory_row.id, 'name', accessory_row.name, 'price', accessory_row.price,
    'can_edit', app_private.has_permission(organization, 'accessories.manage')
                and app_private.is_accessories_lead(organization),
    'can_set_all', app_private.has_organization_wide_scope(organization),
    'head_office', (
      select jsonb_build_object('is_free', setting_row.is_free, 'free_until', setting_row.free_until,
        'reason', setting_row.reason, 'updated_at', setting_row.updated_at,
        'set_by_name', (select full_name from public.profiles where id = setting_row.set_by))
      from public.accessory_free_settings setting_row
      where setting_row.accessory_id = accessory_row.id and setting_row.branch_id is null
        and setting_row.deleted_at is null),
    'showrooms', coalesce((
      select jsonb_agg(jsonb_build_object(
        'branch_id', branch_row.id, 'branch_name', branch_row.name,
        'own', (select jsonb_build_object('is_free', setting_row.is_free, 'free_until', setting_row.free_until,
                  'reason', setting_row.reason, 'updated_at', setting_row.updated_at,
                  'set_by_name', (select full_name from public.profiles where id = setting_row.set_by))
                from public.accessory_free_settings setting_row
                where setting_row.accessory_id = accessory_row.id and setting_row.branch_id = branch_row.id
                  and setting_row.deleted_at is null),
        'today', app_private.accessory_free_state(organization, accessory_row.id, branch_row.id))
        order by branch_row.name)
      from public.branches branch_row
      where branch_row.organization_id = organization and branch_row.active
        and app_private.can_access_branch(organization, branch_row.id)), '[]'::jsonb));
end;
$$;
revoke all on function public.get_accessory_free_settings(uuid) from public, anon;
grant execute on function public.get_accessory_free_settings(uuid) to authenticated;

-- ------------------------------------------------------------------ 4. marks on lines
alter table public.quotation_items add column if not exists free_offer boolean not null default false;
alter table public.booking_accessories add column if not exists free_offer boolean not null default false;

-- ------------------------------------------------------------------ 5. save_quotation
do $patch$
declare
  definition text := pg_get_functiondef('public.save_quotation(uuid, bigint, uuid, jsonb, uuid)'::regprocedure);
  pieces text[][] := array[
    -- a. one more variable
    array[$o$  discount_amount numeric := 0;$o$,
          $n$  discount_amount numeric := 0;
  item_free boolean := false;$n$],
    -- b. after the catalogue check, a free item costs the customer nothing and is no discount
    array[$o$    perform app_private.validate_quotation_accessory(current_organization_id, normalized_type, item);
    gross_amount := gross_amount + item_quantity * item_unit_price;
    discount_amount := discount_amount + greatest(-item_adjustment, 0);$o$,
          $n$    perform app_private.validate_quotation_accessory(current_organization_id, normalized_type, item);
    item_free := normalized_type = 'ACCESSORY'
      and nullif(btrim(coalesce(item->>'accessory_id', '')), '') is not null
      and app_private.accessory_is_free(current_organization_id, (item->>'accessory_id')::uuid, lead_row.branch_id);
    if item_free then
      item_adjustment := -(item_quantity * item_unit_price);
    end if;
    gross_amount := gross_amount + item_quantity * item_unit_price;
    if not item_free then
      discount_amount := discount_amount + greatest(-item_adjustment, 0);
    end if;$n$],
    -- c. carry the mark
    array[$o$      'accessory_pack_id', lower(nullif(btrim(coalesce(item->>'accessory_pack_id', '')), ''))
    )));$o$,
          $n$      'accessory_pack_id', lower(nullif(btrim(coalesce(item->>'accessory_pack_id', '')), '')),
      'free_offer', case when item_free then true end
    )));$n$],
    array[$o$    quantity, unit_price, adjustment, accessory_id, accessory_pack_id
  )$o$,
          $n$    quantity, unit_price, adjustment, accessory_id, accessory_pack_id, free_offer
  )$n$],
    array[$o$    (item_row->>'accessory_pack_id')::uuid
  from jsonb_array_elements(normalized_items) item_row;$o$,
          $n$    (item_row->>'accessory_pack_id')::uuid,
    coalesce((item_row->>'free_offer')::boolean, false)
  from jsonb_array_elements(normalized_items) item_row;$n$]
  ];
  piece text[];
begin
  if position('item_free boolean' in definition) > 0 then
    return;
  end if;
  foreach piece slice 1 in array pieces loop
    if (char_length(definition) - char_length(replace(definition, piece[1], ''))) / char_length(piece[1]) <> 1 then
      raise exception 'save_quotation patch anchor not unique: %', left(piece[1], 80);
    end if;
    definition := replace(definition, piece[1], piece[2]);
  end loop;
  execute definition;
end;
$patch$;

-- Approval is weighed against what the customer pays for, so free items do not dilute it.
do $patch$
declare
  definition text := pg_get_functiondef('public.save_quotation(uuid, bigint, uuid, jsonb, uuid)'::regprocedure);
  old_text constant text := $o$  requires_approval := discount_amount > gross_amount
    * app_private.quotation_discount_approval_percent(current_organization_id, lead_row.branch_id)$o$;
  new_text constant text := $n$  requires_approval := discount_amount > (gross_amount - coalesce((
      select sum((free_line->>'quantity')::numeric * (free_line->>'unit_price')::numeric)
      from jsonb_array_elements(normalized_items) free_line
      where coalesce((free_line->>'free_offer')::boolean, false)), 0))
    * app_private.quotation_discount_approval_percent(current_organization_id, lead_row.branch_id)$n$;
begin
  if position('free_line' in definition) > 0 then
    return;
  end if;
  if (char_length(definition) - char_length(replace(definition, old_text, ''))) / char_length(old_text) <> 1 then
    raise exception 'save_quotation approval anchor not unique';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ 6. booking and desk
do $patch$
declare
  definition text := pg_get_functiondef('app_private.copy_quotation_accessories(public.bookings)'::regprocedure);
  old_text constant text := $o$      insert into public.booking_accessories (organization_id, booking_id, accessory_id, quantity, unit_price,
        status, source, mrp, discount, job_id, quotation_item_id, added_by)
      values (target_booking.organization_id, target_booking.id, item_row.accessory_id, units, unit,
        'ORDERED', 'QUOTATION', accessory_row.price, greatest(accessory_row.price * units - unit * units, 0),
        job_row.id, item_row.id, target_booking.assigned_user_id);$o$;
  new_text constant text := $n$      insert into public.booking_accessories (organization_id, booking_id, accessory_id, quantity, unit_price,
        status, source, mrp, discount, job_id, quotation_item_id, added_by, free_offer)
      values (target_booking.organization_id, target_booking.id, item_row.accessory_id, units, unit,
        'ORDERED', 'QUOTATION', accessory_row.price, greatest(accessory_row.price * units - unit * units, 0),
        job_row.id, item_row.id, target_booking.assigned_user_id, item_row.free_offer);$n$;
begin
  if position('item_row.free_offer' in definition) > 0 then
    return;
  end if;
  if (char_length(definition) - char_length(replace(definition, old_text, ''))) / char_length(old_text) <> 1 then
    raise exception 'copy_quotation_accessories anchor not unique';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- An item the desk adds after booking is free when it is free for the booking's showroom today.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.add_accessory_job_item(uuid, uuid, integer, numeric, text, uuid)'::regprocedure);
  pieces text[][] := array[
    array[$o$  approval text;$o$,
          $n$  approval text;
  item_free boolean := false;
  unit_value numeric;$n$],
    array[$o$  select executive_discount_limit_pct into limit_pct from public.accessories_settings where organization_id = organization;
  discount_pct := case when accessory_row.price > 0 then (accessory_row.price - target_unit_price) * 100 / accessory_row.price else 0 end;
  approval := case when discount_pct > coalesce(limit_pct, 10) and not lead then 'PENDING' else 'NOT_NEEDED' end;
  insert into public.booking_accessories (organization_id, booking_id, accessory_id, quantity, unit_price, status,
    source, mrp, discount, job_id, approval_status, added_by, note)
  values (organization, booking_row.id, accessory_row.id, target_quantity, target_unit_price, 'ORDERED', 'DESK',
    accessory_row.price, (accessory_row.price - target_unit_price) * target_quantity, job_row.id, approval,
    auth.uid(), note_value)$o$,
          $n$  item_free := app_private.accessory_is_free(organization, accessory_row.id, booking_row.branch_id);
  unit_value := case when item_free then 0 else target_unit_price end;
  select executive_discount_limit_pct into limit_pct from public.accessories_settings where organization_id = organization;
  discount_pct := case when item_free then 0
                       when accessory_row.price > 0 then (accessory_row.price - unit_value) * 100 / accessory_row.price else 0 end;
  approval := case when discount_pct > coalesce(limit_pct, 10) and not lead then 'PENDING' else 'NOT_NEEDED' end;
  insert into public.booking_accessories (organization_id, booking_id, accessory_id, quantity, unit_price, status,
    source, mrp, discount, job_id, approval_status, added_by, note, free_offer)
  values (organization, booking_row.id, accessory_row.id, target_quantity, unit_value, 'ORDERED', 'DESK',
    accessory_row.price, (accessory_row.price - unit_value) * target_quantity, job_row.id, approval,
    auth.uid(), note_value, item_free)$n$],
    array[$o$    accessory_row.name || ' ×' || target_quantity || ' at ' || app_private.accessory_rupees(target_unit_price)$o$,
          $n$    accessory_row.name || ' ×' || target_quantity || case when item_free then ' · free'
                                                      else ' at ' || app_private.accessory_rupees(unit_value) end$n$],
    array[$o$      'quantity', target_quantity, 'unit_price', target_unit_price, 'mrp', accessory_row.price,$o$,
          $n$      'quantity', target_quantity, 'unit_price', unit_value, 'mrp', accessory_row.price, 'free', item_free,$n$]
  ];
  piece text[];
begin
  if position('item_free boolean' in definition) > 0 then
    return;
  end if;
  foreach piece slice 1 in array pieces loop
    if (char_length(definition) - char_length(replace(definition, piece[1], ''))) / char_length(piece[1]) <> 1 then
      raise exception 'add_accessory_job_item patch anchor not unique: %', left(piece[1], 80);
    end if;
    definition := replace(definition, piece[1], piece[2]);
  end loop;
  execute definition;
end;
$patch$;

-- ------------------------------------------------------------------ 7. reads
-- Fitting job and booking card lines.
do $patch$
declare
  definition text := pg_get_functiondef('app_private.accessory_job_items_json(uuid)'::regprocedure);
  old_text constant text := $o$    'line_total', item_row.unit_price * item_row.quantity,$o$;
  new_text constant text := $n$    'line_total', item_row.unit_price * item_row.quantity, 'free_offer', item_row.free_offer,$n$;
begin
  if position('free_offer' in definition) > 0 then
    return;
  end if;
  if (char_length(definition) - char_length(replace(definition, old_text, ''))) / char_length(old_text) <> 1 then
    raise exception 'accessory_job_items_json anchor not unique';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- Quotation lines on both quotation reads.
do $patch$
declare
  target regprocedure;
  definition text;
  old_text constant text := $o$'accessory_pack_id', item_row.accessory_pack_id$o$;
  new_text constant text := $n$'accessory_pack_id', item_row.accessory_pack_id, 'free_offer', item_row.free_offer$n$;
begin
  for target in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'app_private')
      and p.proname in ('get_sales_consultant_quotation_workspace_page', 'get_quotation_workspace_page_legacy')
  loop
    definition := pg_get_functiondef(target);
    continue when position('free_offer' in definition) > 0;
    if (char_length(definition) - char_length(replace(definition, old_text, ''))) / char_length(old_text) <> 1 then
      raise exception '% anchor not unique', target;
    end if;
    execute replace(definition, old_text, new_text);
  end loop;
end;
$patch$;

-- The Sales picker: is each item free at the quotation's showroom today.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_accessory_picker(text, uuid, uuid, text)'::regprocedure);
  old_text constant text := $o$          'price', accessory_row.price, 'oem', accessory_row.oem,$o$;
  new_text constant text := $n$          'price', accessory_row.price, 'oem', accessory_row.oem,
          'free', app_private.accessory_free_state(organization, accessory_row.id, branch),$n$;
begin
  if position('accessory_free_state' in definition) > 0 then
    return;
  end if;
  if (char_length(definition) - char_length(replace(definition, old_text, ''))) / char_length(old_text) <> 1 then
    raise exception 'get_accessory_picker anchor not unique';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- The catalogue: head office's setting and how many showrooms have their own.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_accessory_catalogue_page(text, text, uuid, boolean, integer, integer)'::regprocedure);
  old_text constant text := $o$        'updated_at', paged.updated_at
      ) order by paged.rn)$o$;
  new_text constant text := $n$        'updated_at', paged.updated_at,
        'free', jsonb_build_object(
          'head_office', (select jsonb_build_object('is_free', setting_row.is_free, 'free_until', setting_row.free_until)
                          from public.accessory_free_settings setting_row
                          where setting_row.accessory_id = paged.id and setting_row.branch_id is null
                            and setting_row.deleted_at is null
                            and (setting_row.free_until is null
                                 or setting_row.free_until >= (now() at time zone 'Asia/Kolkata')::date)),
          'free_showrooms', (select count(*) from public.accessory_free_settings setting_row
                             where setting_row.accessory_id = paged.id and setting_row.branch_id is not null
                               and setting_row.deleted_at is null and setting_row.is_free
                               and (setting_row.free_until is null
                                    or setting_row.free_until >= (now() at time zone 'Asia/Kolkata')::date)),
          'paid_showrooms', (select count(*) from public.accessory_free_settings setting_row
                             where setting_row.accessory_id = paged.id and setting_row.branch_id is not null
                               and setting_row.deleted_at is null and not setting_row.is_free))
      ) order by paged.rn)$n$;
begin
  if position('free_showrooms' in definition) > 0 then
    return;
  end if;
  if (char_length(definition) - char_length(replace(definition, old_text, ''))) / char_length(old_text) <> 1 then
    raise exception 'get_accessory_catalogue_page anchor not unique';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
