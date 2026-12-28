-- Team and Sales Manager performance: what each person sold, from the final quotation of every
-- car they booked. Insurance, RTO and other charges are passed on, so they are kept apart from
-- the dealership's own sale. This is sales value, not profit: it never reads a purchase cost.
create or replace function public.get_team_sales_value(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  access_context jsonb := public.get_access_context();
  org uuid := (access_context->>'organization_id')::uuid;
  role_name text := access_context->>'role_key';
  scoped_teams uuid[];
begin
  if auth.uid() is null or org is null or access_context->>'destination' is distinct from 'CRM'
    or coalesce(role_name, '') not in ('team-manager', 'showroom-manager')
    or not (app_private.has_permission(org, 'booking.view') or app_private.has_permission(org, 'booking.manage')) then
    raise exception using errcode = '42501', message = 'TEAM_SALES_VALUE_DENIED';
  end if;
  if target_from is null or target_to is null or target_from > target_to or target_to - target_from > 9999 then
    raise exception using errcode = '22023', message = 'INVALID_PERIOD';
  end if;
  -- The same teams as get_team_manager_performance; a branch only narrows them.
  select coalesce(array_agg(t.id), '{}') into scoped_teams from public.teams t
  where t.organization_id = org and t.active and (target_branch_id is null or t.branch_id = target_branch_id)
    and case when role_name = 'showroom-manager' then app_private.can_access_branch(org, t.branch_id) else t.manager_id = auth.uid() end
    and app_private.can_access_team(org, t.id);
  if cardinality(scoped_teams) = 0 then
    raise exception using errcode = '42501', message = 'TEAM_SALES_VALUE_DENIED';
  end if;

  return (
    with members as (
      select distinct on (m.user_id) m.user_id, m.team_id, p.full_name
      from public.team_members m join public.profiles p on p.id = m.user_id and p.organization_id = org and p.active
      where m.organization_id = org and m.active and m.team_id = any(scoped_teams)
        and m.member_type in ('SALES_CONSULTANT', 'TELECALLER_BDC')
      order by m.user_id, m.team_id
    ), booked as (
      select m.user_id, m.full_name, coalesce(b.total_value, 0) as total, lines.*
      from public.bookings b
      join members m on m.user_id = b.assigned_user_id and m.team_id = b.team_id
      left join lateral (
        select coalesce(sum(i.quantity * i.unit_price) filter (where i.item_type in ('INSURANCE', 'OTHER')), 0) as charges,
          coalesce(sum(i.quantity * i.unit_price) filter (where i.item_type in ('ACCESSORY', 'SERVICE')), 0) as addons,
          coalesce(-sum(i.adjustment) filter (where i.adjustment < 0), 0) as discount
        from public.quotation_items i where i.quotation_id = b.quotation_id and i.deleted_at is null
      ) lines on true
      where b.organization_id = org and b.deleted_at is null and b.status <> 'CANCELLED'
        and b.created_at >= target_from::timestamptz and b.created_at < (target_to + 1)::timestamptz
    ), people as (
      select user_id, full_name, count(*) as cars, sum(total) as total, sum(charges) as charges,
        sum(total - charges) as own_sale, sum(addons) as addons, sum(discount) as discount
      from booked group by user_id, full_name
    )
    select jsonb_build_object(
      'cars', coalesce(sum(cars), 0), 'total', coalesce(sum(total), 0), 'charges', coalesce(sum(charges), 0),
      'own_sale', coalesce(sum(own_sale), 0), 'addons', coalesce(sum(addons), 0), 'discount', coalesce(sum(discount), 0),
      'people', coalesce(jsonb_agg(to_jsonb(people) order by own_sale desc, full_name), '[]'::jsonb))
    from people);
end $$;
revoke all on function public.get_team_sales_value(date, date, uuid) from public, anon;
grant execute on function public.get_team_sales_value(date, date, uuid) to authenticated;
