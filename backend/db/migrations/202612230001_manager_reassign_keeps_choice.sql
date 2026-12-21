-- A manager's reassignment keeps the person the manager chose (found 2026-12-19).
--
-- assign_lead applied the team's rule (round robin or least assigned) to every call, so when a
-- Team Manager or Sales Manager reassigned a lead that someone already owned, the person they
-- picked was ignored and the lead went to whoever the rule chose next; when that was the
-- current owner nothing changed and the screen still said it was assigned.
--
-- The rule now picks only when the lead has no owner for that stage yet: a fresh lead with no
-- Telecaller, or a qualified lead going to Sales for the first time. Moving a lead that already
-- has an owner for the stage is a manual assignment to the chosen person, recorded as
-- MANUAL_ASSIGNMENT with the manager's reason.

CREATE OR REPLACE FUNCTION public.assign_lead(target_lead_id uuid, target_user_id uuid, assignment_kind text, assignment_reason text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  target_lead public.leads%rowtype;
  team_mode public.assignment_mode;
  prior_owner uuid;
  selected_user_id uuid;
  assignment_id uuid;
  assignment_method public.assignment_mode;
  is_reassignment boolean;
begin
  if assignment_kind not in ('FRESH', 'QUALIFIED') then
    raise exception using errcode = '22023', message = 'INVALID_ASSIGNMENT_KIND';
  end if;
  select * into target_lead
  from public.leads
  where id = target_lead_id and deleted_at is null
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'LEAD_NOT_FOUND';
  end if;
  if not app_private.has_permission(target_lead.organization_id, 'lead.assign')
    or not app_private.can_access_record(
      target_lead.organization_id,
      target_lead.branch_id,
      target_lead.team_id,
      target_lead.assigned_user_id
    )
  then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  if target_lead.team_id is null then
    raise exception using errcode = '23514', message = 'LEAD_TEAM_REQUIRED';
  end if;

  select case
      when assignment_kind = 'FRESH' then team_row.fresh_assignment_mode
      else team_row.qualified_assignment_mode
    end
    into team_mode
  from public.teams team_row
  where team_row.id = target_lead.team_id
    and team_row.organization_id = target_lead.organization_id
    and team_row.branch_id = target_lead.branch_id
    and team_row.active
  for no key update;
  if not found then
    raise exception using errcode = '23503', message = 'LEAD_TEAM_NOT_AVAILABLE';
  end if;

  -- The lead already has an owner for this stage: a manager moving it chooses the person.
  is_reassignment := target_lead.assigned_user_id is not null and (
    exists (
      select 1
      from public.lead_assignments owned_assignment
      where owned_assignment.lead_id = target_lead.id
        and owned_assignment.assignment_type = assignment_kind
        and owned_assignment.active
    )
    or (assignment_kind = 'FRESH'
      and target_lead.lifecycle_status::text not in ('Qualified', 'Transferred to Sales'))
    or (assignment_kind = 'QUALIFIED'
      and target_lead.lifecycle_status::text = 'Transferred to Sales')
  );
  assignment_method := case when is_reassignment then 'MANUAL_ASSIGNMENT' else team_mode end;

  if is_reassignment then
    selected_user_id := target_user_id;
  elsif team_mode = 'LEAST_ASSIGNED' then
    selected_user_id := app_private.claim_least_assigned_member(
      target_lead.organization_id, target_lead.team_id, assignment_kind
    );
  elsif team_mode = 'ROUND_ROBIN' then
    select member_row.user_id into selected_user_id
    from public.team_members member_row
    join public.profiles profile_row
      on profile_row.id = member_row.user_id
     and profile_row.organization_id = member_row.organization_id
    left join lateral (
      select max(history_row.created_at) as last_assigned_at
      from public.lead_assignment_history history_row
      where history_row.organization_id = target_lead.organization_id
        and history_row.team_id = target_lead.team_id
        and history_row.new_owner_id = member_row.user_id
        and (
          (assignment_kind = 'FRESH' and history_row.method = 'ROUND_ROBIN')
          or assignment_kind = 'QUALIFIED'
        )
    ) assignment_history on true
    where member_row.organization_id = target_lead.organization_id
      and member_row.team_id = target_lead.team_id
      and member_row.active
      and profile_row.active
      and (
        (assignment_kind = 'FRESH' and member_row.eligible_for_fresh_leads)
        or (assignment_kind = 'QUALIFIED' and member_row.eligible_for_qualified_leads)
      )
      and exists (
        select 1
        from public.user_role_assignments eligible_assignment
        join public.roles eligible_role on eligible_role.id = eligible_assignment.role_id
        where eligible_assignment.organization_id = target_lead.organization_id
          and eligible_assignment.user_id = member_row.user_id
          and eligible_assignment.active
          and eligible_role.role_key = case
            when assignment_kind = 'FRESH' then 'telecaller_bdc'
            else 'sales_consultant'
          end
      )
    order by assignment_history.last_assigned_at nulls first, member_row.joined_at, member_row.user_id
    limit 1;
  else
    selected_user_id := target_user_id;
  end if;
  if selected_user_id is null or not exists (
    select 1
    from public.team_members member_row
    join public.profiles profile_row
      on profile_row.id = member_row.user_id
     and profile_row.organization_id = member_row.organization_id
    where member_row.organization_id = target_lead.organization_id
      and member_row.team_id = target_lead.team_id
      and member_row.user_id = selected_user_id
      and member_row.active
      and profile_row.active
      and (
        (assignment_kind = 'FRESH' and member_row.eligible_for_fresh_leads)
        or (assignment_kind = 'QUALIFIED' and member_row.eligible_for_qualified_leads)
      )
      and exists (
        select 1
        from public.user_role_assignments eligible_assignment
        join public.roles eligible_role on eligible_role.id = eligible_assignment.role_id
        where eligible_assignment.organization_id = target_lead.organization_id
          and eligible_assignment.user_id = member_row.user_id
          and eligible_assignment.active
          and eligible_role.role_key = case
            when assignment_kind = 'FRESH' then 'telecaller_bdc'
            else 'sales_consultant'
          end
      )
  ) then
    raise exception using errcode = '23514', message = 'ASSIGNEE_NOT_ELIGIBLE';
  end if;

  prior_owner := target_lead.assigned_user_id;
  if prior_owner is not null and prior_owner <> selected_user_id
    and nullif(btrim(assignment_reason), '') is null
  then
    raise exception using errcode = '22023', message = 'REASSIGNMENT_REASON_REQUIRED';
  end if;
  select active_assignment.id into assignment_id
  from public.lead_assignments active_assignment
  where active_assignment.lead_id = target_lead_id
    and active_assignment.assigned_user_id = selected_user_id
    and active_assignment.assignment_type = assignment_kind
    and active_assignment.active
  limit 1;
  if found then
    return assignment_id;
  end if;

  update public.lead_assignments
  set active = false
  where lead_id = target_lead_id and active;
  insert into public.lead_assignments (
    organization_id, lead_id, branch_id, team_id, assigned_user_id,
    assignment_type, method, assigned_by, reason
  ) values (
    target_lead.organization_id, target_lead.id, target_lead.branch_id,
    target_lead.team_id, selected_user_id, assignment_kind, assignment_method,
    auth.uid(), assignment_reason
  ) returning id into assignment_id;
  insert into public.lead_assignment_history (
    organization_id, lead_id, branch_id, team_id, previous_owner_id,
    new_owner_id, assigned_by, method, reason
  ) values (
    target_lead.organization_id, target_lead.id, target_lead.branch_id,
    target_lead.team_id, prior_owner, selected_user_id, auth.uid(),
    assignment_method, assignment_reason
  );
  perform set_config('app.assign_lead_rpc', 'on', true);
  update public.leads
  set assigned_user_id = selected_user_id, updated_at = now()
  where id = target_lead_id;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata
  ) values (
    target_lead.organization_id,
    auth.uid(),
    case when prior_owner is null then 'lead.assigned' else 'lead.reassigned' end,
    'lead',
    target_lead.id::text,
    target_lead.branch_id,
    jsonb_build_object(
      'previous_owner_id', prior_owner,
      'new_owner_id', selected_user_id,
      'method', assignment_method,
      'assignment_type', assignment_kind,
      'reason', assignment_reason
    )
  );
  return assignment_id;
end;
$function$

;
