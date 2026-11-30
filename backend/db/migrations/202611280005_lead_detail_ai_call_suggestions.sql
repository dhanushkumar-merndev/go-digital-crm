-- What an AI call picked up shows on the lead (product decision 2026-11-28: "after AI calling
-- the lead extraction does not work"). The AI agent's answers were saved as suggestions on
-- `auto_ivr_call_results`, but only the call's own page offered them, reached through a small
-- badge on the lead row; the lead page showed the call's summary and nothing to apply.
--
-- The lead detail now returns the latest answered AI call on this lead that the caller can
-- open, so the "Latest call AI summary" card can list its suggestions and apply them. Nothing
-- is applied here: `apply_auto_call_suggestions` stays the only writer (Suggest -> Review ->
-- Apply).

do $migration$
declare
  signature constant regprocedure := 'public.get_lead_detail_workspace(uuid)'::regprocedure;
  definition text := pg_get_functiondef(signature);
  edit record;
  at integer;
begin
  for edit in
    select * from (values
    ($anchor$  latest_ai_summary text := null;
$anchor$,
     $anchor$  latest_ai_summary text := null;
  latest_ai_call_id uuid := null;
$anchor$),
    ($anchor$    order by summary_row.created_at desc, summary_row.id desc
    limit 1;
  end if;
$anchor$,
     $anchor$    order by summary_row.created_at desc, summary_row.id desc
    limit 1;

    select result_row.call_id into latest_ai_call_id
    from public.auto_ivr_call_results result_row
    where result_row.organization_id = lead_row.organization_id
      and result_row.lead_id = lead_row.id
      and result_row.mode = 'AI_AGENT'
      and result_row.answered
      and app_private.can_access_call(result_row.organization_id, result_row.call_id)
    order by result_row.finalized_at desc, result_row.call_id desc
    limit 1;
  end if;
$anchor$),
    ($anchor$    'latest_ai_summary', latest_ai_summary,
$anchor$,
     $anchor$    'latest_ai_summary', latest_ai_summary,
    'latest_ai_call_id', latest_ai_call_id,
$anchor$)
    ) as edits(anchor, replacement)
  loop
    at := position(edit.anchor in definition);
    if at = 0 or position(edit.anchor in substr(definition, at + 1)) > 0 then
      raise exception 'lead detail ai call suggestions: anchor not found exactly once: %', left(edit.anchor, 80);
    end if;
    definition := replace(definition, edit.anchor, edit.replacement);
  end loop;
  execute definition;
end
$migration$;
