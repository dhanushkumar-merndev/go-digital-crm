-- Inventory Activity Log (Inventory Manager): every stock-desk action from the audit trail, newest
-- first, filtered by person, area, date and text. Limited to the manager's branches (rows without
-- a branch are shown when the actor works in inventory). Keyset paging would suit very large
-- logs; a 25/50/100 page with an exact count is enough at dealership volume.

create or replace function public.get_inventory_activity_log(
  target_area text default 'ALL',
  target_actor_id uuid default null,
  target_search text default null,
  target_from date default null,
  target_to date default null,
  page_number integer default 1,
  page_size integer default 50
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
  area text := upper(coalesce(target_area, 'ALL'));
  search_text text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if not app_private.is_inventory_lead(organization) then
    raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
  end if;
  if area not in ('ALL', 'REQUESTS', 'CARS', 'ORDERS', 'TRANSFERS', 'FLEET', 'ACCESSORIES') then
    raise exception using errcode = '22023', message = 'INVALID_ACTIVITY_AREA';
  end if;
  if page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGINATION';
  end if;
  with accessible as materialized (
    select branch_row.id from public.branches branch_row
    where branch_row.organization_id = organization and branch_row.deleted_at is null
      and app_private.can_access_branch(organization, branch_row.id)
  ), base as materialized (
    select audit_row.id, audit_row.created_at, audit_row.action, audit_row.resource_type, audit_row.resource_id,
      audit_row.metadata, audit_row.actor_id, actor.full_name as actor_name, branch_row.name as branch_name,
      case
        when audit_row.action like 'inventory_request.%' then 'REQUESTS'
        when audit_row.action like 'stock_order.%' then 'ORDERS'
        when audit_row.action like 'stock_transfer.%' then 'TRANSFERS'
        when audit_row.action like 'inventory.fleet%' then 'FLEET'
        when audit_row.action like 'accessory.%' then 'ACCESSORIES'
        else 'CARS' end as area
    from public.audit_logs audit_row
    left join public.profiles actor on actor.id = audit_row.actor_id
    left join public.branches branch_row on branch_row.id = audit_row.branch_id
    where audit_row.organization_id = organization
      and (audit_row.action like 'inventory.%' or audit_row.action like 'inventory_request.%'
           or audit_row.action like 'stock_order.%' or audit_row.action like 'stock_transfer.%'
           or audit_row.action like 'accessory.%')
      and (audit_row.branch_id is null or audit_row.branch_id in (select id from accessible))
  ), filtered as materialized (
    select * from base
    where (area = 'ALL' or base.area = area)
      and (target_actor_id is null or actor_id = target_actor_id)
      and (target_from is null or (created_at at time zone 'Asia/Kolkata')::date >= target_from)
      and (target_to is null or (created_at at time zone 'Asia/Kolkata')::date <= target_to)
      and (search_text is null or action ilike '%' || search_text || '%'
           or metadata::text ilike '%' || search_text || '%'
           or coalesce(actor_name, '') ilike '%' || search_text || '%')
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'counts', (select jsonb_object_agg(area_key, area_count) from (
      select area as area_key, count(*) as area_count from base group by area
      union all select 'ALL', count(*) from base) area_counts),
    'actors', coalesce((select jsonb_agg(jsonb_build_object('id', actor_id, 'name', actor_name) order by actor_name)
      from (select distinct actor_id, actor_name from base where actor_id is not null) people), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('id', page_row.id, 'created_at', page_row.created_at,
        'action', page_row.action, 'area', page_row.area, 'actor_name', page_row.actor_name,
        'branch_name', page_row.branch_name, 'resource_type', page_row.resource_type,
        'resource_id', page_row.resource_id, 'metadata', page_row.metadata)
        order by page_row.created_at desc, page_row.id)
      from (select * from filtered order by created_at desc, id
            limit page_size offset (page_number - 1) * page_size) page_row), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_inventory_activity_log(text, uuid, text, date, date, integer, integer) from public, anon;
grant execute on function public.get_inventory_activity_log(text, uuid, text, date, date, integer, integer) to authenticated;
