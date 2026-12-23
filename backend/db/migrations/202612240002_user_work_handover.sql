-- System Administrator operations, part 2: handover (product decision 2026-12-23).
--
-- Open work of someone who leaves, or who moved to another role, branch or team, is given to one
-- person or shared equally across the people who may do it. Finished work stays with the old person.
-- A lead takes its follow-ups, tasks, visits, test drives, quotations, bookings and chat with it.

-- ------------------------------------------------------------------ what counts as open work
-- `grp` says who may receive an item: LEAD_FRESH / LEAD_QUALIFIED (the lead's team), a department
-- desk, ROLE (someone with the same role in that branch or team) or NONE (it cannot be moved).
-- `lead_owner` is set when the item belongs to a lead somebody else already owns: it goes to them.
-- `with_lead` marks an item that moves together with its lead.
create or replace function app_private.open_work_items(target_organization_id uuid, target_user_id uuid)
returns table (kind text, item_id uuid, branch_id uuid, team_id uuid, lead_id uuid, grp text,
  lead_owner uuid, with_lead boolean)
language plpgsql
stable security definer
set search_path to ''
as $$
#variable_conflict use_column
declare
  sells boolean := exists (
    select 1 from public.user_role_assignments a join public.roles r on r.id = a.role_id
    where a.organization_id = target_organization_id and a.user_id = target_user_id
      and r.role_key = 'sales_consultant'
      and (a.active or not exists (select 1 from public.user_role_assignments other
        where other.organization_id = target_organization_id and other.user_id = target_user_id and other.active)));
begin
  return query
  with my_leads as materialized (
    select l.id, l.branch_id, l.team_id,
      case when coalesce((select a.assignment_type from public.lead_assignments a
          where a.lead_id = l.id and a.active and a.assigned_user_id = target_user_id
          order by a.created_at desc limit 1), case when sells then 'QUALIFIED' else 'FRESH' end) = 'QUALIFIED'
        then 'LEAD_QUALIFIED' else 'LEAD_FRESH' end as grp
    from public.leads l
    where l.organization_id = target_organization_id and l.assigned_user_id = target_user_id
      and l.deleted_at is null and l.lifecycle_status <> 'Lost'
      and not exists (select 1 from public.bookings b
        where b.lead_id = l.id and b.status = 'DELIVERED' and b.deleted_at is null)
  ),
  -- Work left on a deleted lead is dead: nobody can act on it, so it is not counted.
  linked as (
    select 'FOLLOWUP' as kind, f.id, f.branch_id, f.team_id, f.lead_id from public.followups f
    where f.organization_id = target_organization_id and f.assigned_user_id = target_user_id and f.status = 'OPEN'
    union all
    select 'TASK', t.id, t.branch_id, t.team_id, t.lead_id from public.tasks t
    where t.organization_id = target_organization_id and t.assigned_user_id = target_user_id
      and t.status in ('OPEN', 'IN_PROGRESS') and t.deleted_at is null
    union all
    select 'APPOINTMENT', a.id, a.branch_id, a.team_id, a.lead_id from public.appointments a
    where a.organization_id = target_organization_id and a.assigned_user_id = target_user_id
      and a.status in ('SCHEDULED', 'CONFIRMED', 'RESCHEDULED')
    union all
    -- A drive that is running stays with the person who is driving.
    select 'TEST_DRIVE', d.id, d.branch_id, d.team_id, d.lead_id from public.test_drive_appointments d
    where d.organization_id = target_organization_id and d.assigned_user_id = target_user_id and d.status = 'SCHEDULED'
    union all
    select 'QUOTATION', q.id, q.branch_id, q.team_id, q.lead_id from public.quotations q
    where q.organization_id = target_organization_id and q.assigned_user_id = target_user_id
      and q.status in ('DRAFT', 'PENDING_APPROVAL', 'SENT', 'ACCEPTED') and q.deleted_at is null
    union all
    select 'BOOKING', b.id, b.branch_id, b.team_id, b.lead_id from public.bookings b
    where b.organization_id = target_organization_id and b.assigned_user_id = target_user_id
      and b.status not in ('DELIVERED', 'CANCELLED') and b.deleted_at is null
  )
  select 'LEAD', m.id, m.branch_id, m.team_id, m.id, m.grp, null::uuid, false from my_leads m
  union all
  select k.kind, k.id, k.branch_id, k.team_id, k.lead_id,
    case when m.id is not null then m.grp
      when k.kind = 'TEST_DRIVE' and owner.id is null then 'NONE'
      when k.branch_id is null then 'NONE'
      else 'ROLE' end,
    case when m.id is null then owner.id end,
    m.id is not null
  from linked k
  left join my_leads m on m.id = k.lead_id
  left join public.leads l on l.id = k.lead_id and l.deleted_at is null
    and l.assigned_user_id is distinct from target_user_id
    and l.branch_id = k.branch_id and l.team_id is not distinct from k.team_id
  left join public.profiles owner on owner.id = l.assigned_user_id
    and app_private.user_can_receive_work(target_organization_id, k.branch_id, k.team_id, l.assigned_user_id)
  where not exists (select 1 from public.leads gone where gone.id = k.lead_id and gone.deleted_at is not null)
  union all
  select 'FINANCE', c.id, c.branch_id, null::uuid, null::uuid, 'FINANCE', null::uuid, false from public.finance_cases c
  where c.organization_id = target_organization_id and c.assigned_user_id = target_user_id and c.deleted_at is null
    and c.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')
  union all
  select 'INSURANCE', c.id, c.branch_id, null, null, 'INSURANCE', null, false from public.insurance_cases c
  where c.organization_id = target_organization_id and c.assigned_user_id = target_user_id and c.deleted_at is null
    and c.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')
  union all
  select 'RTO', c.id, c.branch_id, null, null, 'RTO', null, false from public.rto_cases c
  where c.organization_id = target_organization_id and c.assigned_user_id = target_user_id and c.deleted_at is null
    and c.status not in ('COMPLETED', 'CANCELLED')
  union all
  select 'DELIVERY', c.id, c.branch_id, null, null, 'DELIVERY', null, false from public.delivery_cases c
  where c.organization_id = target_organization_id and c.assigned_user_id = target_user_id and c.deleted_at is null
    and c.status not in ('DELIVERED', 'CANCELLED')
  union all
  select 'EXCHANGE', c.id, c.branch_id, null, null, 'EXCHANGE', null, false from public.exchange_cases c
  where c.organization_id = target_organization_id and c.assigned_user_id = target_user_id and c.deleted_at is null
    and c.status not in ('COMPLETED', 'REJECTED', 'CANCELLED')
  union all
  select 'ACCESSORIES', c.id, c.branch_id, null, null, 'ACCESSORIES', null, false from public.accessory_fitment_jobs c
  where c.organization_id = target_organization_id and c.assigned_user_id = target_user_id
    and c.stage in ('OPEN', 'FITTING', 'QC')
  union all
  select 'CARE_CASE', c.id, c.branch_id, null, null, 'CARE', null, false from public.customer_care_cases c
  where c.organization_id = target_organization_id and c.assigned_user_id = target_user_id and c.deleted_at is null
    and c.status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')
  union all
  select 'CARE_CALL', c.id, c.branch_id, null, null, 'CARE', null, false from public.care_calls c
  where c.organization_id = target_organization_id and c.assigned_user_id = target_user_id and c.status = 'DUE';
end;
$$;
revoke all on function app_private.open_work_items(uuid, uuid) from public, anon, authenticated;

-- The role(s) a person has, or had when the account was disabled.
create or replace function app_private.latest_role_keys(target_organization_id uuid, target_user_id uuid)
returns text[]
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  keys text[];
begin
  select array_agg(distinct r.role_key) into keys
  from public.user_role_assignments a join public.roles r on r.id = a.role_id
  where a.organization_id = target_organization_id and a.user_id = target_user_id and a.active;
  if keys is null then
    select array[r.role_key] into keys
    from public.user_role_assignments a join public.roles r on r.id = a.role_id
    where a.organization_id = target_organization_id and a.user_id = target_user_id
    order by a.created_at desc limit 1;
  end if;
  return coalesce(keys, '{}');
end;
$$;
revoke all on function app_private.latest_role_keys(uuid, uuid) from public, anon, authenticated;

-- Everyone active who may do this kind of work in this branch and team, the same people the normal
-- assignment screens offer.
create or replace function app_private.work_receivers(
  target_organization_id uuid, target_grp text, target_branch_id uuid, target_team_id uuid, role_keys text[]
)
returns uuid[]
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  people uuid[];
begin
  if target_branch_id is null or not exists (select 1 from public.branches b
    where b.id = target_branch_id and b.organization_id = target_organization_id and b.active and b.deleted_at is null) then
    return '{}';
  end if;
  case target_grp
    when 'LEAD_FRESH', 'LEAD_QUALIFIED' then
      select array_agg(m.user_id order by m.user_id) into people
      from public.team_members m
      join public.teams t on t.id = m.team_id and t.active and t.branch_id = target_branch_id
      join public.profiles p on p.id = m.user_id and p.active and p.deleted_at is null
      where m.organization_id = target_organization_id and m.team_id = target_team_id and m.active
        and case when target_grp = 'LEAD_FRESH' then m.eligible_for_fresh_leads else m.eligible_for_qualified_leads end
        and exists (select 1 from public.user_role_assignments a join public.roles r on r.id = a.role_id
          where a.organization_id = target_organization_id and a.user_id = m.user_id and a.active
            and r.role_key = case when target_grp = 'LEAD_FRESH' then 'telecaller_bdc' else 'sales_consultant' end);
    when 'ROLE' then
      select array_agg(distinct a.user_id) into people
      from public.user_role_assignments a join public.roles r on r.id = a.role_id
      where a.organization_id = target_organization_id and a.active and r.role_key = any (role_keys)
        and app_private.user_can_receive_work(target_organization_id, target_branch_id, target_team_id, a.user_id);
    when 'FINANCE' then
      select array_agg(u) into people from app_private.finance_desk_users(target_organization_id, target_branch_id) u;
    when 'INSURANCE' then
      select array_agg(u) into people from app_private.insurance_desk_users(target_organization_id, target_branch_id) u;
    when 'RTO' then
      select array_agg(u) into people from app_private.rto_desk_users(target_organization_id, target_branch_id) u;
    when 'DELIVERY' then
      select array_agg(u) into people from app_private.delivery_desk_users(target_organization_id, target_branch_id) u;
    when 'EXCHANGE' then
      select array_agg(u) into people from app_private.exchange_desk_users(target_organization_id, target_branch_id) u;
    when 'ACCESSORIES' then
      select array_agg(u) into people from app_private.accessories_desk_users(target_organization_id, target_branch_id) u;
    when 'CARE' then
      select array_agg(u) into people from app_private.care_desk_users(target_organization_id, target_branch_id) u;
    else
      people := '{}';
  end case;
  return coalesce(people, '{}');
end;
$$;
revoke all on function app_private.work_receivers(uuid, text, uuid, uuid, text[]) from public, anon, authenticated;

-- The caller's branches, resolved once: checking them per record is far too slow on a busy desk.
create or replace function app_private.my_branches(target_organization_id uuid)
returns uuid[]
language plpgsql
stable security definer
set search_path to ''
as $$
begin
  return coalesce((select array_agg(b.id) from public.branches b
    where b.organization_id = target_organization_id
      and app_private.can_access_branch(target_organization_id, b.id)), '{}');
end;
$$;
revoke all on function app_private.my_branches(uuid) from public, anon, authenticated;

-- Who may hand over whose work. A disabled person holds no role any more, so for them the branch of
-- each item decides (checked per item).
create or replace function app_private.handover_actor_org(target_user_id uuid)
returns uuid
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  org uuid := app_private.caller_tenant_admin_org(array['user.manage']);
  person public.profiles;
begin
  select * into person from public.profiles p
  where p.id = target_user_id and p.organization_id = org and p.deleted_at is null;
  if person.id is null or person.id = auth.uid()
    or (person.active and not app_private.can_administer_tenant_user(auth.uid(), target_user_id, 'USER_ADMIN')) then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  return org;
end;
$$;
revoke all on function app_private.handover_actor_org(uuid) from public, anon, authenticated;

-- ------------------------------------------------------------------ what is there and who can take it
-- only_out_of_reach: just the work the person can no longer do after a role, branch or team change.
create or replace function public.get_user_open_work(target_user_id uuid, only_out_of_reach boolean default false)
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  org uuid := app_private.handover_actor_org(target_user_id);
  keys text[] := app_private.latest_role_keys(org, target_user_id);
  mine uuid[] := app_private.my_branches(org);
  result jsonb;
begin
  with items as materialized (
    select i.* from app_private.open_work_items(org, target_user_id) i
    where i.branch_id is null or i.branch_id = any (mine)
  ),
  places as materialized (
    select g.*, app_private.work_receivers(org, g.grp, g.branch_id, g.team_id, keys) as people
    from (select distinct grp, branch_id, team_id from items) g
  ),
  work as materialized (
    select i.kind, i.lead_owner, array_remove(p.people, target_user_id) as people
    from items i
    join places p on p.grp = i.grp and p.branch_id is not distinct from i.branch_id
      and p.team_id is not distinct from i.team_id
    where not coalesce(only_out_of_reach, false) or not (target_user_id = any (p.people))
  )
  select jsonb_build_object(
    'user', (select jsonb_build_object('id', p.id, 'name', p.full_name, 'active', p.active)
      from public.profiles p where p.id = target_user_id),
    'total', (select count(*) from work),
    'can_move', (select count(*) from work where lead_owner is not null or cardinality(people) > 0),
    'kinds', coalesce((select jsonb_agg(jsonb_build_object('kind', kind, 'count', n) order by n desc, kind)
      from (select kind, count(*) as n from work group by kind) counted), '[]'::jsonb),
    'receivers', coalesce((
      select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.full_name, 'covers', covered.n,
        'role', (select r.name from public.user_role_assignments a join public.roles r on r.id = a.role_id
          where a.user_id = p.id and a.active order by r.authority_level desc limit 1),
        'open_leads', (select count(*) from public.leads l where l.organization_id = org
          and l.assigned_user_id = p.id and l.deleted_at is null and l.lifecycle_status <> 'Lost'))
        order by covered.n desc, p.full_name)
      from (select person, count(*) as n from work, unnest(people) person where lead_owner is null group by person
            order by 2 desc limit 100) covered
      join public.profiles p on p.id = covered.person
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

-- ------------------------------------------------------------------ the move
-- A handover keeps each lead with the same kind of person at any stage: a consultant's own New
-- enquiry goes to another consultant, without being marked as transferred by a telecaller.
do $$
declare
  definition text := pg_get_functiondef('app_private.enforce_sales_lead_assignment()'::regprocedure);
  old_text text := E'  select lead_row.lifecycle_status into current_lifecycle\n';
begin
  if position('app.work_handover_rpc' in definition) = 0 then
    if (length(definition) - length(replace(definition, old_text, ''))) / length(old_text) <> 1 then
      raise exception 'enforce_sales_lead_assignment changed: patch it by hand';
    end if;
    execute replace(definition, old_text,
      E'  if coalesce(current_setting(''app.work_handover_rpc'', true), '''') = ''on''\n'
      '    and (case when new.assignment_type = ''QUALIFIED'' then target_is_sales_consultant\n'
      '      else target_is_telecaller end)\n'
      '  then\n'
      '    return new;\n'
      '  end if;\n\n' || old_text);
  end if;
end;
$$;

-- One lead with everything still open on it.
create or replace function app_private.hand_over_lead(
  target_organization_id uuid, target_lead_id uuid, from_user_id uuid, to_user_id uuid, kind text, reason text
)
returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  lead_row public.leads;
begin
  select * into lead_row from public.leads l
  where l.id = target_lead_id and l.organization_id = target_organization_id and l.assigned_user_id = from_user_id
    and l.deleted_at is null for update;
  if not found then
    return;
  end if;
  perform set_config('app.assign_lead_rpc', 'on', true);
  perform set_config('app.work_handover_rpc', 'on', true);
  update public.lead_assignments set active = false where lead_id = lead_row.id and active;
  insert into public.lead_assignments (organization_id, lead_id, branch_id, team_id, assigned_user_id,
    assignment_type, method, assigned_by, reason)
  values (target_organization_id, lead_row.id, lead_row.branch_id, lead_row.team_id, to_user_id, kind,
    'MANUAL_ASSIGNMENT', auth.uid(), reason);
  insert into public.lead_assignment_history (organization_id, lead_id, branch_id, team_id, previous_owner_id,
    new_owner_id, assigned_by, method, reason)
  values (target_organization_id, lead_row.id, lead_row.branch_id, lead_row.team_id, from_user_id, to_user_id,
    auth.uid(), 'MANUAL_ASSIGNMENT', reason);
  update public.leads set assigned_user_id = to_user_id, updated_at = now() where id = lead_row.id;

  update public.followups set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
  where lead_id = lead_row.id and assigned_user_id = from_user_id and status = 'OPEN';
  update public.tasks set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
  where lead_id = lead_row.id and assigned_user_id = from_user_id and status in ('OPEN', 'IN_PROGRESS')
    and deleted_at is null;
  update public.appointments set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
  where lead_id = lead_row.id and assigned_user_id = from_user_id
    and status in ('SCHEDULED', 'CONFIRMED', 'RESCHEDULED');
  update public.test_drive_appointments set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
  where lead_id = lead_row.id and assigned_user_id = from_user_id and status = 'SCHEDULED';
  update public.test_drives d set assigned_user_id = to_user_id, version = d.version + 1, updated_at = now()
  from public.test_drive_appointments a
  where a.id = d.appointment_id and a.assigned_user_id = to_user_id
    and d.lead_id = lead_row.id and d.assigned_user_id = from_user_id and d.status = 'READY';
  update public.quotations set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
  where lead_id = lead_row.id and assigned_user_id = from_user_id
    and status in ('DRAFT', 'PENDING_APPROVAL', 'SENT', 'ACCEPTED') and deleted_at is null;
  update public.bookings set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
  where lead_id = lead_row.id and assigned_user_id = from_user_id
    and status not in ('DELIVERED', 'CANCELLED') and deleted_at is null;
  update public.conversations set assigned_user_id = to_user_id
  where lead_id = lead_row.id and assigned_user_id = from_user_id and status = 'OPEN';

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (target_organization_id, auth.uid(), 'lead.reassigned', 'lead', lead_row.id::text, lead_row.branch_id,
    jsonb_build_object('previous_owner_id', from_user_id, 'new_owner_id', to_user_id,
      'method', 'MANUAL_ASSIGNMENT', 'assignment_type', kind, 'reason', reason, 'handover', true));
  perform set_config('app.assign_lead_rpc', 'off', true);
  perform set_config('app.work_handover_rpc', 'off', true);
end;
$$;
revoke all on function app_private.hand_over_lead(uuid, uuid, uuid, uuid, text, text) from public, anon, authenticated;

create or replace function app_private.hand_over_item(
  target_organization_id uuid, item_kind text, target_item_id uuid, from_user_id uuid, to_user_id uuid, note text
)
returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  case item_kind
    when 'FOLLOWUP' then
      update public.followups set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
      where id = target_item_id and assigned_user_id = from_user_id;
    when 'TASK' then
      update public.tasks set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
      where id = target_item_id and assigned_user_id = from_user_id;
    when 'APPOINTMENT' then
      update public.appointments set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
      where id = target_item_id and assigned_user_id = from_user_id;
    when 'TEST_DRIVE' then
      update public.test_drive_appointments set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
      where id = target_item_id and assigned_user_id = from_user_id;
      update public.test_drives set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
      where appointment_id = target_item_id and assigned_user_id = from_user_id and status = 'READY';
    when 'QUOTATION' then
      update public.quotations set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
      where id = target_item_id and assigned_user_id = from_user_id;
    when 'BOOKING' then
      update public.bookings set assigned_user_id = to_user_id, version = version + 1, updated_at = now()
      where id = target_item_id and assigned_user_id = from_user_id;
    when 'FINANCE' then
      update public.finance_cases set assigned_user_id = to_user_id, claimed_at = now(), version = version + 1,
        updated_at = now() where id = target_item_id and assigned_user_id = from_user_id;
      insert into public.finance_case_events (organization_id, finance_case_id, event, actor_id, note)
      values (target_organization_id, target_item_id, 'assigned', auth.uid(), note);
    when 'INSURANCE' then
      update public.insurance_cases set assigned_user_id = to_user_id, claimed_at = now(), version = version + 1,
        updated_at = now() where id = target_item_id and assigned_user_id = from_user_id;
      insert into public.insurance_case_events (organization_id, insurance_case_id, event, actor_id, note)
      values (target_organization_id, target_item_id, 'assigned', auth.uid(), note);
    when 'RTO' then
      update public.rto_cases set assigned_user_id = to_user_id, claimed_at = now(), version = version + 1,
        updated_at = now() where id = target_item_id and assigned_user_id = from_user_id;
      insert into public.rto_case_events (organization_id, rto_case_id, event, actor_id, note)
      values (target_organization_id, target_item_id, 'assigned', auth.uid(), note);
    when 'DELIVERY' then
      update public.delivery_cases set assigned_user_id = to_user_id, claimed_at = now(), version = version + 1,
        updated_at = now() where id = target_item_id and assigned_user_id = from_user_id;
      insert into public.delivery_case_events (organization_id, delivery_case_id, event, actor_id, note)
      values (target_organization_id, target_item_id, 'assigned', auth.uid(), note);
    when 'EXCHANGE' then
      update public.exchange_cases set assigned_user_id = to_user_id, claimed_at = now(), version = version + 1,
        updated_at = now() where id = target_item_id and assigned_user_id = from_user_id;
      insert into public.exchange_case_events (organization_id, exchange_case_id, event, actor_id, note)
      values (target_organization_id, target_item_id, 'assigned', auth.uid(), note);
    when 'ACCESSORIES' then
      update public.accessory_fitment_jobs set assigned_user_id = to_user_id, claimed_at = now(),
        version = version + 1, updated_at = now() where id = target_item_id and assigned_user_id = from_user_id;
      insert into public.accessory_events (organization_id, job_id, event, actor_id, note)
      values (target_organization_id, target_item_id, 'assigned', auth.uid(), note);
    when 'CARE_CASE' then
      update public.customer_care_cases set assigned_user_id = to_user_id, claimed_at = now(),
        version = version + 1, updated_at = now() where id = target_item_id and assigned_user_id = from_user_id;
      insert into public.customer_care_events (organization_id, case_id, event, actor_id, note)
      values (target_organization_id, target_item_id, 'assigned', auth.uid(), note);
    when 'CARE_CALL' then
      update public.care_calls set assigned_user_id = to_user_id, claimed_at = now(), version = version + 1,
        updated_at = now() where id = target_item_id and assigned_user_id = from_user_id;
      insert into public.customer_care_events (organization_id, call_id, event, actor_id, note)
      values (target_organization_id, target_item_id, 'assigned', auth.uid(), note);
    else
      raise exception using errcode = '22023', message = 'INVALID_HANDOVER_ITEM';
  end case;
end;
$$;
revoke all on function app_private.hand_over_item(uuid, text, uuid, uuid, uuid, text) from public, anon, authenticated;

-- Moves up to target_batch items and says how many are left, so the caller repeats it. Moved work no
-- longer belongs to the old person, so repeating a call after a lost answer is safe.
create or replace function public.hand_over_user_work(
  target_user_id uuid,
  target_receiver_id uuid,
  target_reason text,
  target_request_id uuid,
  only_out_of_reach boolean default false,
  target_batch integer default 200
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  org uuid := app_private.handover_actor_org(target_user_id);
  keys text[] := app_private.latest_role_keys(org, target_user_id);
  mine uuid[] := app_private.my_branches(org);
  clean_reason text := btrim(coalesce(target_reason, ''));
  from_name text;
  item record;
  people uuid[];
  receiver uuid;
  receivers uuid[] := '{}';
  turn integer := floor(random() * 1000)::integer;
  moved integer := 0;
  failed integer := 0;
begin
  if target_request_id is null or char_length(clean_reason) not between 5 and 500
    or target_batch is null or target_batch not between 1 and 500 then
    raise exception using errcode = '22023', message = 'INVALID_HANDOVER';
  end if;
  if target_receiver_id = target_user_id or (target_receiver_id is not null and not exists (
    select 1 from public.profiles p where p.id = target_receiver_id and p.organization_id = org
      and p.active and p.deleted_at is null)) then
    raise exception using errcode = '22023', message = 'HANDOVER_RECEIVER_INVALID';
  end if;
  select full_name into from_name from public.profiles where id = target_user_id for update;

  for item in
    with items as materialized (
      select i.* from app_private.open_work_items(org, target_user_id) i
      where not i.with_lead and i.grp <> 'NONE' and i.branch_id = any (mine)
    ),
    places as materialized (
      select g.*, app_private.work_receivers(org, g.grp, g.branch_id, g.team_id, keys) as people
      from (select distinct grp, branch_id, team_id from items) g
    )
    select i.*, array_remove(p.people, target_user_id) as people
    from items i
    join places p on p.grp = i.grp and p.branch_id is not distinct from i.branch_id
      and p.team_id is not distinct from i.team_id
    where (not coalesce(only_out_of_reach, false) or not (target_user_id = any (p.people)))
      and (i.lead_owner is not null
        or case when target_receiver_id is null then cardinality(array_remove(p.people, target_user_id)) > 0
             else target_receiver_id = any (p.people) end)
    order by (i.kind = 'LEAD') desc, i.item_id
    limit target_batch
  loop
    if item.lead_owner is not null then
      receiver := item.lead_owner;
    elsif target_receiver_id is not null then
      receiver := target_receiver_id;
    else
      people := item.people;
      receiver := people[1 + (turn % cardinality(people))];
      turn := turn + 1;
    end if;
    begin
      if item.kind = 'LEAD' then
        perform app_private.hand_over_lead(org, item.item_id, target_user_id, receiver,
          case when item.grp = 'LEAD_FRESH' then 'FRESH' else 'QUALIFIED' end, clean_reason);
      else
        perform app_private.hand_over_item(org, item.kind, item.item_id, target_user_id, receiver,
          'Handed over from ' || from_name || ' to ' || (select full_name from public.profiles where id = receiver)
            || ': ' || clean_reason);
      end if;
      moved := moved + 1;
      if not (receiver = any (receivers)) then
        receivers := receivers || receiver;
      end if;
    exception
      -- One damaged record must not hold back everything else; it is counted and stays where it is.
      when check_violation or foreign_key_violation or insufficient_privilege or raise_exception then
        failed := failed + 1;
    end;
  end loop;

  if moved > 0 then
    insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type,
      resource_id, dedupe_key)
    select org, person, 'work.handed_over', 'Work handed over to you',
      'Open work from ' || from_name || ' is now with you: ' || clean_reason, 'user', target_user_id,
      'handover:' || target_request_id
    from unnest(receivers) person
    on conflict (organization_id, user_id, dedupe_key) where dedupe_key is not null do nothing;
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, request_id, metadata)
    values (org, auth.uid(), 'user.work_handed_over', 'user', target_user_id::text, target_request_id,
      jsonb_build_object('moved', moved, 'failed', failed, 'receivers', to_jsonb(receivers),
        'shared', target_receiver_id is null, 'reason', clean_reason));
  end if;
  return jsonb_build_object('moved', moved, 'failed', failed,
    'left', (public.get_user_open_work(target_user_id, only_out_of_reach) ->> 'total')::integer);
end;
$$;

-- ------------------------------------------------------------------ work nobody can do
-- Open leads whose owner is disabled or no longer in the lead's team, and every other open item of a
-- disabled person. Such a lead cannot even be edited until it has a valid owner.
create or replace function public.get_work_without_owner()
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  org uuid := app_private.caller_tenant_admin_org(array['user.manage']);
  mine uuid[] := app_private.my_branches(org);
  result jsonb;
begin
  with stuck_leads as (
    select l.assigned_user_id as person, count(*) as n
    from public.leads l
    where l.organization_id = org and l.deleted_at is null and l.lifecycle_status <> 'Lost'
      and l.assigned_user_id is not null and l.branch_id = any (mine)
      and not exists (select 1 from public.team_members m
        join public.profiles p on p.id = m.user_id and p.active and p.deleted_at is null
        where m.user_id = l.assigned_user_id and m.team_id = l.team_id and m.active)
      and not exists (select 1 from public.bookings b
        where b.lead_id = l.id and b.status = 'DELIVERED' and b.deleted_at is null)
    group by l.assigned_user_id
  ),
  gone as (
    select p.id as person, (select count(*) from app_private.open_work_items(org, p.id) i
      where i.kind <> 'LEAD' and i.branch_id = any (mine)) as n
    from public.profiles p
    where p.organization_id = org and not p.active and p.deleted_at is null
  ),
  people as (
    select coalesce(s.person, g.person) as person, coalesce(s.n, 0) as leads, coalesce(g.n, 0) as other
    from stuck_leads s full join gone g on g.person = s.person
    where coalesce(s.n, 0) + coalesce(g.n, 0) > 0
  )
  select jsonb_build_object(
    'leads', coalesce(sum(w.leads), 0), 'other', coalesce(sum(w.other), 0),
    'people', coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.full_name, 'active', p.active,
      'leads', w.leads, 'other', w.other) order by w.leads + w.other desc, p.full_name), '[]'::jsonb))
  into result
  from people w join public.profiles p on p.id = w.person
  where p.id <> auth.uid();
  return result;
end;
$$;

revoke all on function public.get_user_open_work(uuid, boolean) from public, anon;
revoke all on function public.hand_over_user_work(uuid, uuid, text, uuid, boolean, integer) from public, anon;
revoke all on function public.get_work_without_owner() from public, anon;
grant execute on function public.get_user_open_work(uuid, boolean) to authenticated;
grant execute on function public.hand_over_user_work(uuid, uuid, text, uuid, boolean, integer) to authenticated;
grant execute on function public.get_work_without_owner() to authenticated;
