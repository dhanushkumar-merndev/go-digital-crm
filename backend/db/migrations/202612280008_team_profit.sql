-- Car profit per sales person (owner decision 2026-12-28): the GM sees it, and decides whether
-- Team and Sales Managers do. On until the GM switches it off. Only cars whose purchase cost is
-- recorded count, and the cost itself is never sent.
create table public.sales_profit_settings (
  organization_id uuid primary key references public.organizations (id),
  managers_see_profit boolean not null default true,
  version bigint not null default 1,
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);
alter table public.sales_profit_settings enable row level security;
revoke all on public.sales_profit_settings from anon, authenticated;
grant all on public.sales_profit_settings to service_role;

select app_private.patch_function('public.get_team_sales_value(date,date,uuid)',
  '  scoped_teams uuid[];', '  scoped_teams uuid[];
  managers_see boolean;
  setting_version bigint;
  sees_profit boolean;',
  'not in (''team-manager'', ''showroom-manager'')', 'not in (''team-manager'', ''showroom-manager'', ''gm-sales'')',
  'when role_name = ''showroom-manager'' then', 'when role_name in (''showroom-manager'', ''gm-sales'') then',
  '  return (
    with members', '  select s.managers_see_profit, s.version into managers_see, setting_version from public.sales_profit_settings s where s.organization_id = org;
  managers_see := coalesce(managers_see, true);
  sees_profit := role_name = ''gm-sales'' or managers_see;

  return (
    with members',
  'coalesce(b.total_value, 0) as total, lines.*', 'coalesce(b.total_value, 0) as total,
        lines.charges, lines.addons, lines.discount, case when sees_profit and lines.car > 0 then lines.car - stock.cost end as car_profit',
  'as discount
        from public.quotation_items', 'as discount,
          -- The car alone: its price less the discount on it. Free add-ons are not the car''s discount.
          coalesce(sum(i.quantity * i.unit_price) filter (where i.item_type = ''VEHICLE''), 0)
            + coalesce(sum(i.adjustment) filter (where i.item_type in (''VEHICLE'', ''DISCOUNT'')), 0) as car
        from public.quotation_items',
  ') lines on true', ') lines on true
      left join lateral (
        select u.purchase_cost as cost from public.stock_allocations a join public.stock_units u on u.id = a.stock_unit_id
        where a.booking_id = b.id and a.organization_id = org and a.status <> ''RELEASED'' order by a.allocated_at desc limit 1
      ) stock on true',
  'sum(discount) as discount
      from booked', 'sum(discount) as discount,
        sum(car_profit) as profit, count(car_profit) as profit_cars
      from booked',
  '''people'', coalesce(', '''sees_profit'', sees_profit, ''profit'', sum(profit), ''profit_cars'', coalesce(sum(profit_cars), 0),
      ''setting'', case when role_name = ''gm-sales'' then jsonb_build_object(''managers_see_profit'', managers_see,
        ''version'', coalesce(setting_version, 0), ''can_change'', app_private.has_organization_wide_scope(org)) end,
      ''people'', coalesce(');

create or replace function public.save_sales_profit_setting(target_managers_see boolean, target_expected_version bigint)
returns void language plpgsql security definer set search_path to '' as $$
declare
  access_context jsonb := public.get_access_context();
  org uuid := (access_context->>'organization_id')::uuid;
  old public.sales_profit_settings;
begin
  -- One setting for the whole dealership, so a GM of some branches only reads it.
  if auth.uid() is null or org is null or access_context->>'destination' is distinct from 'CRM'
    or access_context->>'role_key' is distinct from 'gm-sales' or not app_private.has_organization_wide_scope(org) then
    raise exception using errcode = '42501', message = 'GM_ONLY';
  end if;
  if target_managers_see is null then raise exception using errcode = '22023', message = 'INVALID_SETTING'; end if;
  perform pg_advisory_xact_lock(hashtextextended('sales_profit:' || org, 0));
  select * into old from public.sales_profit_settings s where s.organization_id = org;
  if coalesce(old.version, 0) is distinct from target_expected_version then
    raise exception using errcode = 'PT409', message = 'SETTING_VERSION_CONFLICT';
  end if;
  insert into public.sales_profit_settings as s (organization_id, managers_see_profit, updated_by) values (org, target_managers_see, auth.uid())
  on conflict (organization_id) do update set managers_see_profit = excluded.managers_see_profit, version = s.version + 1, updated_by = auth.uid(), updated_at = now();
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'sales.profit_visibility_changed', 'organization', org::text,
    jsonb_build_object('before', coalesce(old.managers_see_profit, true), 'after', target_managers_see));
end $$;
revoke all on function public.save_sales_profit_setting(boolean, bigint) from public, anon;
grant execute on function public.save_sales_profit_setting(boolean, bigint) to authenticated;
