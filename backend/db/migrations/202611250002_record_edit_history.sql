-- Edit history for leads and customers: who changed which detail, from what to what.
--
-- Telecallers and Sales Consultants already edit lead details (update_lead,
-- update_lead_requirements, set_lead_buyer_type) and Customer 360 (update_customer_360),
-- under lead.update / customer.update and their record scope. The audit rows those
-- functions write say only which fields were sent. Owner decision 2026-11-25: every edit
-- keeps a history of who edited what, visible on the lead and on Customer 360.
--
-- record_edit_history holds one row per changed field (or per added / removed contact,
-- address or vehicle), written by triggers, so every path that edits these tables is
-- covered, including ones added later. Only edits made by a signed-in person are kept
-- (auth.uid() set); system jobs that touch these rows are not edits. A save that changes
-- nothing writes nothing. Rows of one save share changed_at (transaction time), so the
-- page shows them as one edit.
--
-- The values include personal details (phone, email, address), so the table is not
-- readable directly. get_record_edit_history returns it only to someone who can already
-- see the record: customer.view plus customer scope, or lead.view plus lead scope.
--
-- Rows are append-only; ordinary users cannot change or delete them. Tenant purge removes
-- them with the tenant (retention allowlist).

create table public.record_edit_history (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  resource_type text not null,
  resource_id uuid not null,
  source_table text not null,
  source_row_id uuid,
  change_kind text not null,
  field_key text not null,
  field_label text,
  old_value jsonb,
  new_value jsonb,
  changed_by uuid references public.profiles(id),
  changed_at timestamptz not null default now(),
  constraint record_edit_history_resource_type_check
    check (resource_type in ('CUSTOMER', 'LEAD')),
  constraint record_edit_history_change_kind_check
    check (change_kind in ('CHANGED', 'ADDED', 'REMOVED'))
);

create index record_edit_history_resource_idx
  on public.record_edit_history
  (organization_id, resource_type, resource_id, changed_at desc, id desc);

alter table public.record_edit_history enable row level security;
revoke all on table public.record_edit_history from public, anon, authenticated;
grant all on table public.record_edit_history to service_role;

insert into app_private.retention_table_allowlist (table_name, disposition, delete_order)
values ('record_edit_history', 'DELETE', 15);

-- Trigger arguments: resource type, the column holding the resource id, the mode, then the
-- watched columns.
--   mode 'fields': a one-per-record table (the lead, the customer, lead requirements);
--                  every watched column that changed is one row. An insert counts as
--                  each filled column changing from empty.
--   mode 'rows':   a collection (contacts, addresses, vehicles); an insert is one ADDED
--                  row, a delete one REMOVED row, an update one row per changed column.
-- A jsonb object column named additional_fields is compared key by key.
create function app_private.record_edit_history_trigger()
returns trigger
language plpgsql security definer set search_path to ''
as $$
declare
  actor uuid := auth.uid();
  resource_type text := tg_argv[0];
  id_column text := tg_argv[1];
  mode text := tg_argv[2];
  watched text[] := tg_argv[3:];
  old_row jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  new_row jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  current_row jsonb := coalesce(new_row, old_row);
  org uuid := (current_row ->> 'organization_id')::uuid;
  resource uuid := (current_row ->> id_column)::uuid;
  row_id uuid := case when current_row ? 'id' then (current_row ->> 'id')::uuid end;
  label text;
  field text;
  key text;
  before_value jsonb;
  after_value jsonb;
  snapshot jsonb;
