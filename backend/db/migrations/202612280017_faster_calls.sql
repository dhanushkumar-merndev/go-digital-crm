-- The slowest calls on the live server (pg_stat_statements, 2026-12-28). Nothing changes in what they
-- answer: the check of what a person may see now runs once per call instead of once per row.

-- 1. The bell. The rule ran for each of a person's notifications, up to 8,000 of them.
create or replace function app_private.my_open_organization()
returns uuid language plpgsql stable security definer set search_path to '' as $$
declare mine uuid;
begin
  select p.organization_id into mine from public.profiles p where p.id = auth.uid();
  return case when app_private.can_access_organization(mine) then mine end;
end $$;
revoke all on function app_private.my_open_organization() from public, anon;
grant execute on function app_private.my_open_organization() to authenticated, service_role;
drop policy notifications_read on public.notifications;
create policy notifications_read on public.notifications for select to authenticated
  using (user_id = (select auth.uid()) and (organization_id = (select app_private.my_open_organization())
    or (organization_id is null and (select app_private.is_platform_admin()))));

-- 2. Lead alerts, every minute. A lead already told is dropped before the check of who may see it,
-- and "fresh lead needs a call" looks only at leads added or changed in the last 7 days (it read every
-- uncontacted lead ever, 14,000 of them). A lead given to someone new counts as changed.
select app_private.patch_function('public.dispatch_crm_alerts(integer,timestamptz)',
$a$      and app_private.alert_recipient_allowed(l.organization_id,l.branch_id,l.team_id,l.assigned_user_id,recipient.user_id,'lead.view')
      and not exists(select 1 from public.calls c where c.organization_id=l.organization_id and c.lead_id=l.id and c.started_at>=l.created_at and c.started_at<=target_now)
      and not exists(select 1 from public.notifications n where n.organization_id=l.organization_id and n.user_id=recipient.user_id and n.dedupe_key='lead-five-minute:'||l.id::text)$a$,
$b$      and not exists(select 1 from public.calls c where c.organization_id=l.organization_id and c.lead_id=l.id and c.started_at>=l.created_at and c.started_at<=target_now)
      and case when exists(select 1 from public.notifications n where n.organization_id=l.organization_id and n.user_id=recipient.user_id and n.dedupe_key='lead-five-minute:'||l.id::text) then false
        else app_private.alert_recipient_allowed(l.organization_id,l.branch_id,l.team_id,l.assigned_user_id,recipient.user_id,'lead.view') end$b$,
$a$      and l.created_at<=target_now-make_interval($a$,
$b$      and l.updated_at>target_now-interval '7 days'
      and l.created_at<=target_now-make_interval($b$);

-- 3. The desks (Finance, Insurance, RTO, Exchange, Delivery, Accessories, Customer Relationship).
do $$
declare f record; body text;
begin
  for f in select p.oid, pg_get_functiondef(p.oid) as def from pg_proc p
    where p.prokind = 'f' and p.pronamespace in ('public'::regnamespace, 'app_private'::regnamespace)
      and p.prosrc ~ 'any\(app_private\.(care|rto|finance|insurance|exchange|delivery|accessory)_branch_ids\((organization|target_organization_id)\)\)'
  loop
    body := regexp_replace(f.def,
      'any\((app_private\.(?:care|rto|finance|insurance|exchange|delivery|accessory)_branch_ids\((?:organization|target_organization_id)\))\)',
      'any ((select \1)::uuid[])', 'g');
    execute body;
  end loop;
end $$;

-- 4. Stock list: who may see the cost is asked once, and the picture only for the rows on the page.
select app_private.patch_function('public.get_stock_unit_page(text,integer,integer,text,uuid,text,text,date,date)',
$a$      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,$a$,
$b$      model_row.catalog_entry_id,$b$,
$a$case when app_private.can_see_stock_cost(stock_row.organization_id) then$a$,
$b$case when (select app_private.can_see_stock_cost(current_organization_id)) then$b$,
$a$'cover_image_id', page_row.cover_image_id,$a$,
$b$'cover_image_id', app_private.vehicle_cover_image_id(page_row.catalog_entry_id),$b$);

-- 5. Inventory: My Performance.
select app_private.patch_function('public.get_inventory_work_performance(date,date,uuid)',
$a$      and app_private.can_access_branch(organization, request_row.branch_id)$a$,
$b$      and request_row.branch_id = any ((select array(select b.id from public.branches b
        where b.organization_id = organization and app_private.can_access_branch(organization, b.id)))::uuid[])$b$);

-- 6. How many people a bulk message reaches: the search for "do not disturb" uses the index.
select app_private.patch_function('app_private.bulk_audience(uuid,text,uuid,jsonb,uuid[])',
$a$      where dormant_row.customer_id = customer_row.id and$a$,
$b$      where dormant_row.organization_id = customer_row.organization_id and dormant_row.customer_id = customer_row.id and$b$);
