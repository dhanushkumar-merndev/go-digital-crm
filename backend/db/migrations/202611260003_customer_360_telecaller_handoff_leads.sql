-- Customer 360 hid the lead a Telecaller handed to Sales.
--
-- The lead page (get_lead_detail_workspace) lets a Telecaller keep reading a lead they
-- transferred to a Sales Consultant, read-only, through app_private.is_telecaller_handoff_viewer.
-- Customer 360 listed leads only through can_access_record, which follows the current owner,
-- so the same Telecaller opened the customer and saw "No visible lead", an empty header and an
-- empty Leads tab for the enquiry they had just worked (manual QA 2026-11-26).
--
-- Both lead queries in the Customer 360 body (the header lead and the Leads list) now accept
-- the same handoff rule as the lead page. Nothing else widens: the rule only matches a lead
-- whose assignment history names this Telecaller as the previous owner and whose stage
-- history reached Transferred to Sales, and editing still goes through the lead page, which
-- stays read-only for a handoff viewer.

do $patch$
declare
  definition text := pg_get_functiondef(
    'app_private.get_customer_360_legacy_20260824(uuid)'::regprocedure);
  old_filter constant text := '        and app_private.can_access_record(
          lead_row.organization_id,
          lead_row.branch_id,
          lead_row.team_id,
          lead_row.assigned_user_id
        )
      order by lead_row.updated_at desc, lead_row.id';
  new_filter constant text := '        and (
          app_private.can_access_record(
            lead_row.organization_id,
            lead_row.branch_id,
            lead_row.team_id,
            lead_row.assigned_user_id
          )
          or app_private.is_telecaller_handoff_viewer(
            lead_row.organization_id, lead_row.id, auth.uid()
          )
        )
      order by lead_row.updated_at desc, lead_row.id';
begin
  -- Exactly the header lead and the Leads list; anything else means the body changed.
  if (length(definition) - length(replace(definition, old_filter, ''))) / length(old_filter) <> 2 then
    raise exception 'get_customer_360_legacy_20260824 lead filter anchors not found twice';
  end if;
  execute replace(definition, old_filter, new_filter);
end;
$patch$;
