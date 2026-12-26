-- Merging two customer records that are the same person. Always a person's decision (AGENTS.md §0.11):
-- the CRM only lists possible pairs. Everything moves to the record that is kept; the other one is
-- soft deleted and points to it. The ids that moved are stored, so a merge can be undone for 30 days.

alter table public.customers add column merged_into_id uuid references public.customers(id);

create table public.customer_merges (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  kept_customer_id uuid not null references public.customers(id),
  removed_customer_id uuid not null references public.customers(id),
  reason text not null,
  moved jsonb not null,
  kept_before jsonb not null,
  merged_by uuid not null references public.profiles(id),
  merged_at timestamptz not null default now(),
  undone_by uuid references public.profiles(id),
  undone_at timestamptz,
  check (kept_customer_id <> removed_customer_id)
);
create index customer_merges_list_idx on public.customer_merges (organization_id, merged_at desc, id desc);
create index customer_merges_kept_idx on public.customer_merges (kept_customer_id) where undone_at is null;
alter table public.customer_merges enable row level security;
revoke all on public.customer_merges from public, anon, authenticated;

create table public.customer_not_duplicates (
  organization_id uuid not null references public.organizations(id),
  first_customer_id uuid not null references public.customers(id),
  second_customer_id uuid not null references public.customers(id),
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  primary key (organization_id, first_customer_id, second_customer_id),
  check (first_customer_id < second_customer_id)
);
alter table public.customer_not_duplicates enable row level security;
revoke all on public.customer_not_duplicates from public, anon, authenticated;

create function app_private.customer_merge_org() returns uuid
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.current_tenant_organization();
begin
  if not app_private.approval_rule_admin_allowed(org, false) or not app_private.has_permission(org, 'customer.update') then
    raise exception using errcode = '42501', message = 'CUSTOMER_MERGE_ADMIN_REQUIRED';
  end if;
  return org;
end $$;

-- Every table that belongs to a customer through a foreign key, so a new one is never forgotten.
-- The AI summary cache stays with its own record, and these three tables point here on purpose.
create function app_private.customer_child_tables() returns table (table_name text, has_lead boolean, has_booking boolean)
language sql stable security definer set search_path to '' as $$
  select distinct c.relname::text,
    exists (select 1 from pg_catalog.pg_attribute a where a.attrelid = c.oid and a.attname = 'lead_id' and not a.attisdropped),
    exists (select 1 from pg_catalog.pg_attribute a where a.attrelid = c.oid and a.attname = 'booking_id' and not a.attisdropped)
  from pg_catalog.pg_constraint k join pg_catalog.pg_class c on c.oid = k.conrelid
  join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum = any (k.conkey) and a.attname = 'customer_id'
  where k.contype = 'f' and k.confrelid = 'public.customers'::regclass and c.relname <> 'customer_ai_summaries'
  order by 1;
$$;

create function app_private.customer_merge_card(target_customer_id uuid) returns jsonb
language sql stable security definer set search_path to '' as $$
  select jsonb_build_object('id', c.id, 'full_name', c.full_name, 'primary_phone', c.primary_phone,
    'primary_email', c.primary_email, 'whatsapp_phone', c.whatsapp_phone, 'created_at', c.created_at,
    'leads', (select count(*) from public.leads l where l.customer_id = c.id and l.deleted_at is null),
    'bookings', (select count(*) from public.bookings b where b.customer_id = c.id and b.deleted_at is null),
    'vehicles', (select count(*) from public.customer_vehicles v where v.customer_id = c.id),
    'last_lead_at', (select max(l.created_at) from public.leads l where l.customer_id = c.id and l.deleted_at is null),
    'branches', coalesce((select jsonb_agg(distinct b.name) from public.leads l join public.branches b on b.id = l.branch_id
      where l.customer_id = c.id and l.deleted_at is null), '[]'::jsonb))
  from public.customers c where c.id = target_customer_id;
$$;

create function public.get_duplicate_customers(target_search text, page_number integer, page_size integer) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare
  org uuid := app_private.customer_merge_org();
  term text := lower(btrim(coalesce(target_search, '')));
