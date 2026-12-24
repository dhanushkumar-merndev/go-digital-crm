-- Client Admin, part 4 (product decision 2026-12-24): the dealership's own lists, the lead source
-- switch, custom fields on leads and bookings, and the setup checklist.
--
--  * crm_lists: one row per dealership and list. No row means the built-in list. Reasons are stored as
--    text on the record, so changing a list never touches old records.
--  * A lead source that is off is hidden from manual entry. A live connection still saves its leads.
--  * Custom fields work on Customers, Leads and Bookings; the department modules stay closed until
--    their pages show them.

create table if not exists public.crm_lists (
  organization_id uuid not null references public.organizations (id),
  list_key text not null check (list_key in ('LOST_REASONS', 'FOLLOWUP_REASONS')),
  options text[] not null check (cardinality(options) between 1 and 40),
  version bigint not null default 1,
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now(),
  primary key (organization_id, list_key)
);
alter table public.crm_lists enable row level security;
alter table public.crm_lists force row level security;
revoke all on public.crm_lists from public, anon, authenticated;

create or replace function app_private.default_crm_list(target_key text)
returns text[]
language sql immutable set search_path to ''
as $function$
  select case target_key
    when 'LOST_REASONS' then array['Price', 'Chose Competitor', 'Budget', 'Feature Missing', 'Finance Issue',
      'Delivery Delay', 'Stock Unavailable', 'No Response', 'Service Concern', 'Other']
    when 'FOLLOWUP_REASONS' then array['Customer Callback', 'General Follow-up'] end;
$function$;

-- Read by every signed-in member of the dealership: the forms need it.
create or replace function public.get_crm_lists()
returns jsonb
language plpgsql stable security definer set search_path to ''
as $function$
declare
  org uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or org is null then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  return jsonb_build_object(
    'lists', (select jsonb_object_agg(k, jsonb_build_object(
        'options', to_jsonb(coalesce(l.options, app_private.default_crm_list(k))), 'version', coalesce(l.version, 0)))
      from unnest(array['LOST_REASONS', 'FOLLOWUP_REASONS']) k
      left join public.crm_lists l on l.organization_id = org and l.list_key = k),
    'sources_off', coalesce((select jsonb_agg(distinct s.canonical_source) from public.lead_sources s
      where s.organization_id = org and not s.active
        and not exists (select 1 from public.lead_sources o where o.organization_id = org
          and o.canonical_source = s.canonical_source and o.active)), '[]'::jsonb));
end;
$function$;

create or replace function public.save_crm_list(target_key text, target_options text[], target_expected_version bigint)
returns jsonb
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['integration.manage']);
  clean text[];
  old public.crm_lists%rowtype;
  saved public.crm_lists%rowtype;
begin
  perform app_private.assert_admin_branch_write(org, null);
  if app_private.default_crm_list(target_key) is null then
    raise exception using errcode = '22023', message = 'INVALID_LIST';
  end if;
  select array_agg(btrim(o.option) order by o.n) into clean
  from unnest(target_options) with ordinality o(option, n) where btrim(coalesce(o.option, '')) <> '';
  if coalesce(cardinality(clean), 0) not between 1 and 40
    or exists (select 1 from unnest(clean) c where char_length(c) not between 3 and 60)
    or (select count(distinct lower(c)) from unnest(clean) c) <> cardinality(clean) then
    raise exception using errcode = '22023', message = 'INVALID_LIST';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('crm_list:' || org || target_key, 0));
  select * into old from public.crm_lists l where l.organization_id = org and l.list_key = target_key;
  if coalesce(old.version, 0) is distinct from target_expected_version then
    raise exception using errcode = 'PT409', message = 'LIST_CHANGED';
  end if;
  insert into public.crm_lists as l (organization_id, list_key, options, updated_by)
  values (org, target_key, clean, auth.uid())
  on conflict (organization_id, list_key) do update set options = excluded.options, version = l.version + 1,
    updated_by = excluded.updated_by, updated_at = now()
  returning * into saved;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'crm_list.changed', 'crm_list', target_key, jsonb_build_object(
    'from', to_jsonb(coalesce(old.options, app_private.default_crm_list(target_key))), 'to', to_jsonb(clean)));
  return jsonb_build_object('options', to_jsonb(saved.options), 'version', saved.version);
