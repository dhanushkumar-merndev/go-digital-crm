-- Showroom Leads, Team Leads and the GM's Sales Leads can be narrowed to one showroom, one team, one person, or
-- the leads nobody has yet. These are filters on top of what the person may already see; they never widen it.
-- The cards and tab counts follow them.
select app_private.patch_function('app_private.get_sales_role_lead_workspace_page(uuid,uuid,boolean,uuid[],uuid[],boolean,uuid[],integer,integer,text,text,text,text,text,text,text,date,date,boolean,boolean,text,date,date)',
$a$target_created_to date DEFAULT NULL::date)$a$,
$b$target_created_to date DEFAULT NULL::date, target_branch_id uuid DEFAULT NULL::uuid, target_team_id uuid DEFAULT NULL::uuid, target_owner_id uuid DEFAULT NULL::uuid, target_unassigned boolean DEFAULT false)$b$,
$a$      || case when target_buyer_type <> 'all'
$a$,
$b$      || case when target_branch_id is not null
        then ' and lead_row.branch_id = ' || quote_literal(target_branch_id) || '::uuid' else '' end
      || case when target_team_id is not null
        then ' and lead_row.team_id = ' || quote_literal(target_team_id) || '::uuid' else '' end
      || case when target_owner_id is not null
        then ' and lead_row.assigned_user_id = ' || quote_literal(target_owner_id) || '::uuid' else '' end
      || case when target_unassigned then ' and lead_row.assigned_user_id is null' else '' end
      || case when target_buyer_type <> 'all'
$b$,
$a$        actor_is_telecaller and (lead_row.id = any(telecaller_handoff_lead_ids) and lead_row.assigned_user_id is distinct from target_actor_id) as is_handoff_read_only,
$a$,
$b$        actor_is_telecaller and (lead_row.id = any(telecaller_handoff_lead_ids) and lead_row.assigned_user_id is distinct from target_actor_id) as is_handoff_read_only,
        (target_branch_id is null or lead_row.branch_id is not distinct from target_branch_id)
          and (target_team_id is null or lead_row.team_id is not distinct from target_team_id)
          and (target_owner_id is null or lead_row.assigned_user_id is not distinct from target_owner_id)
          and (not coalesce(target_unassigned, false) or lead_row.assigned_user_id is null) as is_picked,
$b$,
$a$      and (target_buyer_type = 'all' or lead_row.buyer_type::text = target_buyer_type)
$a$,
$b$      and lead_row.is_picked
      and (target_buyer_type = 'all' or lead_row.buyer_type::text = target_buyer_type)
$b$,
$a$      from staged_leads
      where target_include_kpis
$a$,
$b$      from staged_leads
      where target_include_kpis and is_picked
$b$);

select app_private.patch_function('public.get_lead_workspace_page_v2(integer,integer,text,text,text,text,text,text,text,date,date,boolean,boolean,text,date,date)',
$a$target_created_to date DEFAULT NULL::date)$a$,
$b$target_created_to date DEFAULT NULL::date, target_branch_id uuid DEFAULT NULL::uuid, target_team_id uuid DEFAULT NULL::uuid, target_owner_id uuid DEFAULT NULL::uuid, target_unassigned boolean DEFAULT false)$b$,
$a$      target_created_from,
      target_created_to
    );
  end if;
$a$,
$b$      target_created_from,
      target_created_to,
      target_branch_id,
      target_team_id,
      target_owner_id,
      target_unassigned
    );
  end if;

  -- The older list below does not know these filters; an unfiltered answer would be a wrong one.
  if target_branch_id is not null or target_team_id is not null or target_owner_id is not null or target_unassigned then
    raise exception using errcode = '22023', message = 'LEAD_FILTER_NOT_AVAILABLE';
  end if;
$b$);

-- The patch made a second copy with the new filters; the old one goes, so a call without them finds one function.
drop function public.get_lead_workspace_page_v2(integer,integer,text,text,text,text,text,text,text,date,date,boolean,boolean,text,date,date);
drop function app_private.get_sales_role_lead_workspace_page(uuid,uuid,boolean,uuid[],uuid[],boolean,uuid[],integer,integer,text,text,text,text,text,text,text,date,date,boolean,boolean,text,date,date);
revoke all on function app_private.get_sales_role_lead_workspace_page(uuid,uuid,boolean,uuid[],uuid[],boolean,uuid[],integer,integer,text,text,text,text,text,text,text,date,date,boolean,boolean,text,date,date,uuid,uuid,uuid,boolean) from public, anon, authenticated;
revoke all on function public.get_lead_workspace_page_v2(integer,integer,text,text,text,text,text,text,text,date,date,boolean,boolean,text,date,date,uuid,uuid,uuid,boolean) from public, anon;
grant execute on function public.get_lead_workspace_page_v2(integer,integer,text,text,text,text,text,text,text,date,date,boolean,boolean,text,date,date,uuid,uuid,uuid,boolean) to authenticated, service_role;

-- The showrooms, teams and people a manager can pick from: only those whose leads they already see. Somebody who
-- left is listed while open leads are still in their name, so a manager can find and move them.
create function public.get_lead_filter_people() returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
  s record;
begin
  select * into s from app_private.resolve_sales_lead_workspace_scope(org);
  if org is null or not coalesce('lead.view' = any(s.permission_keys), false) then
    raise exception using errcode = '42501', message = 'LEAD_WORKSPACE_ACCESS_REQUIRED';
  end if;
  return (
    with showrooms as materialized (
      select b.id, b.name from public.branches b
      where b.organization_id = org and b.active and b.deleted_at is null
    ), my_teams as materialized (
      select t.id, t.name, t.branch_id from public.teams t join showrooms b on b.id = t.branch_id
      where t.organization_id = org and t.active
        and (s.organization_wide or t.branch_id = any(s.branch_scope_ids) or t.id = any(s.team_scope_ids))
    ), people as (
      select p.id, p.full_name as name, p.active and bool_or(m.active) as active,
        array_agg(distinct m.team_id) as team_ids,
        (select r.role_key from public.user_role_assignments a join public.roles r on r.id = a.role_id
          where a.organization_id = org and a.user_id = p.id and r.role_key in ('telecaller_bdc', 'sales_consultant')
          order by a.active desc, r.role_key limit 1) as role_key
      from my_teams t
      join public.team_members m on m.organization_id = org and m.team_id = t.id
      join public.profiles p on p.id = m.user_id and p.organization_id = org and p.deleted_at is null
      group by p.id, p.full_name, p.active
    )
    select jsonb_build_object(
      'branches', coalesce((select jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name) order by b.name) from showrooms b
        where s.organization_wide or b.id = any(s.branch_scope_ids) or b.id in (select t.branch_id from my_teams t)), '[]'::jsonb),
      'teams', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'branch_id', t.branch_id) order by t.name)
        from my_teams t), '[]'::jsonb),
      'people', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'active', p.active,
          'role', case p.role_key when 'telecaller_bdc' then 'Telecaller' else 'Sales Consultant' end, 'team_ids', to_jsonb(p.team_ids))
          order by p.name, p.id)
        from people p
        where p.role_key is not null and (p.active or exists (select 1 from public.leads l where l.organization_id = org
          and l.assigned_user_id = p.id and l.deleted_at is null and l.lifecycle_status <> 'Lost'))), '[]'::jsonb)));
end $$;
revoke all on function public.get_lead_filter_people() from public, anon;
grant execute on function public.get_lead_filter_people() to authenticated, service_role;