begin
  if page_number < 1 or page_size not in (25, 50, 100) then raise exception using errcode = '22023', message = 'INVALID_PAGE'; end if;
  return (with people as materialized (
      select c.id, c.full_name, c.primary_phone, c.created_at, nullif(c.normalized_phone, '') phone, nullif(c.normalized_email, '') email
      from public.customers c where c.organization_id = org and c.deleted_at is null),
    pairs as (
      select a.id first_id, b.id second_id, 'PHONE' reason from people a join people b on b.phone = a.phone and a.id < b.id
      union all
      select a.id, b.id, 'EMAIL' from people a join people b on b.email = a.email and a.id < b.id),
    found as materialized (
      select p.first_id, p.second_id, array_agg(p.reason order by p.reason desc) reasons, greatest(a.created_at, b.created_at) newest
      from pairs p join people a on a.id = p.first_id join people b on b.id = p.second_id
      where not exists (select 1 from public.customer_not_duplicates n where n.organization_id = org
          and n.first_customer_id = p.first_id and n.second_customer_id = p.second_id)
        and (term = '' or position(term in lower(a.full_name || ' ' || coalesce(a.primary_phone, '') || ' ' || coalesce(a.email, '')
          || ' ' || b.full_name || ' ' || coalesce(b.primary_phone, '') || ' ' || coalesce(b.email, ''))) > 0)
      group by 1, 2, a.created_at, b.created_at)
    select jsonb_build_object('total', (select count(*) from found), 'records', coalesce((select jsonb_agg(jsonb_build_object(
        'reasons', to_jsonb(f.reasons), 'first', app_private.customer_merge_card(f.first_id),
        'second', app_private.customer_merge_card(f.second_id)) order by f.newest desc, f.first_id, f.second_id)
      from (select * from found order by newest desc, first_id, second_id limit page_size offset (page_number - 1) * page_size) f), '[]'::jsonb)));
end $$;

create function public.set_customers_not_duplicate(target_first_id uuid, target_second_id uuid) returns void
language plpgsql security definer set search_path to '' as $$
declare org uuid := app_private.customer_merge_org();
begin
  if (select count(*) from public.customers where organization_id = org and id in (target_first_id, target_second_id)) <> 2 then
    raise exception using errcode = 'P0002', message = 'CUSTOMER_NOT_FOUND';
  end if;
  insert into public.customer_not_duplicates (organization_id, first_customer_id, second_customer_id, created_by)
  values (org, least(target_first_id, target_second_id), greatest(target_first_id, target_second_id), auth.uid())
  on conflict do nothing;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'customer.not_duplicate', 'customer', target_first_id::text, jsonb_build_object('other_customer_id', target_second_id));
end $$;

create function public.merge_customers(target_keep_id uuid, target_remove_id uuid, target_reason text) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  org uuid := app_private.customer_merge_org();
  why text := nullif(btrim(coalesce(target_reason, '')), '');
  keep public.customers%rowtype;
  gone public.customers%rowtype;
  child record;
  ids jsonb;
  moved jsonb := '{}'::jsonb;
  extra_contacts jsonb := '[]'::jsonb;
  main_contacts jsonb;
  merge_id uuid;