end;
$function$;

-- ------------------------------------------------------------------ lead sources
create or replace function app_private.canonical_lead_sources()
returns text[]
language sql immutable set search_path to ''
as $function$
  select array['Facebook', 'Instagram', 'Google Ads', 'Website', 'WhatsApp Business', 'CarWale', 'CarDekho',
    'Justdial', 'IndiaMART', 'Manual', 'Walk-in', 'Tele-in', 'Other'];
$function$;

create or replace function public.get_lead_source_settings()
returns jsonb
language plpgsql stable security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['integration.manage']);
begin
  return (
    with recent as (
      select l.source, count(*) as leads, count(*) filter (where l.connection_id is not null) as from_connection, max(l.created_at) as last_at
      from public.leads l where l.organization_id = org and l.deleted_at is null and l.created_at > now() - interval '30 days'
      group by l.source
    )
    select jsonb_agg(jsonb_build_object('source', c.source,
      'active', not exists (select 1 from public.lead_sources s where s.organization_id = org and s.canonical_source = c.source and not s.active)
        or exists (select 1 from public.lead_sources s where s.organization_id = org and s.canonical_source = c.source and s.active),
      'leads_30_days', coalesce(r.leads, 0), 'from_connection_30_days', coalesce(r.from_connection, 0), 'last_lead_at', r.last_at) order by c.n)
    from unnest(app_private.canonical_lead_sources()) with ordinality c(source, n)
    left join recent r on r.source = c.source);
end;
$function$;

create or replace function public.set_lead_source_active(target_source text, target_active boolean)
returns boolean
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['integration.manage']);
begin
  perform app_private.assert_admin_branch_write(org, null);
  -- Manual stays: a person must always be able to add a lead.
  if target_active is null or target_source is null or not (target_source = any (app_private.canonical_lead_sources()))
    or (target_source = 'Manual' and not target_active) then
    raise exception using errcode = '22023', message = 'INVALID_LEAD_SOURCE';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('lead_source:' || org || target_source, 0));
  update public.lead_sources set active = target_active where organization_id = org and canonical_source = target_source;
  if not found then
    insert into public.lead_sources (organization_id, name, canonical_source, active)
    values (org, target_source, target_source, target_active);
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'lead_source.active_changed', 'lead_source', target_source, jsonb_build_object('active', target_active));
  return target_active;
end;
$function$;

-- ------------------------------------------------------------------ custom fields on leads and bookings
do $$
declare
  body text := pg_get_functiondef('public.create_custom_field_definition(text,text,text,text,jsonb,boolean,uuid)'::regprocedure);
  mark text := '(''CUSTOMERS'', ''LEADS'', ''BOOKINGS'', ''FINANCE'', ''INSURANCE'', ''RTO'', ''EXCHANGE'', ''DELIVERY'')';
begin
  if strpos(body, mark) = 0 then
    raise exception 'custom field module patch missed';
  end if;
  execute replace(body, mark, '(''CUSTOMERS'', ''LEADS'', ''BOOKINGS'')');
end $$;

-- The dealership of a lead or booking the caller may read (or change), else an error.
create or replace function app_private.custom_field_record_org(target_type text, target_id uuid, for_update boolean)
returns uuid
language plpgsql stable security definer set search_path to ''
as $function$
declare
  r record;
begin
  if target_type = 'LEAD' then
    select l.organization_id, l.branch_id, l.team_id, l.assigned_user_id into r from public.leads l
    where l.id = target_id and l.deleted_at is null;
  elsif target_type = 'BOOKING' then
    select b.organization_id, b.branch_id, b.team_id, b.assigned_user_id into r from public.bookings b
    where b.id = target_id and b.deleted_at is null;
  else
    raise exception using errcode = '22023', message = 'INVALID_RECORD_TYPE';
  end if;
  if r.organization_id is null
    or not app_private.has_permission(r.organization_id, case target_type
      when 'LEAD' then case when for_update then 'lead.update' else 'lead.view' end
      else case when for_update then 'booking.manage' else 'booking.view' end end)
    or not app_private.can_access_record(r.organization_id, r.branch_id, r.team_id, r.assigned_user_id) then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  return r.organization_id;
