-- Are the leads Meta sends being used? (owner review 2026-12-29). Leads only: no catalogue and no stock.
-- This is read by our own staff; nothing is sent back to Meta, so ad delivery is not affected.
create or replace function public.get_meta_lead_results(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  org uuid := app_private.marketing_actor_org('marketing.view');
  scope uuid[];
  sees_money boolean := app_private.has_permission(org, 'booking.view') or app_private.has_permission(org, 'booking.manage');
begin
  if not app_private.has_permission(org, 'lead.view') then
    raise exception using errcode = '42501', message = 'LEAD_VIEW_PERMISSION_REQUIRED';
  end if;
  if target_from is null or target_to is null or target_to < target_from or target_to - target_from > 400 then
    raise exception using errcode = '22023', message = 'INVALID_PERIOD';
  end if;
  scope := app_private.marketing_branch_scope(org, target_branch_id);
  return (
    with leads as materialized (
      -- Supplied by Meta: it carries Meta's own lead id or came through the Meta connection. A lead a person
      -- typed in and marked "Facebook" is not one.
      select l.id, l.branch_id, l.source, coalesce(nullif(btrim(l.campaign), ''), 'No campaign name') as campaign, l.created_at,
        l.lifecycle_status, l.first_contacted_at
      from public.leads l left join public.connected_accounts a on a.id = l.connection_id
      where l.organization_id = org and l.deleted_at is null and l.source in ('Facebook', 'Instagram')
        and (l.external_lead_id is not null or a.provider_key = 'meta')
        and l.created_at >= target_from and l.created_at < target_to + 1
        and (l.branch_id = any(scope) or (l.branch_id is null and array_position(scope, null::uuid) is not null))
    ), booked as materialized (
      select b.lead_id, sum(coalesce(b.total_value, b.booking_amount, 0)) as value from public.bookings b join leads on leads.id = b.lead_id
      where b.organization_id = org and b.deleted_at is null and b.status <> 'CANCELLED' group by 1
    ), won as materialized (
      select r.lead_id, sum(r.value) as value from app_private.retail_rows(org, target_from, 'infinity') r join leads on leads.id = r.lead_id group by 1
    ), marked as materialized (
      select leads.*, booked.value as booked_value, won.value as won_value,
        case when won.lead_id is not null then 'WON' when booked.lead_id is not null then 'BOOKED'
          when leads.lifecycle_status = 'Lost' then 'LOST'
          when leads.lifecycle_status in ('Qualified', 'Appointment Scheduled', 'Transferred to Sales') then 'WITH_SALES'
          when leads.first_contacted_at is not null or leads.lifecycle_status <> 'New' then 'CONTACTED' else 'WAITING' end as result
      from leads left join booked on booked.lead_id = leads.id left join won on won.lead_id = leads.id
    ), grouped as (
      select grouping(campaign) = 0 as by_campaign, grouping(branch_id) = 0 as by_branch, campaign, branch_id,
        count(*) as leads, count(*) filter (where result = 'WAITING') as waiting, count(*) filter (where result = 'CONTACTED') as contacted,
        count(*) filter (where result = 'WITH_SALES') as with_sales, count(*) filter (where result = 'BOOKED') as booked,
        count(*) filter (where result = 'WON') as won, count(*) filter (where result = 'LOST') as lost,
        count(*) filter (where result = 'WAITING' and created_at < now() - interval '24 hours') as waiting_long,
        coalesce(sum(booked_value), 0) as booked_value, coalesce(sum(won_value), 0) as won_value
      from marked group by grouping sets ((), (campaign), (branch_id))
    ), shaped as (
      select by_campaign, by_branch, g.leads, jsonb_build_object('name', case when by_campaign then g.campaign when by_branch then coalesce(b.name, 'No showroom yet') end,
        'leads', g.leads, 'waiting', g.waiting, 'waiting_long', g.waiting_long, 'contacted', g.contacted, 'with_sales', g.with_sales,
        'booked', g.booked, 'won', g.won, 'lost', g.lost, 'booked_value', case when sees_money then g.booked_value end,
        'won_value', case when sees_money then g.won_value end) as figures
      from grouped g left join public.branches b on by_branch and b.id = g.branch_id
    )
    select jsonb_build_object('from', target_from, 'to', target_to,
      'totals', (select figures from shaped where not by_campaign and not by_branch),
      'campaigns', coalesce((select jsonb_agg(figures order by leads desc, figures ->> 'name') from (select * from shaped where by_campaign order by leads desc limit 15) c), '[]'::jsonb),
      'branches', coalesce((select jsonb_agg(figures order by leads desc, figures ->> 'name') from shaped where by_branch), '[]'::jsonb)));
end $$;
revoke all on function public.get_meta_lead_results(date, date, uuid) from public, anon;
grant execute on function public.get_meta_lead_results(date, date, uuid) to authenticated, service_role;