begin
  if target_keep_id is null or target_remove_id is null or target_keep_id = target_remove_id
    or why is null or char_length(why) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_MERGE';
  end if;
  perform 1 from public.customers where organization_id = org and id in (target_keep_id, target_remove_id) order by id for update;
  select * into keep from public.customers where id = target_keep_id and organization_id = org and deleted_at is null;
  select * into gone from public.customers where id = target_remove_id and organization_id = org and deleted_at is null;
  if keep.id is null or gone.id is null then raise exception using errcode = 'P0002', message = 'CUSTOMER_NOT_FOUND'; end if;

  -- One change across every table at once. The row-by-row guards (a follow-up may not change its
  -- customer, a visit must match its lead) and the "new record" side effects would refuse or
  -- misread it, so they are paused for these statements only; the foreign keys stay satisfied
  -- because the target exists and a case moves together with its vehicle.
  perform set_config('session_replication_role', 'replica', true);
  for child in select * from app_private.customer_child_tables() loop
    execute format('with changed as (update public.%1$I t set customer_id = $1 where t.customer_id = $2 and t.organization_id = $3 %2$s returning t.id)
      select coalesce(jsonb_agg(id), ''[]''::jsonb) from changed', child.table_name, case child.table_name
        when 'customer_marketing_opt_outs' then 'and (t.revoked_at is not null or not exists (select 1 from public.customer_marketing_opt_outs o
          where o.organization_id = $3 and o.customer_id = $1 and o.channel = t.channel and o.revoked_at is null))'
        when 'bulk_campaign_recipients' then 'and not exists (select 1 from public.bulk_campaign_recipients o
          where o.campaign_id = t.campaign_id and o.customer_id = $1)'
        else '' end) into ids using keep.id, gone.id, org;
    if ids <> '[]'::jsonb then moved := moved || jsonb_build_object(child.table_name, ids); end if;
  end loop;
  with changed as (update public.custom_field_values v set resource_id = keep.id
    where v.organization_id = org and v.resource_type = 'CUSTOMER' and v.resource_id = gone.id
      and not exists (select 1 from public.custom_field_values k where k.definition_id = v.definition_id
        and k.resource_type = 'CUSTOMER' and k.resource_id = keep.id) returning v.id)
  select coalesce(jsonb_agg(id), '[]'::jsonb) into ids from changed;
  if ids <> '[]'::jsonb then moved := moved || jsonb_build_object('custom_field_values', ids); end if;
  with changed as (update public.notes n set resource_id = keep.id
    where n.organization_id = org and n.resource_type = 'customer' and n.resource_id = gone.id returning n.id)
  select coalesce(jsonb_agg(id), '[]'::jsonb) into ids from changed;
  if ids <> '[]'::jsonb then moved := moved || jsonb_build_object('notes', ids); end if;
  with changed as (update public.object_files f set resource_id = keep.id
    where f.organization_id = org and f.resource_type = 'customer' and f.resource_id = gone.id returning f.id)
  select coalesce(jsonb_agg(id), '[]'::jsonb) into ids from changed;
  if ids <> '[]'::jsonb then moved := moved || jsonb_build_object('object_files', ids); end if;
  -- The kept record's own main contact and address stay the main ones.
  with changed as (update public.customer_contacts set is_primary = false
    where is_primary and moved -> 'customer_contacts' ? id::text returning id)
  select coalesce(jsonb_agg(id), '[]'::jsonb) into main_contacts from changed;
  perform set_config('session_replication_role', 'origin', true);

  -- A different number or email of the removed record is kept as another contact.
  with added as (insert into public.customer_contacts (organization_id, customer_id, type, value, normalized_value, is_primary)
    select org, keep.id, x.type, x.value, x.normalized, false
    from (values ('PHONE', gone.primary_phone, gone.normalized_phone), ('EMAIL', gone.primary_email, gone.normalized_email)) x(type, value, normalized)
    where nullif(x.normalized, '') is not null
      and x.normalized is distinct from (case x.type when 'PHONE' then coalesce(keep.normalized_phone, x.normalized) else coalesce(keep.normalized_email, x.normalized) end)
      and not exists (select 1 from public.customer_contacts c where c.customer_id = keep.id and c.normalized_value = x.normalized)
    returning id)
  select coalesce(jsonb_agg(id), '[]'::jsonb) into extra_contacts from added;

  insert into public.customer_merges (organization_id, kept_customer_id, removed_customer_id, reason, moved, kept_before, merged_by)
  values (org, keep.id, gone.id, why, moved, jsonb_build_object('extra_contacts', extra_contacts,
    'main_contacts', main_contacts,
    'filled', jsonb_strip_nulls(jsonb_build_object(
      'primary_phone', case when keep.primary_phone is null then gone.primary_phone end,
      'primary_email', case when keep.primary_email is null then gone.primary_email end,
      'whatsapp_phone', case when keep.whatsapp_phone is null then gone.whatsapp_phone end)),
    'additional_fields', keep.additional_fields), auth.uid()) returning id into merge_id;

  update public.customers set deleted_at = now(), deleted_by = auth.uid(), deletion_reason = left('Merged: ' || why, 500),
    merged_into_id = keep.id, updated_at = now() where id = gone.id;
  update public.customers set
    primary_phone = coalesce(primary_phone, gone.primary_phone), normalized_phone = coalesce(normalized_phone, gone.normalized_phone),
    primary_email = coalesce(primary_email, gone.primary_email),
    whatsapp_phone = coalesce(whatsapp_phone, gone.whatsapp_phone),
    normalized_whatsapp_phone = coalesce(normalized_whatsapp_phone, gone.normalized_whatsapp_phone),
    additional_fields = additional_fields || coalesce((select jsonb_agg(g.item order by g.n)
      from jsonb_array_elements(gone.additional_fields) with ordinality g(item, n)
      where not exists (select 1 from jsonb_array_elements(keep.additional_fields) k
        where lower(k ->> 'label') = lower(g.item ->> 'label'))), '[]'::jsonb), updated_at = now()
  where id = keep.id;
  insert into public.activities (organization_id, customer_id, activity_type, actor_id, metadata)
  values (org, keep.id, 'CUSTOMER_MERGED', auth.uid(), jsonb_build_object('merge_id', merge_id, 'removed_name', gone.full_name, 'reason', why));
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'customer.merged', 'customer', keep.id::text, jsonb_build_object('merge_id', merge_id,
    'removed_customer_id', gone.id, 'reason', why,
    'moved', (select coalesce(jsonb_object_agg(key, jsonb_array_length(value)), '{}'::jsonb) from jsonb_each(moved))));
  return jsonb_build_object('merge_id', merge_id, 'customer_id', keep.id,
    'moved', (select coalesce(jsonb_object_agg(key, jsonb_array_length(value)), '{}'::jsonb) from jsonb_each(moved)));