end;
$function$;

create or replace function public.get_record_custom_fields(target_type text, target_id uuid)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $function$
declare
  org uuid := app_private.custom_field_record_org(target_type, target_id, false);
  may_edit boolean := app_private.has_permission(org, case target_type when 'LEAD' then 'lead.update' else 'booking.manage' end);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object('definition_id', d.id, 'label', d.label, 'field_type', d.field_type,
      'options', d.options, 'required', d.required, 'help_text', d.help_text,
      'editable', may_edit and app_private.custom_field_role_allowed(d.editable_role_keys), 'value', v.value)
      order by d.sort_order, d.label, d.id)
    from public.custom_field_definitions d
    left join public.custom_field_values v on v.organization_id = org and v.definition_id = d.id
      and v.resource_type = target_type and v.resource_id = target_id
    where d.organization_id = org and d.module = target_type || 'S' and d.active
      and app_private.custom_field_role_allowed(d.visible_role_keys)), '[]'::jsonb);
end;
$function$;

create or replace function public.save_record_custom_fields(target_type text, target_id uuid, target_values jsonb)
returns jsonb
language plpgsql security definer set search_path to ''
as $function$
declare
  org uuid := app_private.custom_field_record_org(target_type, target_id, true);
  item record;
  d public.custom_field_definitions%rowtype;
  before_value jsonb;
  changes jsonb := '{}'::jsonb;
  val jsonb;