begin
  if actor is null or org is null or resource is null then
    return null;
  end if;

  -- Custom field values: one field per definition, labelled with its current name.
  if tg_table_name = 'custom_field_values' then
    if (current_row ->> 'resource_type') not in ('CUSTOMER', 'LEAD') then
      return null;
    end if;
    resource_type := current_row ->> 'resource_type';
    before_value := old_row -> 'value';
    after_value := new_row -> 'value';
    if before_value is not distinct from after_value
      or (before_value is null and after_value = 'null'::jsonb) then
      return null;
    end if;
    select definition_row.label into label
    from public.custom_field_definitions definition_row
    where definition_row.id = (current_row ->> 'definition_id')::uuid;
    insert into public.record_edit_history (organization_id, resource_type, resource_id,
      source_table, source_row_id, change_kind, field_key, field_label, old_value, new_value,
      changed_by)
    values (org, resource_type, resource, tg_table_name, row_id, 'CHANGED',
      'custom:' || (current_row ->> 'definition_id'), label, before_value, after_value, actor);
    return null;
  end if;

  if mode = 'rows' and tg_op in ('INSERT', 'DELETE') then
    snapshot := '{}'::jsonb;
    foreach field in array watched loop
      if current_row -> field is not null and current_row -> field <> 'null'::jsonb then
        snapshot := snapshot || jsonb_build_object(field, current_row -> field);
      end if;
    end loop;
    insert into public.record_edit_history (organization_id, resource_type, resource_id,
      source_table, source_row_id, change_kind, field_key, old_value, new_value, changed_by)
    values (org, resource_type, resource, tg_table_name, row_id,
      case tg_op when 'INSERT' then 'ADDED' else 'REMOVED' end, 'row',
      case when tg_op = 'DELETE' then snapshot end,
      case when tg_op = 'INSERT' then snapshot end, actor);
    return null;
  end if;

  foreach field in array watched loop
    before_value := old_row -> field;
    after_value := new_row -> field;
    if field = 'additional_fields' then
      for key in
        select object_key from jsonb_object_keys(
          case when jsonb_typeof(before_value) = 'object' then before_value else '{}' end
          || case when jsonb_typeof(after_value) = 'object' then after_value else '{}' end
        ) object_key
      loop
        if (before_value -> key) is distinct from (after_value -> key)
          and not (coalesce(before_value -> key, 'null') = 'null'
            and coalesce(after_value -> key, 'null') = 'null') then
          insert into public.record_edit_history (organization_id, resource_type,
            resource_id, source_table, source_row_id, change_kind, field_key, old_value,
            new_value, changed_by)
          values (org, resource_type, resource, tg_table_name, row_id, 'CHANGED',
            'additional_fields.' || key, before_value -> key, after_value -> key, actor);
        end if;
      end loop;
    elsif before_value is distinct from after_value
      and not (coalesce(before_value, 'null') = 'null'
        and coalesce(after_value, 'null') = 'null') then
      insert into public.record_edit_history (organization_id, resource_type, resource_id,
        source_table, source_row_id, change_kind, field_key, old_value, new_value, changed_by)
      values (org, resource_type, resource, tg_table_name, row_id, 'CHANGED', field,
        before_value, after_value, actor);
    end if;
  end loop;
  return null;
end;
$$;

revoke all on function app_private.record_edit_history_trigger() from public, anon, authenticated;

create trigger record_lead_edit_history
  after update on public.leads
  for each row execute function app_private.record_edit_history_trigger(
    'LEAD', 'id', 'fields',
    'customer_name', 'phone', 'email', 'interested_model', 'lifecycle_status', 'temperature',
    'next_followup_at', 'lost_reason', 'buyer_type', 'source', 'source_detail', 'campaign',
    'call_language');

create trigger record_lead_requirements_edit_history
  after insert or update on public.lead_requirements
  for each row execute function app_private.record_edit_history_trigger(
    'LEAD', 'lead_id', 'fields',
    'variant', 'fuel_type', 'transmission', 'colour_preference', 'usage', 'delivery_timeline',
    'purchase_timeline', 'budget_min', 'budget_max', 'preferred_brand', 'purchase_type',
    'finance_required', 'finance_note', 'exchange_required', 'expected_exchange_value',
    'insurance_preference', 'rto_preference', 'preferred_services', 'test_drive_required',
    'competitors');

create trigger record_lead_company_edit_history
  after insert or update on public.lead_company_profiles
  for each row execute function app_private.record_edit_history_trigger(
    'LEAD', 'lead_id', 'fields',
    'company_name', 'company_type', 'industry', 'gstin', 'pan', 'contact_person',
    'contact_designation', 'company_phone', 'company_email', 'address_line', 'city', 'state',
    'postal_code', 'funding_mode', 'lease_type', 'lessor_name', 'lease_tenure_months');