end $$;

create function public.get_customer_merges(page_number integer, page_size integer) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.customer_merge_org();
begin
  if page_number < 1 or page_size not in (25, 50, 100) then raise exception using errcode = '22023', message = 'INVALID_PAGE'; end if;
  return jsonb_build_object('total', (select count(*) from public.customer_merges where organization_id = org),
    'records', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'kept_id', m.kept_customer_id,
        'kept_name', (select full_name from public.customers where id = m.kept_customer_id),
        'removed_name', (select full_name from public.customers where id = m.removed_customer_id),
        'removed_phone', (select primary_phone from public.customers where id = m.removed_customer_id),
        'reason', m.reason, 'merged_at', m.merged_at, 'merged_by', (select full_name from public.profiles where id = m.merged_by),
        'undone_at', m.undone_at, 'undone_by', (select full_name from public.profiles where id = m.undone_by),
        'can_undo', m.undone_at is null and m.merged_at > now() - interval '30 days') order by m.merged_at desc, m.id desc)
      from (select * from public.customer_merges where organization_id = org order by merged_at desc, id desc
        limit page_size offset (page_number - 1) * page_size) m), '[]'::jsonb));
end $$;

create function public.undo_customer_merge(target_merge_id uuid) returns void
language plpgsql security definer set search_path to '' as $$
declare
  org uuid := app_private.customer_merge_org();
  m public.customer_merges%rowtype;
  child record;
  used boolean;
