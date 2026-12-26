-- The "Call / log" picker checked access on every lead of the dealership before showing 25, and
-- timed out for people with thousands of leads. It now works out the caller's scope once.
-- Same people as before: leads in scope, then customers without such a lead that the caller may
-- still open (any customer for an organization-wide role, earlier own leads for own-record roles).
create or replace function public.get_call_party_options(
  target_search text default ''::text, target_limit integer default 25)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  actor uuid := auth.uid();
  org uuid;
  term text := lower(btrim(coalesce(target_search, '')));
  digits text;
  search_uuid uuid;
  sees_leads boolean;
  sees_customers boolean;
  lead_scope record;
  customer_scope record;
  matching uuid[] := array[]::uuid[];
  result jsonb;
begin
  if actor is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if target_limit is null or target_limit not between 1 and 50 then
    raise exception using errcode = '22023', message = 'INVALID_OPTION_LIMIT';
  end if;
  if char_length(term) > 160 then
    raise exception using errcode = '22023', message = 'SEARCH_TOO_LONG';
  end if;
  digits := coalesce(app_private.phone_search_digits(term), '');
  if term ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    search_uuid := term::uuid;
  end if;

  select p.organization_id into org from public.profiles p
  where p.id = actor and p.organization_id is not null and p.active and p.deleted_at is null;
  if org is null or not app_private.has_permission(org, 'call.create') then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;

  sees_leads := app_private.has_permission(org, 'lead.view');
  sees_customers := app_private.has_permission(org, 'customer.view');
  select * into lead_scope from app_private.resolve_permission_record_scope(org, array['lead.view']);
  select * into customer_scope from app_private.resolve_customer_access_scope(org);

  if term <> '' and sees_customers then
    select coalesce(array_agg(c.id), array[]::uuid[]) into matching
    from public.customers c
    where c.organization_id = org and c.deleted_at is null
      and (c.id = search_uuid
        or c.normalized_name like '%' || term || '%'
        or (digits <> '' and c.normalized_phone like '%' || digits || '%'));
  end if;

  with eligible as not materialized (
    select l.id, l.updated_at, l.branch_id, l.team_id, l.assigned_user_id
    from public.leads l
    where sees_leads and l.organization_id = org and l.deleted_at is null
      and (l.branch_id is null or exists (
        select 1 from public.branches b
        where b.id = l.branch_id and b.active and b.deleted_at is null))
      and (term = ''
        or l.id = search_uuid
        or l.customer_id = search_uuid
        or l.customer_id = any(matching)
        or ((l.customer_id is null or not sees_customers)
          and (lower(l.customer_name) like '%' || term || '%'
            or (digits <> '' and l.normalized_phone like '%' || digits || '%'))))
  ), picked as (
    (select e.id, e.updated_at from eligible e where lead_scope.organization_wide
      order by e.updated_at desc, e.id desc limit target_limit)
    union
    (select e.id, e.updated_at from eligible e where e.branch_id = any(lead_scope.branch_scope_ids)
      order by e.updated_at desc, e.id desc limit target_limit)
    union
    (select e.id, e.updated_at from eligible e where e.team_id = any(lead_scope.team_scope_ids)
      order by e.updated_at desc, e.id desc limit target_limit)
    union
    (select e.id, e.updated_at from eligible e
      where lead_scope.own_records and e.assigned_user_id = actor
        and (e.branch_id is null or e.branch_id = any(lead_scope.own_record_branch_ids))
      order by e.updated_at desc, e.id desc limit target_limit)
  ), earlier as materialized (
    -- Customers of leads the caller worked before, such as one handed to Sales.
    select distinct l.customer_id
    from (
      select h.lead_id from public.lead_assignment_history h
      where customer_scope.own_records and h.organization_id = org
        and (h.previous_owner_id = actor or h.new_owner_id = actor)
      union
      select a.lead_id from public.lead_assignments a
      where customer_scope.own_records and a.organization_id = org and a.assigned_user_id = actor
    ) worked
    join public.leads l on l.id = worked.lead_id
      and l.organization_id = org and l.deleted_at is null and l.customer_id is not null
  ), customer_only as (
    select c.id, c.full_name, c.primary_phone, c.updated_at
    from public.customers c
    where sees_customers and customer_scope.organization_access
      and c.organization_id = org and c.deleted_at is null
      and (term = '' or c.id = any(matching))
      and (customer_scope.customer_ids_all or c.id in (select e.customer_id from earlier e))
      and not exists (
        select 1 from public.leads l
        where sees_leads and l.organization_id = org and l.customer_id = c.id
          and l.deleted_at is null
          and (lead_scope.organization_wide
            or l.branch_id = any(lead_scope.branch_scope_ids)
            or l.team_id = any(lead_scope.team_scope_ids)
            or (lead_scope.own_records and l.assigned_user_id = actor)))
    order by c.updated_at desc, c.id
    limit target_limit
  ), option_rows as (
    select l.id as lead_id, l.customer_id, l.branch_id, l.team_id,
      coalesce(c.full_name, l.customer_name) as customer_name,
      coalesce(c.primary_phone, l.phone) as phone,
      l.lifecycle_status::text as context_label, l.updated_at as last_activity_at
    from picked
    join public.leads l on l.id = picked.id
    left join public.customers c on c.id = l.customer_id and c.organization_id = org
      and c.deleted_at is null and sees_customers
    union all
    select null, c.id, null, null, c.full_name, c.primary_phone, 'Customer only', c.updated_at
    from customer_only c
    order by last_activity_at desc, lead_id, customer_id
    limit target_limit
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'key', case when o.lead_id is not null then 'LEAD:' || o.lead_id
        else 'CUSTOMER:' || o.customer_id end,
      'lead_id', o.lead_id, 'customer_id', o.customer_id,
      'branch_id', o.branch_id, 'team_id', o.team_id,
      'customer_name', o.customer_name, 'phone', o.phone, 'context_label', o.context_label
    ) order by o.last_activity_at desc, coalesce(o.lead_id, o.customer_id)), '[]'::jsonb)
  into result from option_rows o;
  return result;
end;
$$;
