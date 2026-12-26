-- The customer picker for a new follow-up or appointment checked access lead by lead and sorted the
-- whole dealership, so it hit the 8 second limit for people with many leads. The caller's scope is
-- now worked out once, and who can receive the work once per branch and team.
do $$
declare
  body text := pg_get_functiondef('public.get_work_create_options(text,text)'::regprocedure);
  step record;
begin
  for step in select * from (values
    ($m$  can_assign boolean;
$m$, $m$  can_assign boolean;
  lead_scope record;
$m$),
    ($m$  with lead_entities as materialized ($m$, $m$  select * into lead_scope
  from app_private.resolve_permission_record_scope(current_organization_id, array['lead.view']);

  with lead_entities as materialized ($m$),
    ($m$      and app_private.can_access_lead(lead_row.id)
$m$, $m$      and branch_row.active
      and branch_row.deleted_at is null
      and (lead_scope.organization_wide
        or lead_row.branch_id = any(lead_scope.branch_scope_ids)
        or lead_row.team_id = any(lead_scope.team_scope_ids)
        or (lead_scope.own_records and lead_row.assigned_user_id = auth.uid()
          and lead_row.branch_id = any(lead_scope.own_record_branch_ids)))
$m$),
    ($m$    order by lead_row.updated_at desc, lead_row.id
    limit 50
  ), customer_entities$m$, $m$    order by lead_row.updated_at desc, lead_row.id desc
    limit 50
  ), customer_entities$m$),
    ($m$    join entities entity_row on ($m$, $m$    join (select distinct branch_id, team_id from entities) entity_row on ($m$)
  ) s(mark, replacement) loop
    if (length(body) - length(replace(body, step.mark, ''))) / length(step.mark) <> 1 then
      raise exception 'patch missed: get_work_create_options [%]', left(step.mark, 60);
    end if;
    body := replace(body, step.mark, step.replacement);
  end loop;
  execute body;
end $$;
