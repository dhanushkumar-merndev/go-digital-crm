-- My Leads opens with overdue follow-ups on top (product decision 2026-11-28: "by default,
-- no filter, overdue must be at the top"). For a Telecaller the block also held every lead
-- they had handed to Sales whose follow-up was past due. Those rows are the consultant's
-- work now: the page shows them read-only with only "Cancel transfer", and does not tint
-- them as overdue, yet they sorted above the Telecaller's own overdue leads and pushed them
-- down the page.
--
-- A lead handed to Sales (is_handoff_read_only, the same test the row's read_only flag uses)
-- now sorts with the rest of the list. Both places that decide the overdue block change
-- together, so the windowed walk and the page agree:
--   1. the walk's two tiers ($9 = this Telecaller's handed-off leads, $3 = the Telecaller);
--   2. filtered_lead_ids.overdue_tier.
-- $9 is empty for every other role, so their order is unchanged.

do $migration$
declare
  signature constant regprocedure := 'app_private.get_sales_role_lead_workspace_page(uuid,uuid,boolean,uuid[],uuid[],boolean,uuid[],integer,integer,text,text,text,text,text,text,text,date,date,boolean,boolean,text,date,date)'::regprocedure;
  definition text := pg_get_functiondef(signature);
  edit record;
  at integer;
begin
  for edit in
    select * from (values
    ($anchor$                and lead_row.next_followup_at < $13
                and lead_row.lifecycle_status <> 'Lost'
$anchor$,
     $anchor$                and lead_row.next_followup_at < $13
                and lead_row.lifecycle_status <> 'Lost'
                and not (lead_row.id = any($9) and lead_row.assigned_user_id is distinct from $3)
$anchor$),
    ($anchor$                  or lead_row.next_followup_at >= $13
                  or lead_row.lifecycle_status = 'Lost'
$anchor$,
     $anchor$                  or lead_row.next_followup_at >= $13
                  or lead_row.lifecycle_status = 'Lost'
                  or (lead_row.id = any($9) and lead_row.assigned_user_id is distinct from $3)
$anchor$),
    ($anchor$        -- 0 = follow-up already due on a lead that is still open, 1 = everything else.
        case when lead_row.next_followup_at < query_now
          and lead_row.lifecycle_status <> 'Lost' then 0 else 1 end as overdue_tier$anchor$,
     $anchor$        -- 0 = follow-up already due on a lead that is still open and still this
        -- user's work (not one a Telecaller handed to Sales), 1 = everything else.
        case when lead_row.next_followup_at < query_now
          and lead_row.lifecycle_status <> 'Lost'
          and not lead_row.is_handoff_read_only then 0 else 1 end as overdue_tier$anchor$)
    ) as edits(anchor, replacement)
  loop
    at := position(edit.anchor in definition);
    if at = 0 or position(edit.anchor in substr(definition, at + 1)) > 0 then
      raise exception 'lead page overdue own work: anchor not found exactly once: %', left(edit.anchor, 80);
    end if;
    definition := replace(definition, edit.anchor, edit.replacement);
  end loop;
  execute definition;
end
$migration$;