begin
  if target_values is null or jsonb_typeof(target_values) <> 'object'
    or (select count(*) from jsonb_object_keys(target_values)) not between 1 and 50 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOM_FIELD_VALUES';
  end if;
  for item in select key, value from jsonb_each(target_values) loop
    select * into d from public.custom_field_definitions f
    where f.id::text = item.key and f.organization_id = org and f.module = target_type || 'S' and f.active
      and app_private.custom_field_role_allowed(f.visible_role_keys);
    if not found or not app_private.custom_field_role_allowed(d.editable_role_keys) then
      raise exception using errcode = '42501', message = 'CUSTOM_FIELD_NOT_EDITABLE';
    end if;
    val := item.value;
    if jsonb_typeof(val) = 'string' and btrim(val #>> '{}') = '' then val := 'null'::jsonb; end if;
    if jsonb_typeof(val) = 'array' and jsonb_array_length(val) = 0 then val := 'null'::jsonb; end if;
    if (val = 'null'::jsonb and d.required)
      or (val <> 'null'::jsonb and case d.field_type
        when 'NUMBER' then jsonb_typeof(val) <> 'number'
        when 'BOOLEAN' then jsonb_typeof(val) <> 'boolean'
        when 'DATE' then jsonb_typeof(val) <> 'string' or (val #>> '{}') !~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$'
        when 'SELECT' then jsonb_typeof(val) <> 'string' or not d.options @> jsonb_build_array(val)
        when 'MULTI_SELECT' then jsonb_typeof(val) <> 'array' or not d.options @> val
        else jsonb_typeof(val) <> 'string' or char_length(val #>> '{}') > 1000 end) then
      raise exception using errcode = '22023', message = 'INVALID_CUSTOM_FIELD_VALUES', detail = d.label;
    end if;
    select v.value into before_value from public.custom_field_values v
    where v.definition_id = d.id and v.resource_type = target_type and v.resource_id = target_id;
    if coalesce(before_value, 'null'::jsonb) is distinct from val then
      insert into public.custom_field_values (organization_id, definition_id, resource_type, resource_id, value)
      values (org, d.id, target_type, target_id, val)
      on conflict (definition_id, resource_type, resource_id) do update set value = excluded.value;
      changes := changes || jsonb_build_object(d.field_key, jsonb_build_object('from', before_value, 'to', val));
    end if;
  end loop;
  if changes <> '{}'::jsonb then
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
    values (org, auth.uid(), lower(target_type) || '.custom_fields_updated', lower(target_type), target_id::text, changes);
  end if;
  return public.get_record_custom_fields(target_type, target_id);
end;
$function$;

-- ------------------------------------------------------------------ setup checklist
create or replace function public.get_setup_checklist()
returns jsonb
language plpgsql stable security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['user.manage']);
  mine uuid[];
begin
  select array_agg(b.id) into mine from public.branches b
  where b.organization_id = org and b.active and b.deleted_at is null and app_private.can_access_branch(org, b.id);
  mine := coalesce(mine, '{}');
  return jsonb_build_array(
    jsonb_build_object('key', 'BRANCH', 'done', cardinality(mine) > 0, 'missing', '[]'::jsonb),
    jsonb_build_object('key', 'TEAM', 'missing', coalesce((select jsonb_agg(b.name order by b.name) from public.branches b
      where b.id = any (mine) and not exists (select 1 from public.teams t where t.branch_id = b.id and t.active)), '[]'::jsonb)),
    jsonb_build_object('key', 'PEOPLE', 'missing', coalesce((select jsonb_agg(t.name || ' (' || b.name || ')' order by b.name, t.name)
      from public.teams t join public.branches b on b.id = t.branch_id
      where t.branch_id = any (mine) and t.active and not (
        exists (select 1 from public.team_members m join public.profiles p on p.id = m.user_id and p.active and p.deleted_at is null
          where m.team_id = t.id and m.active and m.eligible_for_fresh_leads)
        and exists (select 1 from public.team_members m join public.profiles p on p.id = m.user_id and p.active and p.deleted_at is null
          where m.team_id = t.id and m.active and m.eligible_for_qualified_leads))), '[]'::jsonb)),
    jsonb_build_object('key', 'LEAD_SOURCE', 'missing', '[]'::jsonb, 'done', exists (select 1 from public.connected_accounts c
      where c.organization_id = org and c.deleted_at is null and c.status = 'CONNECTED'
        and c.provider_key in ('meta', 'website', 'google_ads', 'carwale', 'cardekho', 'justdial', 'indiamart', 'digitaladd', 'whatsapp_cloud')
        and (c.scope_mode = 'ALL_BRANCHES' or exists (select 1 from public.integration_branch_mappings m
          where m.connected_account_id = c.id and m.deleted_at is null and m.branch_id = any (mine))))),
    jsonb_build_object('key', 'ROUTING', 'missing', coalesce((select jsonb_agg(b.name order by b.name) from public.branches b
      where b.id = any (mine) and app_private.branch_intake_team(org, b.id) is null), '[]'::jsonb)),
    jsonb_build_object('key', 'HOURS', 'missing', coalesce((select jsonb_agg(b.name order by b.name) from public.branches b
      where b.id = any (mine) and b.working_hours = '{}'::jsonb), '[]'::jsonb)),
    jsonb_build_object('key', 'TARGETS', 'missing', coalesce((select jsonb_agg(b.name order by b.name) from public.branches b
      where b.id = any (mine) and not exists (select 1 from public.branch_model_targets g where g.branch_id = b.id
        and g.month = date_trunc('month', now() at time zone 'Asia/Kolkata')::date and g.target_units > 0)), '[]'::jsonb)));
end;
$function$;

do $$
declare
  fn regprocedure;
begin
  foreach fn in array array['app_private.default_crm_list(text)', 'app_private.canonical_lead_sources()',
    'app_private.custom_field_record_org(text,uuid,boolean)']::regprocedure[] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
  end loop;
  foreach fn in array array['public.get_crm_lists()', 'public.save_crm_list(text,text[],bigint)', 'public.get_lead_source_settings()',
    'public.set_lead_source_active(text,boolean)', 'public.get_record_custom_fields(text,uuid)',
    'public.save_record_custom_fields(text,uuid,jsonb)', 'public.get_setup_checklist()']::regprocedure[] loop
    execute format('revoke all on function %s from public, anon', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;