begin
  select * into m from public.customer_merges where id = target_merge_id and organization_id = org for update;
  if m.id is null then raise exception using errcode = 'P0002', message = 'MERGE_NOT_FOUND'; end if;
  if m.undone_at is not null or m.merged_at < now() - interval '30 days' then
    raise exception using errcode = '23514', message = 'MERGE_CANNOT_BE_UNDONE';
  end if;
  perform 1 from public.customers where id in (m.kept_customer_id, m.removed_customer_id) order by id for update;
  if exists (select 1 from public.customers where id = m.kept_customer_id and deleted_at is not null)
    or exists (select 1 from public.customer_merges later where later.undone_at is null and later.merged_at > m.merged_at
      and later.kept_customer_id = m.kept_customer_id) then
    raise exception using errcode = '23514', message = 'MERGE_LATER_MERGE_FIRST';
  end if;

  perform set_config('session_replication_role', 'replica', true);
  for child in select * from app_private.customer_child_tables() loop
    execute format('update public.%I set customer_id = $1 where customer_id = $2 and organization_id = $3 and $4 ? id::text', child.table_name)
      using m.removed_customer_id, m.kept_customer_id, org, coalesce(m.moved -> child.table_name, '[]'::jsonb);
    -- Work added since on a lead or booking that goes back, goes back with it.
    if child.has_lead then
      execute format('update public.%I set customer_id = $1 where customer_id = $2 and organization_id = $3 and $4 ? lead_id::text', child.table_name)
        using m.removed_customer_id, m.kept_customer_id, org, coalesce(m.moved -> 'leads', '[]'::jsonb);
    end if;
    if child.has_booking then
      execute format('update public.%I set customer_id = $1 where customer_id = $2 and organization_id = $3 and $4 ? booking_id::text', child.table_name)
        using m.removed_customer_id, m.kept_customer_id, org, coalesce(m.moved -> 'bookings', '[]'::jsonb);
    end if;
  end loop;
  update public.custom_field_values set resource_id = m.removed_customer_id where resource_type = 'CUSTOMER'
    and resource_id = m.kept_customer_id and coalesce(m.moved -> 'custom_field_values', '[]'::jsonb) ? id::text;
  update public.notes set resource_id = m.removed_customer_id where resource_type = 'customer'
    and resource_id = m.kept_customer_id and coalesce(m.moved -> 'notes', '[]'::jsonb) ? id::text;
  update public.object_files set resource_id = m.removed_customer_id where resource_type = 'customer'
    and resource_id = m.kept_customer_id and coalesce(m.moved -> 'object_files', '[]'::jsonb) ? id::text;
  perform set_config('session_replication_role', 'origin', true);

  -- A car of one record used since in a case of the other cannot be split again.
  select exists (
    select 1 from public.customer_care_cases c join public.customer_vehicles v on v.id = c.vehicle_id
      where v.customer_id in (m.kept_customer_id, m.removed_customer_id) and v.customer_id <> c.customer_id
    union all select 1 from public.exchange_cases c join public.customer_vehicles v on v.id = c.vehicle_id
      where v.customer_id in (m.kept_customer_id, m.removed_customer_id) and v.customer_id <> c.customer_id
    union all select 1 from public.insurance_cases c join public.customer_vehicles v on v.id = c.vehicle_id
      where v.customer_id in (m.kept_customer_id, m.removed_customer_id) and v.customer_id <> c.customer_id
    union all select 1 from public.delivery_cases c join public.customer_vehicles v on v.id = c.vehicle_id
      where v.customer_id in (m.kept_customer_id, m.removed_customer_id) and v.customer_id <> c.customer_id
    union all select 1 from public.rto_cases c join public.customer_vehicles v on v.id = c.vehicle_id
      where v.customer_id in (m.kept_customer_id, m.removed_customer_id) and v.customer_id <> c.customer_id) into used;
  if used then raise exception using errcode = '23514', message = 'MERGE_CAR_USED_SINCE'; end if;

  update public.customer_contacts set is_primary = true where m.kept_before -> 'main_contacts' ? id::text;
  delete from public.customer_contacts where customer_id = m.kept_customer_id and m.kept_before -> 'extra_contacts' ? id::text;
  update public.customers set deleted_at = null, deleted_by = null, deletion_reason = null, merged_into_id = null, updated_at = now()
  where id = m.removed_customer_id;
  -- Only what the merge filled in is emptied again, and only if nobody changed it since.
  update public.customers c set
    normalized_phone = case when c.primary_phone = m.kept_before #>> '{filled,primary_phone}' then null else c.normalized_phone end,
    primary_phone = case when c.primary_phone = m.kept_before #>> '{filled,primary_phone}' then null else c.primary_phone end,
    primary_email = case when c.primary_email = m.kept_before #>> '{filled,primary_email}' then null else c.primary_email end,
    normalized_whatsapp_phone = case when c.whatsapp_phone = m.kept_before #>> '{filled,whatsapp_phone}' then null else c.normalized_whatsapp_phone end,
    whatsapp_phone = case when c.whatsapp_phone = m.kept_before #>> '{filled,whatsapp_phone}' then null else c.whatsapp_phone end,
    additional_fields = coalesce((select jsonb_agg(f.item order by f.n)
      from jsonb_array_elements(c.additional_fields) with ordinality f(item, n)
      where (m.kept_before -> 'additional_fields') @> jsonb_build_array(f.item)
        or not (select r.additional_fields from public.customers r where r.id = m.removed_customer_id) @> jsonb_build_array(f.item)), '[]'::jsonb),
    updated_at = now() where c.id = m.kept_customer_id;
  update public.customer_merges set undone_at = now(), undone_by = auth.uid() where id = m.id;
  insert into public.activities (organization_id, customer_id, activity_type, actor_id, metadata)
  values (org, m.kept_customer_id, 'CUSTOMER_MERGE_UNDONE', auth.uid(), jsonb_build_object('merge_id', m.id));
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'customer.merge_undone', 'customer', m.kept_customer_id::text,
    jsonb_build_object('merge_id', m.id, 'removed_customer_id', m.removed_customer_id));
end $$;

-- An old link to a merged record opens the record that was kept.
create function public.get_merged_customer(target_customer_id uuid) returns uuid
language sql stable security definer set search_path to '' as $$
  with recursive chain as (
    select c.id, c.merged_into_id, c.deleted_at, 0 depth from public.customers c
    where c.id = target_customer_id and c.organization_id = app_private.current_tenant_organization()
    union all
    select c.id, c.merged_into_id, c.deleted_at, chain.depth + 1 from chain join public.customers c on c.id = chain.merged_into_id
    where chain.depth < 10)
  select id from chain where depth > 0 and deleted_at is null
    and app_private.can_access_customer(app_private.current_tenant_organization(), id) limit 1;
$$;

do $$
declare fn regprocedure;
begin
  for fn in select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace where (n.nspname = 'app_private'
      and p.proname in ('customer_merge_org', 'customer_child_tables', 'customer_merge_card'))
    or (n.nspname = 'public' and p.proname in ('get_duplicate_customers', 'set_customers_not_duplicate', 'merge_customers',
      'get_customer_merges', 'undo_customer_merge', 'get_merged_customer')) loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    if fn::text !~ '^app_private' then execute format('grant execute on function %s to authenticated', fn); end if;
  end loop;
end $$;