create trigger record_customer_edit_history
  after update on public.customers
  for each row execute function app_private.record_edit_history_trigger(
    'CUSTOMER', 'id', 'fields',
    'full_name', 'primary_phone', 'primary_email', 'whatsapp_phone', 'additional_fields');

create trigger record_customer_contact_edit_history
  after insert or update or delete on public.customer_contacts
  for each row execute function app_private.record_edit_history_trigger(
    'CUSTOMER', 'customer_id', 'rows', 'type', 'value', 'is_primary');

create trigger record_customer_address_edit_history
  after insert or update or delete on public.customer_addresses
  for each row execute function app_private.record_edit_history_trigger(
    'CUSTOMER', 'customer_id', 'rows', 'address_type', 'address');

create trigger record_customer_vehicle_edit_history
  after insert or update or delete on public.customer_vehicles
  for each row execute function app_private.record_edit_history_trigger(
    'CUSTOMER', 'customer_id', 'rows',
    'registration', 'brand', 'model', 'variant', 'model_year', 'fuel_type', 'transmission',
    'odometer_km', 'ownership', 'purchase_year');

create trigger record_custom_field_edit_history
  after insert or update on public.custom_field_values
  for each row execute function app_private.record_edit_history_trigger(
    'CUSTOMER', 'resource_id', 'fields', 'value');

-- One page of a lead's or customer's edit history, newest first, with the editor's name.
-- Keyset paging on (changed_at, id).
create function public.get_record_edit_history(
  target_resource_type text,
  target_resource_id uuid,
  target_limit integer default 25,
  target_before_at timestamptz default null,
  target_before_id uuid default null
)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  page_size integer := least(greatest(coalesce(target_limit, 25), 1), 100);
  kind text := upper(btrim(coalesce(target_resource_type, '')));
  items jsonb;
  has_more boolean;
begin
  if auth.uid() is null or org is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if kind not in ('CUSTOMER', 'LEAD') or target_resource_id is null
    or (target_before_at is null) <> (target_before_id is null) then
    raise exception using errcode = '22023', message = 'INVALID_EDIT_HISTORY_REQUEST';
  end if;
  if (kind = 'CUSTOMER' and not (
        app_private.has_permission(org, 'customer.view')
        and app_private.can_access_customer(org, target_resource_id)))
    or (kind = 'LEAD' and not exists (
        select 1 from public.leads lead_row
        where lead_row.id = target_resource_id and lead_row.organization_id = org)
      or kind = 'LEAD' and not app_private.can_access_lead(target_resource_id)) then
    raise exception using errcode = '42501', message = 'EDIT_HISTORY_ACCESS_DENIED';
  end if;

  with page as (
    select history_row.*
    from public.record_edit_history history_row
    where history_row.organization_id = org
      and history_row.resource_type = kind
      and history_row.resource_id = target_resource_id
      and (target_before_at is null
        or (history_row.changed_at, history_row.id) < (target_before_at, target_before_id))
    order by history_row.changed_at desc, history_row.id desc
    limit page_size + 1
  )
  select
    coalesce(jsonb_agg(jsonb_build_object(
      'id', page.id,
      'changed_at', page.changed_at,
      'changed_by', page.changed_by,
      'changed_by_name', coalesce(nullif(btrim(profile_row.full_name), ''), 'Unknown user'),
      'source_table', page.source_table,
      'change_kind', page.change_kind,
      'field_key', page.field_key,
      'field_label', page.field_label,
      'old_value', page.old_value,
      'new_value', page.new_value
    ) order by page.changed_at desc, page.id desc) filter (where page.rn <= page_size), '[]'),
    count(*) > page_size
  into items, has_more
  from (select page.*, row_number() over (order by page.changed_at desc, page.id desc) rn
        from page) page
  left join public.profiles profile_row on profile_row.id = page.changed_by;

  return jsonb_build_object(
    'items', items,
    'next_cursor', case when has_more then jsonb_build_object(
      'before_at', items -> -1 ->> 'changed_at',
      'before_id', items -> -1 ->> 'id') end
  );
end;
$$;

revoke all on function public.get_record_edit_history(text, uuid, integer, timestamptz, uuid)
  from public, anon;
grant execute on function public.get_record_edit_history(text, uuid, integer, timestamptz, uuid)
  to authenticated, service_role;
